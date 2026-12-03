import {
  CreateQueueCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  SQSClient,
  type Message,
} from '@aws-sdk/client-sqs';
import type { SubmitWagerCommand } from '../../src/application/wager-command';
import type { WagerQueueConsumerOptions } from '../../src/infrastructure/messaging/wager-queue-consumer';

export const sqs = new SQSClient({
  region: process.env.AWS_REGION ?? 'us-east-1',
  endpoint: process.env.AWS_ENDPOINT ?? 'http://localhost:4566',
  credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
});

export async function createTestQueues(): Promise<{ queueUrl: string; dlqUrl: string }> {
  const suffix = Bun.randomUUIDv7().slice(-12);
  const dlq = await sqs.send(
    new CreateQueueCommand({ QueueName: `test-${suffix}-dlq.fifo`, Attributes: { FifoQueue: 'true' } }),
  );
  const main = await sqs.send(
    new CreateQueueCommand({
      QueueName: `test-${suffix}.fifo`,
      Attributes: { FifoQueue: 'true', VisibilityTimeout: '2' },
    }),
  );
  return { queueUrl: main.QueueUrl!, dlqUrl: dlq.QueueUrl! };
}

export function consumerOptions(queues: { queueUrl: string; dlqUrl: string }): WagerQueueConsumerOptions {
  return {
    ...queues,
    consumerName: 'wager-transactions-consumer',
    batchSize: 10,
    waitTimeSeconds: 1,
    maxAttempts: 3,
    baseBackoffSeconds: 1,
    maxBackoffSeconds: 2,
  };
}

export async function sendWagerMessage(
  queueUrl: string,
  command: SubmitWagerCommand,
  messageId = `msg-${Bun.randomUUIDv7()}`,
  rawBody?: string,
): Promise<string> {
  const { idempotencyKey, ...rest } = command;
  const body =
    rawBody ??
    JSON.stringify({
      messageId,
      type: 'WagerTransactionRequested',
      occurredAt: new Date().toISOString(),
      data: { idempotencyKey, ...rest },
    });
  await sqs.send(
    new SendMessageCommand({
      QueueUrl: queueUrl,
      MessageBody: body,
      MessageGroupId: command.walletId,
      MessageDeduplicationId: Bun.randomUUIDv7(),
    }),
  );
  return messageId;
}

export async function receiveAll(queueUrl: string, waitTimeSeconds = 1): Promise<Message[]> {
  const res = await sqs.send(
    new ReceiveMessageCommand({
      QueueUrl: queueUrl,
      MaxNumberOfMessages: 10,
      WaitTimeSeconds: waitTimeSeconds,
      MessageAttributeNames: ['All'],
      MessageSystemAttributeNames: ['ApproximateReceiveCount', 'MessageGroupId'],
    }),
  );
  return res.Messages ?? [];
}
