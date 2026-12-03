import type { OutboxMessage } from '../../domain/outbox-message';

export interface EventBus {
  publish(message: OutboxMessage): Promise<void>;
}
