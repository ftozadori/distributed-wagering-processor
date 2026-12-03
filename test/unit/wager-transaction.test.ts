import { describe, expect, test } from 'bun:test';
import { Money } from '../../src/domain/money';
import { FailureCode } from '../../src/domain/failure-code';
import { LedgerDirection } from '../../src/domain/wallet-ledger-entry';
import {
  REFERENCE_RETRY_POLICY,
  WagerTransaction,
  WagerTransactionKind as Kind,       
  WagerTransactionStatus as Status,
  type CreateWagerTransactionProps,   
} from '../../src/domain/wager-transaction';
import { InvalidTransactionStateError, InvalidWagerTransactionError } from '../../src/domain/domain-error';

const brl = (amount: string) => Money.from({ amount, currency: 'BRL' });
const now = new Date('2026-12-03T10:00:00Z');

let seq = 0;
function tx(overrides: Partial<CreateWagerTransactionProps> = {}): WagerTransaction {
  seq += 1;
  return WagerTransaction.create({
    providerId: 'provider-a',
    externalTransactionId: `ext-${seq}`,
    idempotencyKey: `provider-a:ext-${seq}`,
    payloadHash: 'a'.repeat(64),
    walletId: 'wallet-1',
    playerId: 'player-1',
    roundId: 'round-1',
    gameId: 'fortune-chimp',
    kind: Kind.Bet,
    money: brl('25.00'),
    now,
    ...overrides, 
  });
}

function processed(t: WagerTransaction): WagerTransaction {
  t.markProcessed(undefined, brl('100.00'), now);
  return t;
}

describe('WagerTransaction — criação', () => {
  test('nasce PENDING, sem failureCode e com 0 tentativas', () => {
    const t = tx();
    expect(t.status).toBe(Status.Pending);
    expect(t.failureCode).toBeUndefined();
    expect(t.attempts).toBe(0);
    expect(t.isTerminal()).toBe(false);
  });

  test('OPENING não pode ser criado por provedor', () => {
    expect(() => tx({ kind: Kind.Opening })).toThrow(InvalidWagerTransactionError);
  });

  test('createOpening cria a transação interna de abertura', () => {
    const t = WagerTransaction.createOpening({ walletId: 'w', playerId: 'p', money: brl('1000.00'), now });
    expect(t.kind).toBe(Kind.Opening);
    expect(t.ledgerDirectionFor()).toBe(LedgerDirection.Credit);
  });

  test.each([Kind.Refund, Kind.Rollback])('%s sem referência é inválido', (kind) => {
    expect(() => tx({ kind })).toThrow(InvalidWagerTransactionError);
  });

  test('não pode referenciar a si mesma', () => {
    expect(() =>
      tx({ kind: Kind.Refund, externalTransactionId: 'x', referenceExternalTransactionId: 'x' }),
    ).toThrow(InvalidWagerTransactionError);
  });

  test.each([Kind.Bet, Kind.Win, Kind.Refund, Kind.Rollback])('%s com valor zero é inválido', (kind) => {
    expect(() => tx({ kind, money: brl('0.00'), referenceExternalTransactionId: 'ref' })).toThrow(
      InvalidWagerTransactionError,
    );
  });

  test('LOSS pode ter valor zero (não movimenta saldo)', () => {
    expect(tx({ kind: Kind.Loss, money: brl('0.00') }).affectsBalance()).toBe(false);
  });
});

describe('WagerTransaction — regras por tipo', () => {
  test('BET debita; WIN e REFUND creditam', () => {
    expect(tx({ kind: Kind.Bet }).ledgerDirectionFor()).toBe(LedgerDirection.Debit);
    expect(tx({ kind: Kind.Win }).ledgerDirectionFor()).toBe(LedgerDirection.Credit);
    expect(tx({ kind: Kind.Refund, referenceExternalTransactionId: 'r' }).ledgerDirectionFor()).toBe(
      LedgerDirection.Credit,
    );
  });

  test('LOSS não afeta saldo e não tem direção', () => {
    const loss = tx({ kind: Kind.Loss });
    expect(loss.affectsBalance()).toBe(false);
    expect(() => loss.ledgerDirectionFor()).toThrow(InvalidWagerTransactionError);
  });

  test('ROLLBACK inverte a direção da referência', () => {
    const rollback = tx({ kind: Kind.Rollback, referenceExternalTransactionId: 'r' });
    expect(rollback.ledgerDirectionFor(tx({ kind: Kind.Bet }))).toBe(LedgerDirection.Credit);
    expect(rollback.ledgerDirectionFor(tx({ kind: Kind.Win }))).toBe(LedgerDirection.Debit);
    expect(
      rollback.ledgerDirectionFor(tx({ kind: Kind.Refund, referenceExternalTransactionId: 'b' })),
    ).toBe(LedgerDirection.Debit);
  });

  test('ROLLBACK sem a referência carregada não define direção', () => {
    const rollback = tx({ kind: Kind.Rollback, referenceExternalTransactionId: 'r' });
    expect(() => rollback.ledgerDirectionFor()).toThrow(InvalidWagerTransactionError);
  });
});

describe('WagerTransaction — validação de referência', () => {
  const bet = () => processed(tx({ kind: Kind.Bet }));

  test('REFUND de BET PROCESSED com mesmo contexto e valor é válido', () => {
    const refund = tx({ kind: Kind.Refund, referenceExternalTransactionId: 'r' });
    expect(refund.referenceViolation(bet())).toBeUndefined();
  });

  test('REFUND só referencia BET', () => {
    const refund = tx({ kind: Kind.Refund, referenceExternalTransactionId: 'r' });
    expect(refund.referenceViolation(processed(tx({ kind: Kind.Win })))).toBe(FailureCode.InvalidReferenceKind);
  });

  test('ROLLBACK referencia BET, WIN ou REFUND — não LOSS', () => {
    const rollback = tx({ kind: Kind.Rollback, referenceExternalTransactionId: 'r' });
    expect(rollback.referenceViolation(bet())).toBeUndefined();
    expect(rollback.referenceViolation(processed(tx({ kind: Kind.Win })))).toBeUndefined();
    const loss = tx({ kind: Kind.Loss });
    loss.markProcessed(undefined, brl('100.00'), now);
    expect(rollback.referenceViolation(loss)).toBe(FailureCode.InvalidReferenceKind);
  });

  test.each([
    ['providerId', { providerId: 'provider-b' }],
    ['playerId', { playerId: 'player-2' }],
    ['walletId', { walletId: 'wallet-2' }],
    ['roundId', { roundId: 'round-2' }],
    ['moeda', { money: Money.from({ amount: '25.00', currency: 'USD' }) }],
  ])('referência com %s diferente → REFERENCE_MISMATCH', (_label, override) => {
    const refund = tx({ kind: Kind.Refund, referenceExternalTransactionId: 'r', ...override });
    expect(refund.referenceViolation(bet())).toBe(FailureCode.ReferenceMismatch);
  });

  test('referência não PROCESSED → REFERENCE_NOT_PROCESSED', () => {
    const rejectedBet = tx({ kind: Kind.Bet });
    rejectedBet.reject(FailureCode.InsufficientBalance, brl('0.00'), now);
    const refund = tx({ kind: Kind.Refund, referenceExternalTransactionId: 'r' });
    expect(refund.referenceViolation(rejectedBet)).toBe(FailureCode.ReferenceNotProcessed);
  });

  test('valor diferente da referência → REVERSAL_AMOUNT_MISMATCH', () => {
    const refund = tx({ kind: Kind.Refund, referenceExternalTransactionId: 'r', money: brl('10.00') });
    expect(refund.referenceViolation(bet())).toBe(FailureCode.ReversalAmountMismatch);
  });
});

describe('WagerTransaction — transições de estado', () => {
  test('PENDING → PROCESSED guarda saldo e data', () => {
    const t = tx();
    t.markProcessed(undefined, brl('75.00'), now);
    expect(t.status).toBe(Status.Processed);
    expect(t.balanceAfter?.equals(brl('75.00'))).toBe(true);
    expect(t.processedAt).toEqual(now);
    expect(t.isTerminal()).toBe(true);
  });

  test('PENDING → REJECTED guarda failureCode', () => {
    const t = tx();
    t.reject(FailureCode.InsufficientBalance, brl('10.00'), now);
    expect(t.status).toBe(Status.Rejected);
    expect(t.failureCode).toBe(FailureCode.InsufficientBalance);
  });

  test('PENDING → FAILED guarda failureCode', () => {
    const t = tx();
    t.fail(FailureCode.ProcessingFailed, now);
    expect(t.status).toBe(Status.Failed);
    expect(t.isTerminal()).toBe(true);
  });

  test.each([
    ['PROCESSED', (t: WagerTransaction) => t.markProcessed(undefined, brl('1.00'), now)],
    ['REJECTED', (t: WagerTransaction) => t.reject(FailureCode.InsufficientBalance, undefined, now)],
    ['FAILED', (t: WagerTransaction) => t.fail(FailureCode.ProcessingFailed, now)],
  ])('estado terminal %s não aceita nenhuma transição', (_label, finish) => {
    const t = tx({ kind: Kind.Refund, referenceExternalTransactionId: 'r' });
    finish(t);
    expect(() => t.markProcessed(undefined, brl('1.00'), now)).toThrow(InvalidTransactionStateError);
    expect(() => t.reject(FailureCode.InsufficientBalance, undefined, now)).toThrow(InvalidTransactionStateError);
    expect(() => t.fail(FailureCode.ProcessingFailed, now)).toThrow(InvalidTransactionStateError);
    expect(() => t.markPendingReference(now)).toThrow(InvalidTransactionStateError);
  });

  test('só REFUND/ROLLBACK podem ficar PENDING_REFERENCE', () => {
    expect(() => tx({ kind: Kind.Bet }).markPendingReference(now)).toThrow(InvalidTransactionStateError);
  });

  test('PENDING_REFERENCE agenda tentativas com backoff exponencial e teto', () => {
    const t = tx({ kind: Kind.Refund, referenceExternalTransactionId: 'r' });
    const delays: number[] = [];
    for (let i = 0; i < REFERENCE_RETRY_POLICY.maxAttempts; i++) {
      t.markPendingReference(now);
      delays.push(t.nextAttemptAt!.getTime() - now.getTime());
    }
    expect(t.status).toBe(Status.PendingReference);
    expect(delays.slice(0, 7)).toEqual([1000, 2000, 4000, 8000, 16000, 32000, 60000]); // dobra até o teto
    expect(Math.max(...delays)).toBe(REFERENCE_RETRY_POLICY.maxDelayMs);
    expect(t.hasExhaustedReferenceRetries()).toBe(true);
  });

  test('PENDING_REFERENCE → PROCESSED quando a referência chega', () => {
    const t = tx({ kind: Kind.Refund, referenceExternalTransactionId: 'r' });
    t.markPendingReference(now);
    t.markProcessed('internal-ref-id', brl('125.00'), now);
    expect(t.status).toBe(Status.Processed);
    expect(t.referenceTransactionId).toBe('internal-ref-id');
    expect(t.nextAttemptAt).toBeUndefined();
  });

  test('PENDING_REFERENCE esgotado → REJECTED com REFERENCE_NOT_FOUND', () => {
    const t = tx({ kind: Kind.Rollback, referenceExternalTransactionId: 'r' });
    t.markPendingReference(now);
    t.reject(FailureCode.ReferenceNotFound, undefined, now);
    expect(t.status).toBe(Status.Rejected);
    expect(t.failureCode).toBe(FailureCode.ReferenceNotFound);
  });
});

describe('WagerTransaction — idempotência', () => {
  test('matchesPayload compara o hash', () => {
    const t = tx({ payloadHash: 'b'.repeat(64) });
    expect(t.matchesPayload('b'.repeat(64))).toBe(true);
    expect(t.matchesPayload('c'.repeat(64))).toBe(false);
  });
});