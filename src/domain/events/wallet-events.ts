import type { MoneyProps } from '../money';
import type { FailureCode } from '../failure-code';
import type { WagerTransaction } from '../wager-transaction';
import type { Wallet } from '../wallet';
import type { LedgerDirection, WalletLedgerEntry } from '../wallet-ledger-entry';
import { IntegrationEvent, type EventContext } from './integration-event';

export interface WalletBalanceChangedData {
  walletId: string;
  transactionId: string;
  direction: LedgerDirection;
  money: MoneyProps;          
  balanceBefore: MoneyProps;
  balanceAfter: MoneyProps;
  walletVersion: number;
}

export class WalletBalanceChanged extends IntegrationEvent<WalletBalanceChangedData> {
  readonly eventType = 'WalletBalanceChanged';
  readonly version = 1;  

  static from(wallet: Wallet, entry: WalletLedgerEntry, ctx: EventContext): WalletBalanceChanged {
    return new WalletBalanceChanged(
      IntegrationEvent.baseProps(
        wallet.id,
        {
          walletId: wallet.id,
          transactionId: entry.transactionId,
          direction: entry.direction,
          money: entry.money.toJSON(),           
          balanceBefore: entry.balanceBefore.toJSON(),
          balanceAfter: entry.balanceAfter.toJSON(),
          walletVersion: entry.walletVersion,
        },
        ctx,
      ),
    );
  }
}

interface WagerTransactionEventBase {
  transactionId: string;
  providerId: string;
  externalTransactionId: string;
  walletId: string;
  playerId: string;
  roundId: string;
  kind: string;
  money: MoneyProps;
  referenceExternalTransactionId?: string;
}

function baseData(tx: WagerTransaction): WagerTransactionEventBase {
  return {
    transactionId: tx.id,
    providerId: tx.providerId,
    externalTransactionId: tx.externalTransactionId,
    walletId: tx.walletId,
    playerId: tx.playerId,
    roundId: tx.roundId,
    kind: tx.kind,
    money: tx.money.toJSON(),
    ...(tx.referenceExternalTransactionId ? { referenceExternalTransactionId: tx.referenceExternalTransactionId } : {}),
  };
}

export interface WagerTransactionProcessedData extends WagerTransactionEventBase {
  referenceTransactionId?: string;
  balanceAfter: MoneyProps;
}

export class WagerTransactionProcessed extends IntegrationEvent<WagerTransactionProcessedData> {
  readonly eventType = 'WagerTransactionProcessed';
  readonly version = 1;

  static from(tx: WagerTransaction, ctx: EventContext): WagerTransactionProcessed {
    if (!tx.balanceAfter) throw new Error('WagerTransactionProcessed exige transação com balanceAfter');
    return new WagerTransactionProcessed(
      IntegrationEvent.baseProps(
        tx.walletId, 
        {
          ...baseData(tx),
          ...(tx.referenceTransactionId ? { referenceTransactionId: tx.referenceTransactionId } : {}),
          balanceAfter: tx.balanceAfter.toJSON(),
        },
        ctx,
      ),
    );
  }
}

export interface WagerTransactionRejectedData extends WagerTransactionEventBase {
  failureCode: FailureCode;
}

export class WagerTransactionRejected extends IntegrationEvent<WagerTransactionRejectedData> {
  readonly eventType = 'WagerTransactionRejected';
  readonly version = 1;

  static from(tx: WagerTransaction, ctx: EventContext): WagerTransactionRejected {
    if (!tx.failureCode) throw new Error('WagerTransactionRejected exige transação com failureCode');
    return new WagerTransactionRejected(
      IntegrationEvent.baseProps(tx.walletId, { ...baseData(tx), failureCode: tx.failureCode }, ctx),
    );
  }
}

export interface WagerTransactionPendingReferenceData extends WagerTransactionEventBase {
  attempts: number;
  nextAttemptAt: string;
}

export class WagerTransactionPendingReference extends IntegrationEvent<WagerTransactionPendingReferenceData> {
  readonly eventType = 'WagerTransactionPendingReference';
  readonly version = 1;

  static from(tx: WagerTransaction, ctx: EventContext): WagerTransactionPendingReference {
    if (!tx.nextAttemptAt) throw new Error('WagerTransactionPendingReference exige nextAttemptAt');
    return new WagerTransactionPendingReference(
      IntegrationEvent.baseProps(
        tx.walletId,
        { ...baseData(tx), attempts: tx.attempts, nextAttemptAt: tx.nextAttemptAt.toISOString() },
        ctx,
      ),
    );
  }
}