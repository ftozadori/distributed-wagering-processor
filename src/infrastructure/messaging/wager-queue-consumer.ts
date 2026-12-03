import {
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  type Message,
  type SQSClient,
} from '@aws-sdk/client-sqs';
import { Logger } from '@nestjs/common';
import { noopMetrics, type Metrics } from '../../application/ports/metrics';
import type { ProcessWagerTransaction } from '../../application/process-wager-transaction';
import { DomainError } from '../../domain/domain-error';
import type { BackgroundWorker } from '../background-workers';
import { isTransientInfrastructureError } from '../persistence/transient-errors';
import { MalformedMessageError, parseWagerMessage } from './wager-message';

export interface WagerQueueConsumerOptions {
  queueUrl: string;
  dlqUrl: string;
  consumerName: string;
  batchSize: number;
  waitTimeSeconds: number;
  maxAttempts: number;
  baseBackoffSeconds: number;
  maxBackoffSeconds: number;
}

export type MessageOutcome = 'acked' | 'retry_scheduled' | 'dead_lettered' | 'returned';

const PERMANENT_INPUT_CODES = new Set([
  'INVALID_INPUT',
  'INVALID_MONEY',
  'INVALID_WAGER_TRANSACTION',
  'CURRENCY_MISMATCH',
  'WALLET_PLAYER_MISMATCH',
  'WALLET_NOT_FOUND',
]);

const TERMINAL_BUSINESS_CODES = new Set(['IDEMPOTENCY_CONFLICT']);

export class WagerQueueConsumer implements BackgroundWorker {
  readonly name = 'wager-queue-consumer';

  private running = false;
  private stopping = false;
  private loop: Promise<void> | undefined;
  private receiveAbort: AbortController | undefined;
  private readonly logger = new Logger('WagerQueueConsumer');

  constructor(
    private readonly sqs: SQSClient,
    private readonly processWager: ProcessWagerTransaction,
    private readonly options: WagerQueueConsumerOptions,
    private readonly metrics: Metrics = noopMetrics,
  ) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    this.stopping = false;
    this.loop = this.run();
    this.logger.log({ msg: 'consumer_started', queue: this.options.queueUrl });
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (!this.running) return;
    this.running = false;
    this.receiveAbort?.abort();
    await this.loop;
    this.logger.log({ msg: 'consumer_stopped' });
  }

  async pollOnce(): Promise<MessageOutcome[]> {
    this.receiveAbort = new AbortController();
    const response = await this.sqs.send(
      new ReceiveMessageCommand({
        QueueUrl: this.options.queueUrl,
        MaxNumberOfMessages: this.options.batchSize,
        WaitTimeSeconds: this.options.waitTimeSeconds,
        MessageSystemAttributeNames: ['ApproximateReceiveCount', 'MessageGroupId'],
      }),
      { abortSignal: this.receiveAbort.signal },
    );
    return this.processBatch(response.Messages ?? []);
  }

  private async run(): Promise<void> {
    while (this.running) {
      try {
        await this.pollOnce();
      } catch (error) {
        if (!this.running) break;
        this.logger.error({ msg: 'receive_failed', error: (error as Error).message });
        await Bun.sleep(1_000);
      }
    }
  }

  private async processBatch(messages: Message[]): Promise<MessageOutcome[]> {
    const groups = new Map<string, Message[]>();
    for (const message of messages) {
      const group = message.Attributes?.MessageGroupId ?? message.MessageId ?? 'default';
      groups.set(group, [...(groups.get(group) ?? []), message]);
    }

    const outcomes = await Promise.all(
      [...groups.values()].map(async (group) => {
        const results: MessageOutcome[] = [];
        for (const message of group) {
          results.push(this.stopping ? await this.giveBack(message) : await this.handle(message));
        }
        return results;
      }),
    );
    return outcomes.flat();
  }

  async handle(message: Message): Promise<MessageOutcome> {
    const receiveCount = Number.parseInt(message.Attributes?.ApproximateReceiveCount ?? '1', 10);

    let parsed;
    try {
      parsed = parseWagerMessage(message.Body);
    } catch (error) {
      return this.deadLetter(message, 'MALFORMED_MESSAGE', (error as Error).message);
    }

    const logCtx = {
      messageId: parsed.messageId,
      correlationId: parsed.correlationId,
      walletId: parsed.command.walletId,
      providerId: parsed.command.providerId,
      receiveCount,
    };
    try {
      const result = await this.processWager.execute(parsed.command, {
        correlationId: parsed.correlationId,
        inbox: { consumerName: this.options.consumerName, messageId: parsed.messageId },
      });
      await this.ack(message);
      this.metrics.sqsMessage('acked');
      this.logger.log({
        msg: 'message_processed',
        ...logCtx,
        transactionId: result.transactionId,
        status: result.status,
        idempotentReplay: result.idempotentReplay,
      });
      return 'acked';
    } catch (error) {
      if (error instanceof DomainError && TERMINAL_BUSINESS_CODES.has(error.code)) {
        await this.ack(message);
        this.metrics.sqsMessage('acked', error.code);
        this.logger.warn({ msg: 'message_business_terminal', ...logCtx, code: error.code });
        return 'acked';
      }
      if (error instanceof DomainError && PERMANENT_INPUT_CODES.has(error.code)) {
        return this.deadLetter(message, error.code, error.message);
      }
      const reason = isTransientInfrastructureError(error) ? 'TRANSIENT_FAILURE' : 'UNEXPECTED_ERROR';
      if (receiveCount >= this.options.maxAttempts) {
        return this.deadLetter(message, `${reason}_RETRIES_EXHAUSTED`, (error as Error).message);
      }
      return this.scheduleRetry(message, receiveCount, reason);
    }
  }

  private async ack(message: Message): Promise<void> {
    await this.sqs.send(new DeleteMessageCommand({ QueueUrl: this.options.queueUrl, ReceiptHandle: message.ReceiptHandle }));
  }

  private async scheduleRetry(message: Message, receiveCount: number, reason: string): Promise<MessageOutcome> {
    const { baseBackoffSeconds, maxBackoffSeconds } = this.options;
    const delay = Math.min(baseBackoffSeconds * 2 ** (receiveCount - 1), maxBackoffSeconds);
    await this.sqs.send(
      new ChangeMessageVisibilityCommand({
        QueueUrl: this.options.queueUrl,
        ReceiptHandle: message.ReceiptHandle,
        VisibilityTimeout: delay,
      }),
    );
    this.metrics.sqsMessage('retry_scheduled', reason);
    this.logger.warn({ msg: 'message_retry_scheduled', sqsMessageId: message.MessageId, receiveCount, delay, reason });
    return 'retry_scheduled';
  }

  private async deadLetter(message: Message, reason: string, detail: string): Promise<MessageOutcome> {
    await this.sqs.send(
      new SendMessageCommand({
        QueueUrl: this.options.dlqUrl,
        MessageBody: message.Body ?? '',
        MessageGroupId: message.Attributes?.MessageGroupId ?? 'dead-letter',
        MessageDeduplicationId: message.MessageId,
        MessageAttributes: {
          failureReason: { DataType: 'String', StringValue: reason },
          receiveCount: { DataType: 'Number', StringValue: message.Attributes?.ApproximateReceiveCount ?? '1' },
        },
      }),
    );
    await this.ack(message);
    this.metrics.sqsMessage('dead_lettered', reason);
    this.logger.error({ msg: 'message_dead_lettered', sqsMessageId: message.MessageId, reason, detail });
    return 'dead_lettered';
  }

  private async giveBack(message: Message): Promise<MessageOutcome> {
    await this.sqs.send(
      new ChangeMessageVisibilityCommand({
        QueueUrl: this.options.queueUrl,
        ReceiptHandle: message.ReceiptHandle,
        VisibilityTimeout: 0,
      }),
    );
    this.metrics.sqsMessage('returned');
    return 'returned';
  }
}
