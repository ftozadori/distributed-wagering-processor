import type { OutboxMessage } from '../../domain/outbox-message';

export interface PublishResult {
  failedIds: ReadonlySet<string>;
}

export interface EventBus {
  publish(messages: OutboxMessage[]): Promise<PublishResult>;
}
