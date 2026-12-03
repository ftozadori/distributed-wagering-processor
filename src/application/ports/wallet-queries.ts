import type { FailureCode } from '../../domain/failure-code';
import type { MoneyProps } from '../../domain/money';

/** Porta de LEITURA (consultas da API). Separada da escrita: não trava nada. */
export interface WalletQueries {
  findWallet(walletId: string): Promise<WalletView | undefined>;
  listLedger(walletId: string, afterSeq: string | undefined, limit: number): Promise<LedgerPage>;
  findTransaction(transactionId: string): Promise<TransactionView | undefined>;
  findTransactionByExternalId(providerId: string, externalTransactionId: string): Promise<TransactionView | undefined>;
  /** Saldo gravado + totais do ledger lidos no MESMO instante (uma única consulta). */
  reconciliationSnapshot(walletId: string): Promise<ReconciliationSnapshot | undefined>;
}

export interface WalletView {
  id: string;
  playerId: string;
  balance: MoneyProps;
  version: number;
}

export interface LedgerEntryView {
  id: string;
  transactionId: string;
  direction: string;
  money: MoneyProps;
  balanceBefore: MoneyProps;
  balanceAfter: MoneyProps;
  walletVersion: number;
  createdAt: string;
}

export interface LedgerPage {
  items: LedgerEntryView[];
  /** seq do último item, se houver mais páginas */
  lastSeq?: string;
  hasMore: boolean;
}

export interface TransactionView {
  transactionId: string;
  providerId: string;
  externalTransactionId: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: string;
  money: MoneyProps;
  status: string;
  failureCode?: FailureCode;
  referenceExternalTransactionId?: string;
  referenceTransactionId?: string;
  balanceAfter?: MoneyProps;
  createdAt: string;
  processedAt?: string;
}

export interface ReconciliationSnapshot {
  currency: string;
  storedBalance: string;
  totalCredits: string;
  totalDebits: string;
  entries: number;
}
