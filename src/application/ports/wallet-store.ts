import type { InboxMessage } from '../../domain/inbox-message';
import type { OutboxMessage } from '../../domain/outbox-message';
import type { WagerTransaction, WagerTransactionKind } from '../../domain/wager-transaction';
import type { Wallet } from '../../domain/wallet';
import type { WalletLedgerEntry } from '../../domain/wallet-ledger-entry';

export interface WalletStoreScope {
  insertInboxIfAbsent(message: InboxMessage): Promise<boolean>;
  markInboxProcessed(message: InboxMessage): Promise<void>;

  lockWallet(walletId: string): Promise<Wallet | undefined>;
  insertWallet(wallet: Wallet): Promise<void>;
  updateWalletBalance(wallet: Wallet, expectedVersion: number): Promise<void>;

  findTransactionByIdempotencyKey(idempotencyKey: string): Promise<WagerTransaction | undefined>;
  findTransactionByExternalId(providerId: string, externalTransactionId: string): Promise<WagerTransaction | undefined>;
  findTransactionById(transactionId: string): Promise<WagerTransaction | undefined>;
  lockTransaction(transactionId: string): Promise<WagerTransaction | undefined>;
  insertTransaction(tx: WagerTransaction): Promise<void>;
  updateTransaction(tx: WagerTransaction): Promise<void>;
  hasProcessedReversal(referenceTransactionId: string, kind: WagerTransactionKind): Promise<boolean>;

  insertLedgerEntry(entry: WalletLedgerEntry): Promise<void>;
  enqueueOutbox(messages: OutboxMessage[]): Promise<void>;
}

export interface WalletStore {
  transaction<T>(work: (scope: WalletStoreScope) => Promise<T>): Promise<T>;
}
