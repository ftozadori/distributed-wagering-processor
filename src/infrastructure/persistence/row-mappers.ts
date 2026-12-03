import type { FailureCode } from '../../domain/failure-code';
import { Money } from '../../domain/money';
import {
  WagerTransaction,
  type WagerTransactionKind,
  type WagerTransactionStatus,
} from '../../domain/wager-transaction';
import { Wallet } from '../../domain/wallet';
import { WalletLedgerEntry, type LedgerDirection } from '../../domain/wallet-ledger-entry';

export interface WalletRow {
  id: string;
  player_id: string;
  currency: string;
  balance: string;
  version: number;
  created_at: DbTimestamp;
  updated_at: DbTimestamp;
}

export interface WagerTransactionRow {
  id: string;
  provider_id: string;
  external_transaction_id: string;
  idempotency_key: string;
  payload_hash: string;
  wallet_id: string;
  player_id: string;
  round_id: string;
  game_id: string;
  kind: string;
  amount: string;
  currency: string;
  reference_external_transaction_id: string | null;
  reference_transaction_id: string | null;
  status: string;
  failure_code: string | null;
  balance_after: string | null;
  attempts: number;
  next_attempt_at: DbTimestamp | null;
  created_at: DbTimestamp;
  processed_at: DbTimestamp | null;
}

export interface LedgerEntryRow {
  seq: string;
  id: string;
  wallet_id: string;
  transaction_id: string;
  direction: string;
  amount: string;
  currency: string;
  balance_before: string;
  balance_after: string;
  wallet_version: number;
  created_at: DbTimestamp;
}

const money = (amount: string, currency: string) => Money.from({ amount, currency });

export type DbTimestamp = Date | string;
export const toDate = (value: DbTimestamp): Date => (value instanceof Date ? value : new Date(value));
const toOptionalDate = (value: DbTimestamp | null): Date | undefined => (value === null ? undefined : toDate(value));

export function toWallet(row: WalletRow): Wallet {
  return Wallet.rehydrate({
    id: row.id,
    playerId: row.player_id,
    currency: row.currency,
    balance: money(row.balance, row.currency),
    version: row.version,
    createdAt: toDate(row.created_at),
    updatedAt: toDate(row.updated_at),
  });
}

export function toWagerTransaction(row: WagerTransactionRow): WagerTransaction {
  return WagerTransaction.rehydrate({
    id: row.id,
    providerId: row.provider_id,
    externalTransactionId: row.external_transaction_id,
    idempotencyKey: row.idempotency_key,
    payloadHash: row.payload_hash,
    walletId: row.wallet_id,
    playerId: row.player_id,
    roundId: row.round_id,
    gameId: row.game_id,
    kind: row.kind as WagerTransactionKind,
    money: money(row.amount, row.currency),
    referenceExternalTransactionId: row.reference_external_transaction_id ?? undefined,
    createdAt: toDate(row.created_at),
    status: row.status as WagerTransactionStatus,
    referenceTransactionId: row.reference_transaction_id ?? undefined,
    failureCode: (row.failure_code ?? undefined) as FailureCode | undefined,
    processedAt: toOptionalDate(row.processed_at),
    balanceAfter: row.balance_after === null ? undefined : money(row.balance_after, row.currency),
    attempts: row.attempts,
    nextAttemptAt: toOptionalDate(row.next_attempt_at),
  });
}

export function toLedgerEntry(row: LedgerEntryRow): WalletLedgerEntry {
  return WalletLedgerEntry.rehydrate({
    id: row.id,
    walletId: row.wallet_id,
    transactionId: row.transaction_id,
    direction: row.direction as LedgerDirection,
    money: money(row.amount, row.currency),
    balanceBefore: money(row.balance_before, row.currency),
    balanceAfter: money(row.balance_after, row.currency),
    walletVersion: row.wallet_version,
    createdAt: toDate(row.created_at),
  });
}
