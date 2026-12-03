import { InvalidTransactionStateError, InvalidWagerTransactionError } from './domain-error';
import { FailureCode } from './failure-code';
import { Money } from './money';
import { LedgerDirection } from './wallet-ledger-entry';

export enum WagerTransactionKind {
  Opening = 'OPENING', 
  Bet = 'BET',
  Win = 'WIN',
  Loss = 'LOSS',
  Refund = 'REFUND',
  Rollback = 'ROLLBACK',
}

export enum WagerTransactionStatus {
  Pending = 'PENDING', 
  PendingReference = 'PENDING_REFERENCE', 
  Processed = 'PROCESSED', 
  Rejected = 'REJECTED', 
  Failed = 'FAILED', 
}

const TERMINAL = new Set([
  WagerTransactionStatus.Processed,
  WagerTransactionStatus.Rejected,
  WagerTransactionStatus.Failed,
]);

const ALLOWED_REFERENCE_KINDS: Partial<Record<WagerTransactionKind, ReadonlySet<WagerTransactionKind>>> = {
  [WagerTransactionKind.Refund]: new Set([WagerTransactionKind.Bet]),
  [WagerTransactionKind.Rollback]: new Set([
    WagerTransactionKind.Bet,
    WagerTransactionKind.Win,
    WagerTransactionKind.Refund,
  ]),
};

export const REFERENCE_RETRY_POLICY = {
  baseDelayMs: 1_000,
  maxDelayMs: 60_000,
  maxAttempts: 10,
} as const;

export interface CreateWagerTransactionProps {
  providerId: string;
  externalTransactionId: string;
  idempotencyKey: string;
  payloadHash: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: WagerTransactionKind;
  money: Money;
  referenceExternalTransactionId?: string;
  now: Date;
}

export interface WagerTransactionState {
  id: string;
  providerId: string;
  externalTransactionId: string;
  idempotencyKey: string;
  payloadHash: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: WagerTransactionKind;
  money: Money;
  referenceExternalTransactionId: string | undefined;
  createdAt: Date;
  status: WagerTransactionStatus;
  referenceTransactionId: string | undefined;
  failureCode: FailureCode | undefined;
  processedAt: Date | undefined;
  balanceAfter: Money | undefined;
  attempts: number;
  nextAttemptAt: Date | undefined;
}

export class WagerTransaction {
  private constructor(
    public readonly id: string,
    public readonly providerId: string,
    public readonly externalTransactionId: string,
    public readonly idempotencyKey: string,
    public readonly payloadHash: string,
    public readonly walletId: string,
    public readonly playerId: string,
    public readonly roundId: string,
    public readonly gameId: string,
    public readonly kind: WagerTransactionKind,
    public readonly money: Money,
    public readonly referenceExternalTransactionId: string | undefined,
    public readonly createdAt: Date,
    private _status: WagerTransactionStatus,
    private _referenceTransactionId: string | undefined,
    private _failureCode: FailureCode | undefined,
    private _processedAt: Date | undefined,
    private _balanceAfter: Money | undefined,
    private _attempts: number,
    private _nextAttemptAt: Date | undefined,
  ) {}

  static create(props: CreateWagerTransactionProps): WagerTransaction {
    if (props.kind === WagerTransactionKind.Opening) {
      throw new InvalidWagerTransactionError('OPENING é interno e não pode ser submetido por provedor');
    }
    return WagerTransaction.build(props);
  }

  static createOpening(props: { walletId: string; playerId: string; money: Money; now: Date }): WagerTransaction {
    const id = Bun.randomUUIDv7();
    return WagerTransaction.build(
      {
        providerId: 'internal',
        externalTransactionId: `opening:${props.walletId}`, 
        idempotencyKey: `internal:opening:${props.walletId}`,
        payloadHash: '0'.repeat(64),                       
        walletId: props.walletId,
        playerId: props.playerId,
        roundId: 'opening',
        gameId: 'internal',
        kind: WagerTransactionKind.Opening,
        money: props.money,
        now: props.now,
      },
      id,
    );
  }

  private static build(props: CreateWagerTransactionProps, id: string = Bun.randomUUIDv7()): WagerTransaction {
    const tx = new WagerTransaction(
      id,
      props.providerId,
      props.externalTransactionId,
      props.idempotencyKey,
      props.payloadHash,
      props.walletId,
      props.playerId,
      props.roundId,
      props.gameId,
      props.kind,
      props.money,
      props.referenceExternalTransactionId,
      props.now,
      WagerTransactionStatus.Pending, 
      undefined,
      undefined,
      undefined,
      undefined,
      0,
      undefined,
    );

    if (tx.requiresReference() && !tx.referenceExternalTransactionId) {
      throw new InvalidWagerTransactionError(`${tx.kind} exige referenceExternalTransactionId`);
    }
    if (tx.referenceExternalTransactionId === tx.externalTransactionId) {
      throw new InvalidWagerTransactionError('uma transação não pode referenciar a si mesma');
    }
    if (tx.affectsBalance() && !tx.money.isPositive()) {
      throw new InvalidWagerTransactionError(`${tx.kind} exige valor maior que zero`);
    }
    return tx;
  }

  static rehydrate(state: WagerTransactionState): WagerTransaction {
    return new WagerTransaction(
      state.id,
      state.providerId,
      state.externalTransactionId,
      state.idempotencyKey,
      state.payloadHash,
      state.walletId,
      state.playerId,
      state.roundId,
      state.gameId,
      state.kind,
      state.money,
      state.referenceExternalTransactionId,
      state.createdAt,
      state.status,
      state.referenceTransactionId,
      state.failureCode,
      state.processedAt,
      state.balanceAfter,
      state.attempts,
      state.nextAttemptAt,
    );
  }

  get status(): WagerTransactionStatus {
    return this._status;
  }
  get referenceTransactionId(): string | undefined {
    return this._referenceTransactionId;
  }
  get failureCode(): FailureCode | undefined {
    return this._failureCode;
  }
  get processedAt(): Date | undefined {
    return this._processedAt;
  }
  get balanceAfter(): Money | undefined {
    return this._balanceAfter;
  }
  get attempts(): number {
    return this._attempts;
  }
  get nextAttemptAt(): Date | undefined {
    return this._nextAttemptAt;
  }

  markProcessed(referenceTransactionId: string | undefined, balanceAfter: Money, at: Date): void {
    this.assertNotTerminal(WagerTransactionStatus.Processed);
    this._status = WagerTransactionStatus.Processed;
    this._referenceTransactionId = referenceTransactionId;
    this._balanceAfter = balanceAfter;
    this._processedAt = at;
    this._nextAttemptAt = undefined;
  }

  markPendingReference(now: Date): void {
    this.assertNotTerminal(WagerTransactionStatus.PendingReference);
    if (!this.requiresReference()) {
      throw new InvalidTransactionStateError(this.id, this._status, WagerTransactionStatus.PendingReference);
    }
    const { baseDelayMs, maxDelayMs } = REFERENCE_RETRY_POLICY;
    const delay = Math.min(baseDelayMs * 2 ** this._attempts, maxDelayMs);
    this._status = WagerTransactionStatus.PendingReference;
    this._attempts += 1;
    this._nextAttemptAt = new Date(now.getTime() + delay);
  }

  hasExhaustedReferenceRetries(): boolean {
    return this._attempts >= REFERENCE_RETRY_POLICY.maxAttempts;
  }

  reject(code: FailureCode, observedBalance: Money | undefined, at: Date): void {
    this.assertNotTerminal(WagerTransactionStatus.Rejected);
    this._status = WagerTransactionStatus.Rejected;
    this._failureCode = code;
    this._balanceAfter = observedBalance;
    this._processedAt = at;
    this._nextAttemptAt = undefined;
  }

  fail(code: FailureCode, at: Date): void {
    this.assertNotTerminal(WagerTransactionStatus.Failed);
    this._status = WagerTransactionStatus.Failed;
    this._failureCode = code;
    this._processedAt = at;
    this._nextAttemptAt = undefined;
  }

  isTerminal(): boolean {
    return TERMINAL.has(this._status);
  }

  affectsBalance(): boolean {
    return this.kind !== WagerTransactionKind.Loss;
  }

  requiresReference(): boolean {
    return this.kind === WagerTransactionKind.Refund || this.kind === WagerTransactionKind.Rollback;
  }

  isReversal(): boolean {
    return this.requiresReference();
  }

  matchesPayload(payloadHash: string): boolean {
    return this.payloadHash === payloadHash;
  }

  ledgerDirectionFor(reference?: WagerTransaction): LedgerDirection {
    switch (this.kind) {
      case WagerTransactionKind.Bet:
        return LedgerDirection.Debit;
      case WagerTransactionKind.Win:
      case WagerTransactionKind.Refund:
      case WagerTransactionKind.Opening:
        return LedgerDirection.Credit;
      case WagerTransactionKind.Rollback: {
        if (!reference) {
          throw new InvalidWagerTransactionError('ROLLBACK precisa da referência para definir a direção');
        }
        const original = reference.ledgerDirectionFor();
        return original === LedgerDirection.Debit ? LedgerDirection.Credit : LedgerDirection.Debit;
      }
      case WagerTransactionKind.Loss:
        throw new InvalidWagerTransactionError('LOSS não movimenta saldo e não tem direção');
    }
  }

  referenceViolation(reference: WagerTransaction): FailureCode | undefined {
    const sameContext =
      reference.providerId === this.providerId &&
      reference.playerId === this.playerId &&
      reference.walletId === this.walletId &&
      reference.money.currency === this.money.currency &&
      reference.roundId === this.roundId;
    if (!sameContext) return FailureCode.ReferenceMismatch;

    const allowed = ALLOWED_REFERENCE_KINDS[this.kind];
    if (!allowed?.has(reference.kind)) return FailureCode.InvalidReferenceKind;

    if (reference.status !== WagerTransactionStatus.Processed) return FailureCode.ReferenceNotProcessed;

    if (!reference.money.equals(this.money)) return FailureCode.ReversalAmountMismatch;

    return undefined;
  }

  private assertNotTerminal(to: WagerTransactionStatus): void {
    if (this.isTerminal()) {
      throw new InvalidTransactionStateError(this.id, this._status, to);
    }
  }
}