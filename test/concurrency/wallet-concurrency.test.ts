import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { MikroORM } from '@mikro-orm/postgresql';
import { Money } from '../../src/domain/money';
import { WagerTransactionStatus as Status } from '../../src/domain/wager-transaction';
import { createTestOrm } from '../support/database';
import { buildApp, count, ledgerSnapshot, newPlayerId, wagerCommand } from '../support/fixtures';

let orm: MikroORM;
let app: ReturnType<typeof buildApp>;
const ctx = { correlationId: 'concurrency' };
const brl = (amount: string) => ({ amount, currency: 'BRL' });

beforeAll(async () => {
  orm = await createTestOrm();
  app = buildApp(orm);
});

afterAll(async () => {
  await orm.close(true);
});

const openWallet = (amount: string) =>
  app.createWallet.execute({ playerId: newPlayerId(), initialBalance: brl(amount) }, ctx);

describe('Concorrência', () => {
  test('cenário obrigatório (seção 8): saldo 100, duas BETs de 80 simultâneas', async () => {
    const wallet = await openWallet('100.00');

    const results = await Promise.all([
      app.processWager.execute(wagerCommand(wallet, { money: brl('80.00') }), ctx),
      app.processWager.execute(wagerCommand(wallet, { money: brl('80.00') }), ctx),
    ]);

    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([Status.Processed, Status.Rejected]);
    expect(results.find((r) => r.status === 'REJECTED')?.failureCode).toBe('INSUFFICIENT_BALANCE');

    const snap = await ledgerSnapshot(orm, wallet.id);
    expect(snap.stored).toBe('20.00');
    expect(snap.fromLedger).toBe('20.00');
    expect(
      await count(orm, `SELECT count(*) n FROM wallet_ledger_entries WHERE wallet_id = ? AND direction = 'DEBIT'`, [wallet.id]),
    ).toBe(1);
  });

  test('a mesma BET enviada 50 vezes em paralelo → um único débito', async () => {
    const wallet = await openWallet('1000.00');
    const cmd = wagerCommand(wallet, { money: brl('10.00') });

    const results = await Promise.all(Array.from({ length: 50 }, () => app.processWager.execute(cmd, ctx)));

    expect(new Set(results.map((r) => r.transactionId)).size).toBe(1);
    expect(results.filter((r) => !r.idempotentReplay)).toHaveLength(1);
    expect(results.every((r) => r.status === 'PROCESSED' && r.balance.amount === '990.00')).toBe(true);

    const snap = await ledgerSnapshot(orm, wallet.id);
    expect(snap).toMatchObject({ stored: '990.00', fromLedger: '990.00', entries: 2 });
  });

  test('a mesma mensagem SQS entregue 20 vezes em paralelo → um único débito', async () => {
    const wallet = await openWallet('100.00');
    const cmd = wagerCommand(wallet, { money: brl('10.00') });
    const sqsCtx = { correlationId: 'c', inbox: { consumerName: 'wager-consumer', messageId: `msg-${Bun.randomUUIDv7()}` } };

    const results = await Promise.all(Array.from({ length: 20 }, () => app.processWager.execute(cmd, sqsCtx)));

    expect(results.filter((r) => !r.idempotentReplay)).toHaveLength(1);
    expect((await ledgerSnapshot(orm, wallet.id)).stored).toBe('90.00');
  });

  test('carteira "quente": 100 BETs diferentes de 1.00 em paralelo sobre saldo 60 → exatamente 60 aceitas', async () => {
    const wallet = await openWallet('60.00');

    const results = await Promise.all(
      Array.from({ length: 100 }, () => app.processWager.execute(wagerCommand(wallet, { money: brl('1.00') }), ctx)),
    );

    expect(results.filter((r) => r.status === 'PROCESSED')).toHaveLength(60);
    expect(results.filter((r) => r.failureCode === 'INSUFFICIENT_BALANCE')).toHaveLength(40);
    const snap = await ledgerSnapshot(orm, wallet.id);
    expect(snap).toMatchObject({ stored: '0.00', fromLedger: '0.00', version: 61 });
  });

  test('carteiras distintas processadas em paralelo, cada uma consistente', async () => {
    const wallets = await Promise.all(Array.from({ length: 10 }, () => openWallet('100.00')));

    await Promise.all(
      wallets.flatMap((wallet) => [
        ...Array.from({ length: 5 }, () => app.processWager.execute(wagerCommand(wallet, { money: brl('7.00') }), ctx)),
        ...Array.from({ length: 3 }, () =>
          app.processWager.execute(wagerCommand(wallet, { kind: 'WIN', money: brl('2.50') }), ctx),
        ),
      ]),
    );

    for (const wallet of wallets) {
      const snap = await ledgerSnapshot(orm, wallet.id);
      expect(snap.stored).toBe('72.50'); 
      expect(snap.fromLedger).toBe(snap.stored);
    }
  });

  test('BET e seu REFUND chegando juntos, várias vezes → nunca credita sem débito', async () => {
    const wallet = await openWallet('100.00');

    for (let i = 0; i < 10; i++) {
      const bet = wagerCommand(wallet, { money: brl('5.00') });
      const refund = wagerCommand(wallet, {
        kind: 'REFUND',
        referenceExternalTransactionId: bet.externalTransactionId,
        money: brl('5.00'),
      });
      await Promise.all([app.processWager.execute(refund, ctx), app.processWager.execute(bet, ctx)]);
    }

    const snap = await ledgerSnapshot(orm, wallet.id);
    expect(snap.stored).toBe(snap.fromLedger);
    const stored = Money.from(brl(snap.stored));
    expect(Money.from(brl('100.00')).isLessThan(stored)).toBe(false); 
    expect(stored.isLessThan(Money.from(brl('50.00')))).toBe(false); 
  });
});
