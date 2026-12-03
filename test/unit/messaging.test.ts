import { describe, expect, test } from 'bun:test';
import { Money } from '../../src/domain/money';
import { Wallet } from '../../src/domain/wallet';
import { WagerTransaction, WagerTransactionKind as Kind } from '../../src/domain/wager-transaction';
import { LedgerDirection } from '../../src/domain/wallet-ledger-entry';
import { FailureCode } from '../../src/domain/failure-code';
import { InboxMessage } from '../../src/domain/inbox-message';
import { OutboxMessage } from '../../src/domain/outbox-message';
import { InvariantViolationError } from '../../src/domain/domain-error';
import {
  WagerTransactionPendingReference,
  WagerTransactionProcessed,
  WagerTransactionRejected,
  WalletBalanceChanged,
} from '../../src/domain/events/wallet-events';
import type { EventContext } from '../../src/domain/events/integration-event';

const brl = (amount: string) => Money.from({ amount, currency: 'BRL' });
const now = new Date('2026-12-03T10:00:00Z');
const ctx: EventContext = { correlationId: 'corr-1', causationId: 'msg-1', now };

function bet(kind = Kind.Bet, extra: Partial<Parameters<typeof WagerTransaction.create>[0]> = {}) {
  return WagerTransaction.create({
    providerId: 'provider-a',
    externalTransactionId: 'ext-1',
    idempotencyKey: 'provider-a:ext-1',
    payloadHash: 'a'.repeat(64),
    walletId: 'wallet-1',
    playerId: 'player-1',
    roundId: 'round-1',
    gameId: 'g',
    kind,
    money: brl('25.00'),
    now,
    ...extra,
  });
}

describe('Eventos de integração', () => {
  test('WalletBalanceChanged: envelope com eventType/version no tipo e Money como string', () => {
    const { wallet } = Wallet.open({
      id: 'wallet-1',
      playerId: 'player-1',
      initialBalance: brl('100.00'),
      openingTransactionId: 'tx-open',
      now,
    });
    const entry = wallet.debit(brl('25.00'), 'tx-1', now);
    const json = WalletBalanceChanged.from(wallet, entry, ctx).toJSON();

    expect(json.eventType).toBe('WalletBalanceChanged');
    expect(json.version).toBe(1);
    expect(json.aggregateId).toBe('wallet-1');
    expect(json.correlationId).toBe('corr-1');
    expect(json.causationId).toBe('msg-1');
    expect(json.occurredAt).toBe('2026-12-03T10:00:00.000Z');
    expect(json.data).toEqual({
      walletId: 'wallet-1',
      transactionId: 'tx-1',
      direction: LedgerDirection.Debit,
      money: { amount: '25.00', currency: 'BRL' },
      balanceBefore: { amount: '100.00', currency: 'BRL' },
      balanceAfter: { amount: '75.00', currency: 'BRL' },
      walletVersion: 2,
    });
  });

  test('payload é JSON estável: ida e volta pelo JSON.stringify não muda nada', () => {
    const tx = bet();
    tx.markProcessed(undefined, brl('75.00'), now);
    const json = WagerTransactionProcessed.from(tx, ctx).toJSON();
    expect(JSON.parse(JSON.stringify(json))).toEqual(json);
  });

  test('WagerTransactionProcessed também é emitido para LOSS', () => {
    const loss = bet(Kind.Loss, { money: brl('0.00') });
    loss.markProcessed(undefined, brl('100.00'), now);
    const json = WagerTransactionProcessed.from(loss, ctx).toJSON();
    expect(json.data.kind).toBe('LOSS');
    expect(json.data.balanceAfter).toEqual({ amount: '100.00', currency: 'BRL' });
  });

  test('WagerTransactionRejected carrega o failureCode', () => {
    const tx = bet();
    tx.reject(FailureCode.InsufficientBalance, brl('10.00'), now);
    expect(WagerTransactionRejected.from(tx, ctx).toJSON().data.failureCode).toBe('INSUFFICIENT_BALANCE');
  });

  test('WagerTransactionPendingReference carrega tentativas e próxima tentativa', () => {
    const refund = bet(Kind.Refund, { referenceExternalTransactionId: 'bet-x', externalTransactionId: 'ext-2' });
    refund.markPendingReference(now);
    const data = WagerTransactionPendingReference.from(refund, ctx).toJSON().data;
    expect(data.attempts).toBe(1);
    expect(data.nextAttemptAt).toBe('2026-12-03T10:00:01.000Z'); // now + 1s (1ª tentativa)
    expect(data.referenceExternalTransactionId).toBe('bet-x');
  });

  test('cada evento tem eventId único', () => {
    const tx = bet();
    tx.markProcessed(undefined, brl('75.00'), now);
    const a = WagerTransactionProcessed.from(tx, ctx);
    const b = WagerTransactionProcessed.from(tx, ctx);
    expect(a.eventId).not.toBe(b.eventId);
  });
});

describe('OutboxMessage', () => {
  function enqueued() {
    const tx = bet();
    tx.markProcessed(undefined, brl('75.00'), now);
    return OutboxMessage.enqueue(WagerTransactionProcessed.from(tx, ctx));
  }

  test('enqueue: id = eventId, payload = envelope, pendente e devida imediatamente', () => {
    const tx = bet();
    tx.markProcessed(undefined, brl('75.00'), now);
    const event = WagerTransactionProcessed.from(tx, ctx);
    const msg = OutboxMessage.enqueue(event);

    expect(msg.id).toBe(event.eventId);
    expect(msg.eventType).toBe('WagerTransactionProcessed');
    expect(msg.aggregateId).toBe('wallet-1');
    expect(msg.payload).toEqual(event.toJSON() as unknown as Record<string, unknown>);
    expect(msg.attempts).toBe(0);
    expect(msg.isPending()).toBe(true);
    expect(msg.isDue(now)).toBe(true);
  });

  test('scheduleRetry aplica backoff exponencial com teto de 5 min', () => {
    const msg = enqueued();
    const delays: number[] = [];
    for (let i = 0; i < 12; i++) {
      msg.scheduleRetry(now);
      delays.push(msg.nextAttemptAt!.getTime() - now.getTime());
    }
    expect(delays.slice(0, 4)).toEqual([1000, 2000, 4000, 8000]);
    expect(Math.max(...delays)).toBe(300_000);
    expect(msg.attempts).toBe(12);
    expect(msg.isDue(now)).toBe(false);                                  
    expect(msg.isDue(new Date(now.getTime() + 300_000))).toBe(true);     
  });

  test('markPublished tira da fila; publicar duas vezes é erro de programação', () => {
    const msg = enqueued();
    msg.markPublished(now);
    expect(msg.isPending()).toBe(false);
    expect(msg.isDue(now)).toBe(false);
    expect(() => msg.markPublished(now)).toThrow(InvariantViolationError);
    expect(() => msg.scheduleRetry(now)).toThrow(InvariantViolationError);
  });
});

describe('InboxMessage', () => {
  test('recebida, ainda não processada', () => {
    const msg = InboxMessage.receive({ messageId: 'm1', consumerName: 'wager-consumer', payloadHash: 'h', now });
    expect(msg.isProcessed()).toBe(false);
    expect(msg.receivedAt).toEqual(now);
  });

  test('markProcessed uma única vez', () => {
    const msg = InboxMessage.receive({ messageId: 'm1', consumerName: 'wager-consumer', payloadHash: 'h', now });
    msg.markProcessed(now);
    expect(msg.isProcessed()).toBe(true);
    expect(() => msg.markProcessed(now)).toThrow(InvariantViolationError);
  });
});