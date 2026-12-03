import type { EntityManager, MikroORM } from '@mikro-orm/postgresql';
import type { Clock } from '../../application/ports/clock';
import { systemClock } from '../../application/ports/clock';
import type { EventBus } from '../../application/ports/event-bus';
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

      const result: OutboxPublishResult = { published: 0, failed: 0 };
      for (const message of rows.map(toOutboxMessage)) {
        try {
          await this.bus.publish(message);
          message.markPublished(this.clock.now());
          result.published += 1;
        } catch (error) {
          message.scheduleRetry(this.clock.now());
          result.failed += 1;
          this.logger.warn({
            msg: 'outbox_publish_failed',
            eventId: message.id,
            eventType: message.eventType,
            attempts: message.attempts,
            error: (error as Error).message,
          });
        }
        await this.save(em, message);
      }
      return result;
    });
  }

  private async save(em: EntityManager, message: OutboxMessage): Promise<void> {
    await em.execute(
      `UPDATE outbox_messages SET attempts = ?, next_attempt_at = ?, published_at = ? WHERE id = ?`,
      [message.attempts, message.nextAttemptAt ?? this.clock.now(), message.publishedAt ?? null, message.id],
    );
  }
}
