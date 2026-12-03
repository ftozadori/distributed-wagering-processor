import { CurrencyMismatchError, InsufficientBalanceError, InvariantViolationError } from '../domain/domain-error';
import type { EventContext, IntegrationEvent } from '../domain/events/integration-event';
import {
  WagerTransactionPendingReference,
  WagerTransactionProcessed,
  WagerTransactionRejected,
  WalletBalanceChanged,
} from '../domain/events/wallet-events';
import { FailureCode } from '../domain/failure-code';
import { InboxMessage } from '../domain/inbox-message';
import { Money } from '../domain/money';
import { OutboxMessage } from '../domain/outbox-message';
import { WagerTransaction, WagerTransactionKind, WagerTransactionStatus } from '../domain/wager-transaction';
import type { Wallet } from '../domain/wallet';
import { LedgerDirection, type WalletLedgerEntry } from '../domain/wallet-ledger-entry';
import {
  DuplicateTransactionError,
  IdempotencyConflictError,
  InvalidInputError,
  WalletNotFoundError,
  WalletPlayerMismatchError,
} from './errors';
import { payloadHash } from './payload-hash';
import { systemClock, type Clock } from './ports/clock';
import { noopMetrics, type Metrics } from './ports/metrics';
import type { WalletStore, WalletStoreScope } from './ports/wallet-store';
import { requireText, requireUuid } from './validation';
import type { ProcessingContext, SubmitWagerCommand, WagerResult } from './wager-command';

const PROVIDER_KINDS = new Set<string>([
  WagerTransactionKind.Bet,
  WagerTransactionKind.Win,
  WagerTransactionKind.Loss,
  WagerTransactionKind.Refund,
  WagerTransactionKind.Rollback,
]);

const MAX_DUPLICATE_RETRIES = 3;

interface ParsedCommand {
  command: SubmitWagerCommand;
  kind: WagerTransactionKind;
  money: Money;
  hash: string;
}

export class ProcessWagerTransaction {
  constructor(
    private readonly store: WalletStore,
    private readonly clock: Clock = systemClock,
    private readonly metrics: Metrics = noopMetrics,
  ) {}

  async execute(command: SubmitWagerCommand, ctx: ProcessingContext): Promise<WagerResult> {
    const parsed = this.parse(command);
    const startedAt = performance.now();
    const source = ctx.inbox ? 'sqs' : 'http';

    for (let attempt = 1; ; attempt++) {
      try {
        const result = await this.store.transaction((scope) => this.process(scope, parsed, ctx));
        this.metrics.wagerProcessed(
          { source, kind: parsed.kind, status: result.status, replay: result.idempotentReplay },
          (performance.now() - startedAt) / 1000,
        );
        return result;
      } catch (error) {
        if (error instanceof IdempotencyConflictError) this.metrics.duplicateDetected('idempotency_conflict');
        if (error instanceof DuplicateTransactionError && attempt < MAX_DUPLICATE_RETRIES) {
          this.metrics.concurrencyRetry();
          continue;
        }
        throw error;
      }
    }
  }

  async retryPendingReference(transactionId: string, correlationId: string): Promise<WagerTransactionStatus | undefined> {
    return this.store.transaction(async (scope) => {
      const peek = await scope.findTransactionById(transactionId);
      if (!peek || peek.status !== WagerTransactionStatus.PendingReference) return undefined;

      const wallet = await scope.lockWallet(peek.walletId);
      if (!wallet) throw new InvariantViolationError(`carteira ${peek.walletId} não encontrada`);
      const tx = await scope.lockTransaction(transactionId);
      const now = this.clock.now();
      if (!tx || tx.status !== WagerTransactionStatus.PendingReference) return undefined;
      if (tx.nextAttemptAt && tx.nextAttemptAt.getTime() > now.getTime()) return undefined;

      const versionBefore = wallet.version;
      const entry = await this.settle(scope, wallet, tx, now);

      await scope.updateTransaction(tx);
      if (entry) {
        await scope.updateWalletBalance(wallet, versionBefore);
        await scope.insertLedgerEntry(entry);
      }
      const eventCtx: EventContext = { correlationId, causationId: tx.id, now };
      await scope.enqueueOutbox(this.eventsFor(tx, wallet, entry, eventCtx, false));
      return tx.status;
    });
  }

  private parse(command: SubmitWagerCommand): ParsedCommand {
    requireText(command.idempotencyKey, 'Idempotency-Key');
    requireText(command.providerId, 'providerId');
    requireText(command.externalTransactionId, 'externalTransactionId');
    requireUuid(command.playerId, 'playerId');
    requireUuid(command.walletId, 'walletId');
    requireText(command.roundId, 'roundId');
    requireText(command.gameId, 'gameId');
    if (command.referenceExternalTransactionId !== undefined) {
      requireText(command.referenceExternalTransactionId, 'referenceExternalTransactionId');
    }
    if (typeof command.kind !== 'string' || !PROVIDER_KINDS.has(command.kind)) {
      throw new InvalidInputError(`kind deve ser um de: ${[...PROVIDER_KINDS].join(', ')}`);
    }
    if (typeof command.money !== 'object' || command.money === null) {
      throw new InvalidInputError('money é obrigatório');
    }
    const money = Money.from(command.money);

    const hash = payloadHash({
      providerId: command.providerId,
      externalTransactionId: command.externalTransactionId,
      playerId: command.playerId.toLowerCase(),
      walletId: command.walletId.toLowerCase(),
      roundId: command.roundId,
      gameId: command.gameId,
      kind: command.kind,
      money: money.toJSON(),
      referenceExternalTransactionId: command.referenceExternalTransactionId,
    });

    return {
      command: {
        ...command,
        playerId: command.playerId.toLowerCase(),
        walletId: command.walletId.toLowerCase(),
      },
      kind: command.kind as WagerTransactionKind,
      money,
      hash,
    };
  }

  private async process(scope: WalletStoreScope, parsed: ParsedCommand, ctx: ProcessingContext): Promise<WagerResult> {
    const { command, hash } = parsed;
    const now = this.clock.now();
    const eventCtx: EventContext = { correlationId: ctx.correlationId, causationId: ctx.inbox?.messageId, now };

    let inbox: InboxMessage | undefined;
    if (ctx.inbox) {
      inbox = InboxMessage.receive({ ...ctx.inbox, payloadHash: hash, now });
      const isNew = await scope.insertInboxIfAbsent(inbox);
      if (!isNew) {
        this.metrics.duplicateDetected('inbox_redelivery');
        const wallet = await scope.lockWallet(command.walletId);
        const original = await scope.findTransactionByIdempotencyKey(command.idempotencyKey);
        if (!wallet || !original) {
          throw new InvariantViolationError(`inbox registrada sem transação para ${command.idempotencyKey}`);
        }
        return this.toResult(original, wallet, true);
      }
    }

    const lockStartedAt = performance.now();
    const wallet = await scope.lockWallet(command.walletId);
    this.metrics.walletLockWait((performance.now() - lockStartedAt) / 1000);
    if (!wallet) throw new WalletNotFoundError(command.walletId);

    const existing =
      (await scope.findTransactionByIdempotencyKey(command.idempotencyKey)) ??
      (await scope.findTransactionByExternalId(command.providerId, command.externalTransactionId));
    if (existing) {
      if (existing.idempotencyKey !== command.idempotencyKey || !existing.matchesPayload(hash)) {
        throw new IdempotencyConflictError(command.idempotencyKey);
      }
      this.metrics.duplicateDetected('idempotent_replay');
      if (inbox) await this.finishInbox(scope, inbox, now);
      return this.toResult(existing, wallet, true);
    }

    if (wallet.playerId !== command.playerId) {
      throw new WalletPlayerMismatchError(wallet.id, command.playerId);
    }
    if (wallet.currency !== parsed.money.currency) {
      throw new CurrencyMismatchError(wallet.currency, parsed.money.currency);
    }

    const tx = WagerTransaction.create({
      providerId: command.providerId,
      externalTransactionId: command.externalTransactionId,
      idempotencyKey: command.idempotencyKey,
      payloadHash: hash,
      walletId: wallet.id,
      playerId: command.playerId,
      roundId: command.roundId,
      gameId: command.gameId,
      kind: parsed.kind,
      money: parsed.money,
      referenceExternalTransactionId: command.referenceExternalTransactionId,
      now,
    });
    const versionBefore = wallet.version;
    const entry = await this.settle(scope, wallet, tx, now);

    await scope.insertTransaction(tx);
    if (entry) {
      await scope.updateWalletBalance(wallet, versionBefore);
      await scope.insertLedgerEntry(entry);
    }
    await scope.enqueueOutbox(this.eventsFor(tx, wallet, entry, eventCtx, true));
    if (inbox) await this.finishInbox(scope, inbox, now);

    return this.toResult(tx, wallet, false);
  }

  private async settle(
    scope: WalletStoreScope,
    wallet: Wallet,
    tx: WagerTransaction,
    now: Date,
  ): Promise<WalletLedgerEntry | undefined> {
    if (!tx.affectsBalance()) {
      tx.markProcessed(undefined, wallet.balance, now);
      return undefined;
    }

    if (!tx.requiresReference()) {
      try {
        const entry = this.move(wallet, tx.ledgerDirectionFor(), tx, now);
        tx.markProcessed(undefined, wallet.balance, now);
        return entry;
      } catch (error) {
        if (error instanceof InsufficientBalanceError) {
          tx.reject(FailureCode.InsufficientBalance, wallet.balance, now);
          return undefined;
        }
        throw error;
      }
    }

    const reference = await scope.findTransactionByExternalId(tx.providerId, tx.referenceExternalTransactionId!);
    if (!reference || !reference.isTerminal()) {
      if (tx.hasExhaustedReferenceRetries()) {
        tx.reject(FailureCode.ReferenceNotFound, wallet.balance, now);
      } else {
        tx.markPendingReference(now);
      }
      return undefined;
    }

    const violation = tx.referenceViolation(reference);
    if (violation) {
      tx.reject(violation, wallet.balance, now);
      return undefined;
    }
    if (await scope.hasProcessedReversal(reference.id, tx.kind)) {
      tx.reject(FailureCode.ReferenceAlreadyReversed, wallet.balance, now);
      return undefined;
    }

    try {
      const entry = this.move(wallet, tx.ledgerDirectionFor(reference), tx, now);
      tx.markProcessed(reference.id, wallet.balance, now);
      return entry;
    } catch (error) {
      if (error instanceof InsufficientBalanceError) {
        tx.reject(FailureCode.ReversalInsufficientBalance, wallet.balance, now);
        return undefined;
      }
      throw error;
    }
  }

  private move(wallet: Wallet, direction: LedgerDirection, tx: WagerTransaction, now: Date): WalletLedgerEntry {
    return direction === LedgerDirection.Debit ? wallet.debit(tx.money, tx.id, now) : wallet.credit(tx.money, tx.id, now);
  }

  private eventsFor(
    tx: WagerTransaction,
    wallet: Wallet,
    entry: WalletLedgerEntry | undefined,
    ctx: EventContext,
    firstAttempt: boolean,
  ): OutboxMessage[] {
    const events: IntegrationEvent<unknown>[] = [];
    switch (tx.status) {
      case WagerTransactionStatus.Processed:
        events.push(WagerTransactionProcessed.from(tx, ctx));
        if (entry) events.push(WalletBalanceChanged.from(wallet, entry, ctx));
        break;
      case WagerTransactionStatus.Rejected:
        events.push(WagerTransactionRejected.from(tx, ctx));
        break;
      case WagerTransactionStatus.PendingReference:
        if (firstAttempt) events.push(WagerTransactionPendingReference.from(tx, ctx));
        break;
      default:
        break;
    }
    return events.map((event) => OutboxMessage.enqueue(event));
  }

  private async finishInbox(scope: WalletStoreScope, inbox: InboxMessage, now: Date): Promise<void> {
    inbox.markProcessed(now);
    await scope.markInboxProcessed(inbox);
  }

  private toResult(tx: WagerTransaction, wallet: Wallet, idempotentReplay: boolean): WagerResult {
    return {
      transactionId: tx.id,
      status: tx.status,
      balance: (tx.balanceAfter ?? wallet.balance).toJSON(),
      idempotentReplay,
      ...(tx.failureCode ? { failureCode: tx.failureCode } : {}),
    };
  }
}
