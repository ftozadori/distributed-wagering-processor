import { SendMessageBatchCommand, type SQSClient } from '@aws-sdk/client-sqs';
import type { EventBus, PublishResult } from '../../application/ports/event-bus';
import type { OutboxMessage } from '../../domain/outbox-message';

const SQS_BATCH_LIMIT = 10;

export class SqsEventBus implements EventBus {
  constructor(
    private readonly sqs: SQSClient,
    private readonly queueUrl: string,
  ) {}

  async publish(messages: OutboxMessage[]): Promise<PublishResult> {
    const chunks: OutboxMessage[][] = [];
    for (let i = 0; i < messages.length; i += SQS_BATCH_LIMIT) chunks.push(messages.slice(i, i + SQS_BATCH_LIMIT));

    const failed = new Set<string>();
    await Promise.all(
      chunks.map(async (chunk) => {
        try {
          const response = await this.sqs.send(
            new SendMessageBatchCommand({
              QueueUrl: this.queueUrl,
              Entries: chunk.map((message) => ({
                Id: message.id,
                MessageBody: JSON.stringify(message.payload),
                MessageGroupId: message.aggregateId,
                MessageDeduplicationId: message.id,
                MessageAttributes: {
                  eventType: { DataType: 'String', StringValue: message.eventType },
                  eventId: { DataType: 'String', StringValue: message.id },
                },
              })),
            }),
          );
          for (const entry of response.Failed ?? []) if (entry.Id) failed.add(entry.Id);
        } catch {
          for (const message of chunk) failed.add(message.id);
        }
      }),
    );
    return { failedIds: failed };
  }
}
