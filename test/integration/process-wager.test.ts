import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { MikroORM } from '@mikro-orm/postgresql';
import {
  IdempotencyConflictError,
  WalletAlreadyExistsError,
  WalletNotFoundError,
  WalletPlayerMismatchError,
} from '../../src/application/errors';
import { ProcessWagerTransaction } from '../../src/application/process-wager-transaction';
import type { WalletStore, WalletStoreScope } from '../../src/application/ports/wallet-store';
import { CurrencyMismatchError, InvalidMoneyError } from '../../src/domain/domain-error';
import { REFERENCE_RETRY_POLICY, WagerTransactionStatus as Status } from '../../src/domain/wager-transaction';
import { createTestOrm } from '../support/database';
import { buildApp, count, FakeClock, ledgerSnapshot, newPlayerId, wagerCommand } from '../support/fixtures';

let orm: MikroORM;
let app: ReturnType<typeof buildApp>;
const clock = new FakeClock();
const ctx = { correlationId: 'test' };
const brl = (amount: string) => ({ amount, currency: 'BRL' });

beforeAll(async () => {
  orm = await createTestOrm();
  app = buildApp(orm, clock);
});

afterAll(async () => {
  await orm.close(true);
});

async function openWallet(amount = '100.00') {
  return app.createWallet.execute({ playerId: newPlayerId(), initialBalance: brl(amount) }, ctx);
}

/** Invariante do desafio, conferida ao final de cada cenário. */
async function expectConsistent(walletId: string) {
  const snap = await ledgerSnapshot(orm, walletId);
  expect(snap.stored).toBe(snap.fromLedger);
  return snap;
}

const outboxCountFor = (transactionId: string) =>
  count(orm, `SELECT count(*) n FROM outbox_messages WHERE payload->'data'->>'transactionId' = ?`, [transactionId]);

describe('Criação de carteira', () => {
  test('saldo inicial gera OPENING + lançamento CREDIT + eventos na mesma transação', async () => {
    const wallet = await openWallet('1000.00');
    expect(wallet).toMatchObject({ balance: brl('1000.00'), version: 1 });

    const snap = await expectConsistent(wallet.id);
    expect(snap.entries).toBe(1);
    expect(
      await count(orm, `SELECT count(*) n FROM wager_transactions WHERE wallet_id = ? AND kind = 'OPENING'`, [wallet.id]),
    ).toBe(1);
    expect(await count(orm, `SELECT count(*) n FROM outbox_messages WHERE aggregate_id = ?`, [wallet.id])).toBe(2);
  });

  test('saldo inicial zero não gera transação nem lançamento', async () => {
    const wallet = await openWallet('0.00');
    expect((await expectConsistent(wallet.id)).entries).toBe(0);
  });

  test('segunda carteira para o mesmo jogador e moeda → conflito', async () => {
    const playerId = newPlayerId();
    await app.createWallet.execute({ playerId, initialBalance: brl('1.00') }, ctx);
    await expect(app.createWallet.execute({ playerId, initialBalance: brl('1.00') }, ctx)).rejects.toThrow(
      WalletAlreadyExistsError,
    );
  });
});

describe('BET / WIN / LOSS', () => {
  test('BET debita e gera 1 DEBIT + 2 eventos', async () => {
    const wallet = await openWallet('100.00');
    const result = await app.processWager.execute(wagerCommand(wallet, { money: brl('25.00') }), ctx);

    expect(result).toMatchObject({ status: 'PROCESSED', balance: brl('75.00'), idempotentReplay: false });
    expect(await expectConsistent(wallet.id)).toMatchObject({ stored: '75.00', version: 2, entries: 2 });
    expect(await outboxCountFor(result.transactionId)).toBe(2); // Processed + WalletBalanceChanged
  });

  test('BET sem saldo → REJECTED INSUFFICIENT_BALANCE, sem ledger, mas registrada', async () => {
    const wallet = await openWallet('10.00');
    const result = await app.processWager.execute(wagerCommand(wallet, { money: brl('10.01') }), ctx);

    expect(result).toMatchObject({ status: 'REJECTED', failureCode: 'INSUFFICIENT_BALANCE', balance: brl('10.00') });
    expect((await expectConsistent(wallet.id)).entries).toBe(1);
    expect(await count(orm, `SELECT count(*) n FROM wager_transactions WHERE id = ?`, [result.transactionId])).toBe(1);
  });

  test('WIN credita', async () => {
    const wallet = await openWallet('100.00');
    const result = await app.processWager.execute(wagerCommand(wallet, { kind: 'WIN', money: brl('50.00') }), ctx);
    expect(result).toMatchObject({ status: 'PROCESSED', balance: brl('150.00') });
    await expectConsistent(wallet.id);
  });

  test('LOSS registra sem mover saldo nem ledger, mas publica WagerTransactionProcessed', async () => {
    const wallet = await openWallet('100.00');
    const result = await app.processWager.execute(wagerCommand(wallet, { kind: 'LOSS', money: brl('0.00') }), ctx);

    expect(result).toMatchObject({ status: 'PROCESSED', balance: brl('100.00') });
    expect(await expectConsistent(wallet.id)).toMatchObject({ entries: 1, version: 1 });
    expect(await outboxCountFor(result.transactionId)).toBe(1);
  });
});

describe('Idempotência', () => {
  test('requisição idêntica → mesmo resultado, idempotentReplay: true, com o saldo daquele momento', async () => {
    const wallet = await openWallet('100.00');
    const cmd = wagerCommand(wallet, { money: brl('30.00') });
    const first = await app.processWager.execute(cmd, ctx);
    await app.processWager.execute(wagerCommand(wallet, { money: brl('5.00') }), ctx);
    const replay = await app.processWager.execute(cmd, ctx);

    expect(replay).toEqual({ ...first, idempotentReplay: true });
    expect(replay.balance.amount).toBe('70.00');
    expect((await expectConsistent(wallet.id)).stored).toBe('65.00');
  });

  test('mesma key com payload diferente → conflito, sem efeito', async () => {
    const wallet = await openWallet('100.00');
    const cmd = wagerCommand(wallet, { money: brl('30.00') });
    await app.processWager.execute(cmd, ctx);

    await expect(app.processWager.execute({ ...cmd, money: brl('31.00') }, ctx)).rejects.toThrow(
      IdempotencyConflictError,
    );
    expect((await expectConsistent(wallet.id)).stored).toBe('70.00');
  });

  test('mesmo provider+externalTransactionId com outra key → conflito', async () => {
    const wallet = await openWallet('100.00');
    const cmd = wagerCommand(wallet);
    await app.processWager.execute(cmd, ctx);
    await expect(app.processWager.execute({ ...cmd, idempotencyKey: 'outra-chave' }, ctx)).rejects.toThrow(
      IdempotencyConflictError,
    );
  });

  test('replay de REJECTED devolve o mesmo REJECTED', async () => {
    const wallet = await openWallet('5.00');
    const cmd = wagerCommand(wallet, { money: brl('50.00') });
    const first = await app.processWager.execute(cmd, ctx);
    expect(await app.processWager.execute(cmd, ctx)).toEqual({ ...first, idempotentReplay: true });
  });
});

describe('Validações de entrada (não persistem nada)', () => {
  test('carteira inexistente', async () => {
    const cmd = wagerCommand({ id: Bun.randomUUIDv7(), playerId: newPlayerId() });
    await expect(app.processWager.execute(cmd, ctx)).rejects.toThrow(WalletNotFoundError);
  });

  test('carteira de outro jogador', async () => {
    const wallet = await openWallet();
    await expect(
      app.processWager.execute(wagerCommand({ id: wallet.id, playerId: newPlayerId() }), ctx),
    ).rejects.toThrow(WalletPlayerMismatchError);
  });

  test('moeda diferente da carteira', async () => {
    const wallet = await openWallet();
    await expect(
      app.processWager.execute(wagerCommand(wallet, { money: { amount: '1.00', currency: 'USD' } }), ctx),
    ).rejects.toThrow(CurrencyMismatchError);
  });

  test('valor inválido', async () => {
    const wallet = await openWallet();
    await expect(app.processWager.execute(wagerCommand(wallet, { money: brl('1.5') }), ctx)).rejects.toThrow(
      InvalidMoneyError,
    );
  });
});

describe('REFUND / ROLLBACK', () => {
  test('REFUND de BET devolve o valor; segundo REFUND da mesma BET → REFERENCE_ALREADY_REVERSED', async () => {
    const wallet = await openWallet('100.00');
    const bet = wagerCommand(wallet, { money: brl('40.00') });
    await app.processWager.execute(bet, ctx);

    const refundOf = () =>
      wagerCommand(wallet, { kind: 'REFUND', referenceExternalTransactionId: bet.externalTransactionId, money: brl('40.00') });

    expect(await app.processWager.execute(refundOf(), ctx)).toMatchObject({ status: 'PROCESSED', balance: brl('100.00') });
    expect(await app.processWager.execute(refundOf(), ctx)).toMatchObject({
      status: 'REJECTED',
      failureCode: 'REFERENCE_ALREADY_REVERSED',
    });
    expect((await expectConsistent(wallet.id)).stored).toBe('100.00');
  });

  test('ROLLBACK de WIN já gasto → REVERSAL_INSUFFICIENT_BALANCE (código diferente de aposta sem saldo)', async () => {
    const wallet = await openWallet('100.00');
    const win = wagerCommand(wallet, { kind: 'WIN', money: brl('50.00') });
    await app.processWager.execute(win, ctx);
    await app.processWager.execute(wagerCommand(wallet, { money: brl('140.00') }), ctx);

    const rollback = await app.processWager.execute(
      wagerCommand(wallet, { kind: 'ROLLBACK', referenceExternalTransactionId: win.externalTransactionId, money: brl('50.00') }),
      ctx,
    );
    expect(rollback).toMatchObject({
      status: 'REJECTED',
      failureCode: 'REVERSAL_INSUFFICIENT_BALANCE',
      balance: brl('10.00'),
    });
    expect((await expectConsistent(wallet.id)).stored).toBe('10.00');
  });

  test('ROLLBACK de BET devolve o valor', async () => {
    const wallet = await openWallet('100.00');
    const bet = wagerCommand(wallet, { money: brl('20.00') });
    await app.processWager.execute(bet, ctx);
    const rollback = await app.processWager.execute(
      wagerCommand(wallet, { kind: 'ROLLBACK', referenceExternalTransactionId: bet.externalTransactionId, money: brl('20.00') }),
      ctx,
    );
    expect(rollback).toMatchObject({ status: 'PROCESSED', balance: brl('100.00') });
    await expectConsistent(wallet.id);
  });

  test('REFUND com valor diferente → REVERSAL_AMOUNT_MISMATCH', async () => {
    const wallet = await openWallet('100.00');
    const bet = wagerCommand(wallet, { money: brl('20.00') });
    await app.processWager.execute(bet, ctx);
    const refund = await app.processWager.execute(
      wagerCommand(wallet, { kind: 'REFUND', referenceExternalTransactionId: bet.externalTransactionId, money: brl('10.00') }),
      ctx,
    );
    expect(refund).toMatchObject({ status: 'REJECTED', failureCode: 'REVERSAL_AMOUNT_MISMATCH' });
  });
});

describe('Referência fora de ordem (PENDING_REFERENCE)', () => {
  test('REFUND antes da BET fica pendente e é aplicado quando a BET chega', async () => {
    const wallet = await openWallet('100.00');
    const betExt = `bet-${Bun.randomUUIDv7()}`;
    const refund = await app.processWager.execute(
      wagerCommand(wallet, { kind: 'REFUND', referenceExternalTransactionId: betExt, money: brl('30.00') }),
      ctx,
    );
    expect(refund).toMatchObject({ status: 'PENDING_REFERENCE', balance: brl('100.00') });
    expect(
      await count(orm, `SELECT count(*) n FROM outbox_messages WHERE event_type = 'WagerTransactionPendingReference' AND payload->'data'->>'transactionId' = ?`, [refund.transactionId]),
    ).toBe(1);

    await app.processWager.execute(wagerCommand(wallet, { externalTransactionId: betExt, money: brl('30.00') }), ctx);
    clock.advance(1_000);

    expect(await app.processWager.retryPendingReference(refund.transactionId, 'worker')).toBe(Status.Processed);
    expect((await expectConsistent(wallet.id)).stored).toBe('100.00');
  });

  test('referência que nunca chega → REJECTED REFERENCE_NOT_FOUND após o limite, com evento', async () => {
    const wallet = await openWallet('100.00');
    const rollback = await app.processWager.execute(
      wagerCommand(wallet, { kind: 'ROLLBACK', referenceExternalTransactionId: 'nunca-vai-chegar', money: brl('1.00') }),
      ctx,
    );

    let status: string | undefined = rollback.status;
    for (let i = 0; i < REFERENCE_RETRY_POLICY.maxAttempts && status === 'PENDING_REFERENCE'; i++) {
      clock.advance(REFERENCE_RETRY_POLICY.maxDelayMs);
      status = await app.processWager.retryPendingReference(rollback.transactionId, 'worker');
    }

    expect(status).toBe('REJECTED');
    const [row] = await orm.em
      .fork()
      .execute<{ failure_code: string }[]>('SELECT failure_code FROM wager_transactions WHERE id = ?', [rollback.transactionId]);
    expect(row!.failure_code).toBe('REFERENCE_NOT_FOUND');
    expect(
      await count(orm, `SELECT count(*) n FROM outbox_messages WHERE event_type = 'WagerTransactionRejected' AND payload->'data'->>'transactionId' = ?`, [rollback.transactionId]),
    ).toBe(1);
  });
});

describe('Inbox (entrada via SQS)', () => {
  test('mesma mensagem duas vezes → aplicada uma vez; a segunda devolve replay', async () => {
    const wallet = await openWallet('100.00');
    const cmd = wagerCommand(wallet, { money: brl('10.00') });
    const sqsCtx = { correlationId: 'c', inbox: { consumerName: 'wager-consumer', messageId: `msg-${Bun.randomUUIDv7()}` } };

    const first = await app.processWager.execute(cmd, sqsCtx);
    const redelivery = await app.processWager.execute(cmd, sqsCtx);

    expect(redelivery).toEqual({ ...first, idempotentReplay: true });
    expect((await expectConsistent(wallet.id)).stored).toBe('90.00');
    expect(
      await count(orm, `SELECT count(*) n FROM inbox_messages WHERE message_id = ? AND processed_at IS NOT NULL`, [sqsCtx.inbox.messageId]),
    ).toBe(1);
  });
});

describe('Atomicidade', () => {
  test('falha ao gravar a outbox desfaz TUDO: transação, saldo, ledger e inbox', async () => {
    const wallet = await openWallet('100.00');

    const failingStore: WalletStore = {
      transaction: (work) =>
        app.store.transaction((scope) =>
          work(
            new Proxy(scope, {
              get(target, prop: keyof WalletStoreScope) {
                if (prop === 'enqueueOutbox') {
                  return async () => {
                    throw new Error('queda simulada');
                  };
                }
                const value = target[prop];
                return typeof value === 'function' ? value.bind(target) : value;
              },
            }),
          ),
        ),
    };
    const failing = new ProcessWagerTransaction(failingStore, clock);
    const cmd = wagerCommand(wallet, { money: brl('10.00') });
    const messageId = `msg-${Bun.randomUUIDv7()}`;
    const sqsCtx = { correlationId: 'c', inbox: { consumerName: 'wager-consumer', messageId } };

    await expect(failing.execute(cmd, sqsCtx)).rejects.toThrow('queda simulada');

    expect(await expectConsistent(wallet.id)).toMatchObject({ stored: '100.00', entries: 1, version: 1 });
    expect(await count(orm, `SELECT count(*) n FROM wager_transactions WHERE idempotency_key = ?`, [cmd.idempotencyKey])).toBe(0);
    expect(await count(orm, `SELECT count(*) n FROM inbox_messages WHERE message_id = ?`, [messageId])).toBe(0);

    expect((await app.processWager.execute(cmd, sqsCtx)).status).toBe(Status.Processed);
    expect((await expectConsistent(wallet.id)).stored).toBe('90.00');
  });
});
