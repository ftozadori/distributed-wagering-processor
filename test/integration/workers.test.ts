import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { CreateQueueCommand } from '@aws-sdk/client-sqs';
import type { MikroORM } from '@mikro-orm/postgresql';
import type { EventBus } from '../../src/application/ports/event-bus';
import { WagerTransactionStatus as Status } from '../../src/domain/wager-transaction';
import { OutboxPublisher, toOutboxMessage, type OutboxRow } from '../../src/infrastructure/messaging/outbox-publisher';
import { SqsEventBus } from '../../src/infrastructure/messaging/sqs-event-bus';
import { PendingReferenceWorker } from '../../src/infrastructure/pending-reference-worker';
import { PostgresWalletQueries } from '../../src/infrastructure/persistence/postgres-wallet-queries';
import { createTestOrm } from '../support/database';
import { buildApp, count, FakeClock, ledgerSnapshot, newPlayerId, wagerCommand } from '../support/fixtures';
import { receiveAll, sqs } from '../support/sqs';

let orm: MikroORM;
const brl = (amount: string) => ({ amount, currency: 'BRL' });
const options = { batchSize: 50, pollIntervalMs: 50 };

beforeAll(async () => {
  orm = await createTestOrm();
});

afterAll(async () => {
  await orm.close(true);
});

async function eventsQueue(): Promise<string> {
  const { QueueUrl } = await sqs.send(
    new CreateQueueCommand({
      QueueName: `test-events-${Bun.randomUUIDv7().slice(-12)}.fifo`,
      Attributes: { FifoQueue: 'true' },
    }),
  );
  return QueueUrl!;
}

async function drain(queueUrl: string): Promise<{ eventId: string; eventType: string }[]> {
  const all: { eventId: string; eventType: string }[] = [];
  for (let empty = 0; empty < 2; ) {
    const batch = await receiveAll(queueUrl, 1);
    if (batch.length === 0) {
      empty++;
      continue;
    }
    empty = 0;
    all.push(...batch.map((m) => JSON.parse(m.Body!) as { eventId: string; eventType: string }));
  }
  return all;
}

const pendingOutbox = () => count(orm, 'SELECT count(*) n FROM outbox_messages WHERE published_at IS NULL');

async function clearOutbox(queueUrl: string): Promise<void> {
  await new OutboxPublisher(orm, new SqsEventBus(sqs, queueUrl), { ...options, batchSize: 1000 }).publishOnce();
}

describe('Outbox publisher', () => {
  test('publica no SQS só o que foi commitado e marca como publicado', async () => {
    const queueUrl = await eventsQueue();
    await clearOutbox(queueUrl);
    await drain(queueUrl);

    const app = buildApp(orm);
    const wallet = await app.createWallet.execute({ playerId: newPlayerId(), initialBalance: brl('100.00') }, { correlationId: 'c' });
    await app.processWager.execute(wagerCommand(wallet, { money: brl('10.00') }), { correlationId: 'c' });
    expect(await pendingOutbox()).toBe(4);

    const publisher = new OutboxPublisher(orm, new SqsEventBus(sqs, queueUrl), options);
    expect(await publisher.publishOnce()).toEqual({ published: 4, failed: 0 });
    expect(await pendingOutbox()).toBe(0);

    const events = await drain(queueUrl);
    expect(events.map((e) => e.eventType).sort()).toEqual([
      'WagerTransactionProcessed',
      'WagerTransactionProcessed',
      'WalletBalanceChanged',
      'WalletBalanceChanged',
    ]);
  });

  test('falha ao publicar → retry com backoff, sem perder o evento', async () => {
    const queueUrl = await eventsQueue();
    await clearOutbox(queueUrl);
    const app = buildApp(orm);
    await app.createWallet.execute({ playerId: newPlayerId(), initialBalance: brl('1.00') }, { correlationId: 'c' });
    const clock = new FakeClock(new Date(Date.now() + 1_000));

    let fail = true;
    const realBus = new SqsEventBus(sqs, queueUrl);
    const flakyBus: EventBus = {
      publish: (messages) =>
        fail ? Promise.resolve({ failedIds: new Set(messages.map((m) => m.id)) }) : realBus.publish(messages),
    };
    const publisher = new OutboxPublisher(orm, flakyBus, options, clock);

    expect(await publisher.publishOnce()).toEqual({ published: 0, failed: 2 });
    expect(await publisher.publishOnce()).toEqual({ published: 0, failed: 0 });
    expect(await count(orm, 'SELECT count(*) n FROM outbox_messages WHERE published_at IS NULL AND attempts = 1')).toBe(2);

    fail = false;
    clock.advance(1_000);
    expect(await publisher.publishOnce()).toEqual({ published: 2, failed: 0 });
    expect(await pendingOutbox()).toBe(0);
  });

  test('dois publishers concorrentes sobre a mesma outbox: cada evento publicado uma vez', async () => {
    const queueUrl = await eventsQueue();
    await clearOutbox(queueUrl);
    await drain(queueUrl);
    const app = buildApp(orm);
    for (let i = 0; i < 15; i++) {
      await app.createWallet.execute({ playerId: newPlayerId(), initialBalance: brl('5.00') }, { correlationId: 'c' });
    }
    expect(await pendingOutbox()).toBe(30);

    const small = { ...options, batchSize: 5 };
    const a = new OutboxPublisher(orm, new SqsEventBus(sqs, queueUrl), small);
    const b = new OutboxPublisher(orm, new SqsEventBus(sqs, queueUrl), small);
    let total = 0;
    while (total < 30) {
      const [ra, rb] = await Promise.all([a.publishOnce(), b.publishOnce()]);
      if (ra.published + rb.published === 0) break;
      total += ra.published + rb.published;
    }

    expect(total).toBe(30);
    expect(await pendingOutbox()).toBe(0);
    const events = await drain(queueUrl);
    expect(events).toHaveLength(30);
    expect(new Set(events.map((e) => e.eventId)).size).toBe(30);
  });

  test('processo morre depois de publicar e antes do commit → outra instância republica; duplicata é segura (mesmo eventId)', async () => {
    const queueUrl = await eventsQueue();
    await clearOutbox(queueUrl);
    await drain(queueUrl);
    const app = buildApp(orm);
    await app.createWallet.execute({ playerId: newPlayerId(), initialBalance: brl('7.00') }, { correlationId: 'c' });

    const bus = new SqsEventBus(sqs, queueUrl);
    const survivor = new OutboxPublisher(orm, bus, options);

    await orm.em
      .fork()
      .transactional(async (em) => {
        const rows = (await em.execute(
          'SELECT * FROM outbox_messages WHERE published_at IS NULL FOR UPDATE SKIP LOCKED',
        )) as OutboxRow[];
        await bus.publish(rows.map(toOutboxMessage));

        expect(await survivor.publishOnce()).toEqual({ published: 0, failed: 0 });

        throw new Error('processo morreu antes do commit');
      })
      .catch(() => undefined);

    expect(await pendingOutbox()).toBe(2);
    expect(await survivor.publishOnce()).toEqual({ published: 2, failed: 0 });
    expect(await pendingOutbox()).toBe(0);

    const delivered = await drain(queueUrl);
    expect(delivered.length).toBeGreaterThanOrEqual(2);
    expect(new Set(delivered.map((e) => e.eventId)).size).toBe(2);
  });
});

describe('Worker de PENDING_REFERENCE', () => {
  test('aplica o REFUND quando a BET chega', async () => {
    const clock = new FakeClock(new Date());
    const app = buildApp(orm, clock);
    const worker = new PendingReferenceWorker(new PostgresWalletQueries(orm), app.processWager, options, clock);
    const wallet = await app.createWallet.execute({ playerId: newPlayerId(), initialBalance: brl('100.00') }, { correlationId: 'c' });
    const betExt = `bet-${Bun.randomUUIDv7()}`;

    const refund = await app.processWager.execute(
      wagerCommand(wallet, { kind: 'REFUND', referenceExternalTransactionId: betExt, money: brl('20.00') }),
      { correlationId: 'c' },
    );
    expect(refund.status).toBe(Status.PendingReference);
    expect(await worker.retryDue()).toEqual([]);

    await app.processWager.execute(wagerCommand(wallet, { externalTransactionId: betExt, money: brl('20.00') }), { correlationId: 'c' });
    clock.advance(1_000);
    expect(await worker.retryDue()).toContain(Status.Processed);
    expect((await ledgerSnapshot(orm, wallet.id)).stored).toBe('100.00');
  });

  test('dois workers ao mesmo tempo: a tentativa é contada uma vez só', async () => {
    const clock = new FakeClock(new Date());
    const app = buildApp(orm, clock);
    const queries = new PostgresWalletQueries(orm);
    const w1 = new PendingReferenceWorker(queries, app.processWager, options, clock);
    const w2 = new PendingReferenceWorker(queries, app.processWager, options, clock);
    const wallet = await app.createWallet.execute({ playerId: newPlayerId(), initialBalance: brl('10.00') }, { correlationId: 'c' });
    const pending = await app.processWager.execute(
      wagerCommand(wallet, { kind: 'ROLLBACK', referenceExternalTransactionId: 'nunca', money: brl('1.00') }),
      { correlationId: 'c' },
    );

    clock.advance(1_000);
    await Promise.all([w1.retryDue(), w2.retryDue()]);

    const [row] = await orm.em
      .fork()
      .execute<{ attempts: number }[]>('SELECT attempts FROM wager_transactions WHERE id = ?', [pending.transactionId]);
    expect(row!.attempts).toBe(2);
  });

  test('start/stop: o loop roda em background e para limpo', async () => {
    const app = buildApp(orm);
    const worker = new PendingReferenceWorker(new PostgresWalletQueries(orm), app.processWager, options);
    worker.start();
    await Bun.sleep(150);
    const started = Date.now();
    await worker.stop();
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});
