import type { MikroORM } from '@mikro-orm/postgresql';
import type {
  LedgerPage,
  ReconciliationSnapshot,
  TransactionView,
  WalletQueries,
  WalletView,
} from '../../application/ports/wallet-queries';
import type { FailureCode } from '../../domain/failure-code';
import { toDate, type LedgerEntryRow, type WagerTransactionRow, type WalletRow } from './row-mappers';

const moneyOf = (amount: string, currency: string) => ({ amount, currency });

function toTransactionView(row: WagerTransactionRow): TransactionView {
  return {
    transactionId: row.id,
    providerId: row.provider_id,
    externalTransactionId: row.external_transaction_id,
    walletId: row.wallet_id,
    playerId: row.player_id,
    roundId: row.round_id,
    gameId: row.game_id,
    kind: row.kind,
    money: moneyOf(row.amount, row.currency),
    status: row.status,
    ...(row.failure_code ? { failureCode: row.failure_code as FailureCode } : {}),
    ...(row.reference_external_transaction_id
      ? { referenceExternalTransactionId: row.reference_external_transaction_id }
      : {}),
    ...(row.reference_transaction_id ? { referenceTransactionId: row.reference_transaction_id } : {}),
    ...(row.balance_after !== null ? { balanceAfter: moneyOf(row.balance_after, row.currency) } : {}),
    createdAt: toDate(row.created_at).toISOString(),
    ...(row.processed_at ? { processedAt: toDate(row.processed_at).toISOString() } : {}),
  };
}

export class PostgresWalletQueries implements WalletQueries {
  constructor(private readonly orm: MikroORM) {}

  private rows<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    return this.orm.em.fork().execute(sql, params) as Promise<T[]>;
  }

  async findWallet(walletId: string): Promise<WalletView | undefined> {
    const [row] = await this.rows<WalletRow>('SELECT * FROM wallets WHERE id = ?', [walletId]);
    return row
      ? { id: row.id, playerId: row.player_id, balance: moneyOf(row.balance, row.currency), version: row.version }
      : undefined;
  }

  async listLedger(walletId: string, afterSeq: string | undefined, limit: number): Promise<LedgerPage> {
    const rows = await this.rows<LedgerEntryRow>(
      `SELECT * FROM wallet_ledger_entries
       WHERE wallet_id = ? AND seq > ?
       ORDER BY seq
       LIMIT ?`,
      [walletId, afterSeq ?? '0', limit + 1],
    );
    const page = rows.slice(0, limit);
    return {
      items: page.map((r) => ({
        id: r.id,
        transactionId: r.transaction_id,
        direction: r.direction,
        money: moneyOf(r.amount, r.currency),
        balanceBefore: moneyOf(r.balance_before, r.currency),
        balanceAfter: moneyOf(r.balance_after, r.currency),
        walletVersion: r.wallet_version,
        createdAt: toDate(r.created_at).toISOString(),
      })),
      hasMore: rows.length > limit,
      ...(page.length > 0 ? { lastSeq: String(page[page.length - 1]!.seq) } : {}),
    };
  }

  async findTransaction(transactionId: string): Promise<TransactionView | undefined> {
    const [row] = await this.rows<WagerTransactionRow>('SELECT * FROM wager_transactions WHERE id = ?', [transactionId]);
    return row ? toTransactionView(row) : undefined;
  }

  async findTransactionByExternalId(providerId: string, externalTransactionId: string): Promise<TransactionView | undefined> {
    const [row] = await this.rows<WagerTransactionRow>(
      'SELECT * FROM wager_transactions WHERE provider_id = ? AND external_transaction_id = ?',
      [providerId, externalTransactionId],
    );
    return row ? toTransactionView(row) : undefined;
  }

  async reconciliationSnapshot(walletId: string): Promise<ReconciliationSnapshot | undefined> {
    const [row] = await this.rows<{
      currency: string;
      balance: string;
      credits: string;
      debits: string;
      entries: string;
    }>(
      `SELECT w.currency,
              w.balance,
              COALESCE(SUM(l.amount) FILTER (WHERE l.direction = 'CREDIT'), 0)::numeric(20,2)::text AS credits,
              COALESCE(SUM(l.amount) FILTER (WHERE l.direction = 'DEBIT'),  0)::numeric(20,2)::text AS debits,
              COUNT(l.id)::text AS entries
       FROM wallets w
       LEFT JOIN wallet_ledger_entries l ON l.wallet_id = w.id
       WHERE w.id = ?
       GROUP BY w.id`,
      [walletId],
    );
    return row
      ? {
          currency: row.currency,
          storedBalance: row.balance,
          totalCredits: row.credits,
          totalDebits: row.debits,
          entries: Number.parseInt(row.entries, 10),
        }
      : undefined;
  }

  async findDuePendingReferences(now: Date, limit: number): Promise<string[]> {
    const rows = await this.rows<{ id: string }>(
      `SELECT id FROM wager_transactions
       WHERE status = 'PENDING_REFERENCE' AND next_attempt_at <= ?
       ORDER BY next_attempt_at
       LIMIT ?`,
      [now, limit],
    );
    return rows.map((row) => row.id);
  }
}
