import type { EntityManager, MikroORM } from '@mikro-orm/postgresql';
import type { Clock } from '../../application/ports/clock';
import { systemClock } from '../../application/ports/clock';
import type { EventBus } from '../../application/ports/event-bus';
import { noopMetrics, type Metrics } from '../../application/ports/metrics';
import { OutboxMessage } from '../../domain/outbox-message';
import { toDate, type DbTimestamp } from '../persistence/row-mappers';
import { PollingWorker } from '../polling-worker';

export interface OutboxRow {
  id: string;
  aggregate_id: string;
  event_type: string;
  payload: Record<string, unknown> | string;
  occurred_at: DbTimestamp;
  attempts: number;
  next_attempt_at: DbTimestamp | null;
  published_at: DbTimestamp | null;
}

export interface OutboxPublishResult {
  published: number;
  failed: number;
}

export function toOutboxMessage(row: OutboxRow): OutboxMessage {
  return OutboxMessage.rehydrate({
    id: row.id,
    aggregateId: row.aggregate_id,
    eventType: row.event_type,
    payload: typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload,
    occurredAt: toDate(row.occurred_at),
    attempts: row.attempts,
    nextAttemptAt: row.next_attempt_at === null ? undefined : toDate(row.next_attempt_at),
    publishedAt: row.published_at === null ? undefined : toDate(row.published_at),
  });
}

export interface OutboxPublisherOptions {
  batchSize: number;
  pollIntervalMs: number;
}

export class OutboxPublisher extends PollingWorker {
  readonly name = 'outbox-publisher';

  constructor(
    private readonly orm: MikroORM,
    private readonly bus: EventBus,
    private readonly options: OutboxPublisherOptions,
    private readonly clock: Clock = systemClock,
    private readonly metrics: Metrics = noopMetrics,
  ) {
    super(options.pollIntervalMs);
  }

  protected async tick(): Promise<number> {
    const result = await this.publishOnce();
    return result.published + result.failed;
  }

  async publishOnce(): Promise<OutboxPublishResult> {
    return this.orm.em.fork().transactional(async (em) => {
      const now = this.clock.now();
      const rows = (await em.execute(
        `SELECT * FROM outbox_messages
         WHERE published_at IS NULL AND next_attempt_at <= ?
         ORDER BY occurred_at, id
         LIMIT ?
         FOR UPDATE SKIP LOCKED`,
        [now, this.options.batchSize],
      )) as OutboxRow[];

      const messages = rows.map(toOutboxMessage);
      const result: OutboxPublishResult = { published: 0, failed: 0 };
      if (messages.length === 0) return result;

      const { failedIds } = await this.bus.publish(messages);
      const at = this.clock.now();
      for (const message of messages) {
        if (failedIds.has(message.id)) {
          message.scheduleRetry(at);
          result.failed += 1;
          this.metrics.outboxPublish('failed');
          this.logger.warn({
            msg: 'outbox_publish_failed',
            eventId: message.id,
            eventType: message.eventType,
            attempts: message.attempts,
          });
        } else {
          message.markPublished(at);
          result.published += 1;
          this.metrics.outboxPublish('published');
        }
      }
      await this.saveAll(em, messages);
      return result;
    });
  }

  private async saveAll(em: EntityManager, messages: OutboxMessage[]): Promise<void> {
    const published = messages.filter((m) => m.publishedAt);
    const retried = messages.filter((m) => !m.publishedAt);
    if (published.length > 0) {
      await em.execute(`UPDATE outbox_messages SET published_at = ? WHERE id IN (?)`, [
        published[0]!.publishedAt,
        published.map((m) => m.id),
      ]);
    }
    for (const message of retried) {
      await em.execute(`UPDATE outbox_messages SET attempts = ?, next_attempt_at = ? WHERE id = ?`, [
        message.attempts,
        message.nextAttemptAt,
        message.id,
      ]);
    }
  }
}
