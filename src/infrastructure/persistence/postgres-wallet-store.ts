import type { EntityManager, MikroORM } from '@mikro-orm/postgresql';
import { DuplicateTransactionError, WalletAlreadyExistsError } from '../../application/errors';
import type { WalletStore, WalletStoreScope } from '../../application/ports/wallet-store';
import { InvariantViolationError } from '../../domain/domain-error';
import type { InboxMessage } from '../../domain/inbox-message';
import type { OutboxMessage } from '../../domain/outbox-message';
import type { WagerTransaction, WagerTransactionKind } from '../../domain/wager-transaction';
import type { Wallet } from '../../domain/wallet';
import type { WalletLedgerEntry } from '../../domain/wallet-ledger-entry';
import { toWagerTransaction, toWallet, type WagerTransactionRow, type WalletRow } from './row-mappers';

const IDEMPOTENCY_CONSTRAINTS = new Set([
  'wager_tx_provider_external_uq',
  'wager_tx_idempotency_key_uq',
  'wager_tx_single_reversal_uq',
]);

interface PgError {
  code?: string;
  constraint?: string;
}

function isUniqueViolation(error: unknown, constraints: ReadonlySet<string>): boolean {
  const e = error as PgError;
  return e?.code === '23505' && e.constraint !== undefined && constraints.has(e.constraint);
}

export class PostgresWalletStore implements WalletStore {
  constructor(private readonly orm: MikroORM) {}

  transaction<T>(work: (scope: WalletStoreScope) => Promise<T>): Promise<T> {
    return this.orm.em.fork().transactional((em) => work(new PostgresWalletStoreScope(em)));
  }
}

class PostgresWalletStoreScope implements WalletStoreScope {
  constructor(private readonly em: EntityManager) {}

  private rows<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    return this.em.execute(sql, params) as Promise<T[]>;
  }

  async insertInboxIfAbsent(message: InboxMessage): Promise<boolean> {
    const inserted = await this.rows(
      `INSERT INTO inbox_messages (consumer_name, message_id, payload_hash, received_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (consumer_name, message_id) DO NOTHING
       RETURNING message_id`,
      [message.consumerName, message.messageId, message.payloadHash, message.receivedAt],
    );
    return inserted.length === 1;
  }

  async markInboxProcessed(message: InboxMessage): Promise<void> {
    await this.rows(`UPDATE inbox_messages SET processed_at = ? WHERE consumer_name = ? AND message_id = ?`, [
      message.processedAt,
      message.consumerName,
      message.messageId,
    ]);
  }

  async lockWallet(walletId: string): Promise<Wallet | undefined> {
    const [row] = await this.rows<WalletRow>(`SELECT * FROM wallets WHERE id = ? FOR UPDATE`, [walletId]);
    return row ? toWallet(row) : undefined;
  }

  async insertWallet(wallet: Wallet): Promise<void> {
    try {
      await this.rows(
        `INSERT INTO wallets (id, player_id, currency, balance, version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          wallet.id,
          wallet.playerId,
          wallet.currency,
          wallet.balance.toJSON().amount,
          wallet.version,
          wallet.createdAt,
          wallet.updatedAt,
        ],
      );
    } catch (error) {
      if (isUniqueViolation(error, new Set(['wallets_player_currency_uq']))) {
        throw new WalletAlreadyExistsError(wallet.playerId, wallet.currency);
      }
      throw error;
    }
  }

  async updateWalletBalance(wallet: Wallet, expectedVersion: number): Promise<void> {
    const updated = await this.rows(
      `UPDATE wallets SET balance = ?, version = ?, updated_at = ?
       WHERE id = ? AND version = ?
       RETURNING id`,
      [wallet.balance.toJSON().amount, wallet.version, wallet.updatedAt, wallet.id, expectedVersion],
    );
    if (updated.length !== 1) {
      throw new InvariantViolationError(`carteira ${wallet.id} mudou durante a operação (versão ${expectedVersion})`);
    }
  }

  async findTransactionByIdempotencyKey(idempotencyKey: string): Promise<WagerTransaction | undefined> {
    const [row] = await this.rows<WagerTransactionRow>(`SELECT * FROM wager_transactions WHERE idempotency_key = ?`, [
      idempotencyKey,
    ]);
    return row ? toWagerTransaction(row) : undefined;
  }

  async findTransactionByExternalId(
    providerId: string,
    externalTransactionId: string,
  ): Promise<WagerTransaction | undefined> {
    const [row] = await this.rows<WagerTransactionRow>(
      `SELECT * FROM wager_transactions WHERE provider_id = ? AND external_transaction_id = ?`,
      [providerId, externalTransactionId],
    );
    return row ? toWagerTransaction(row) : undefined;
  }

  async findTransactionById(transactionId: string): Promise<WagerTransaction | undefined> {
    const [row] = await this.rows<WagerTransactionRow>(`SELECT * FROM wager_transactions WHERE id = ?`, [transactionId]);
    return row ? toWagerTransaction(row) : undefined;
  }

  async lockTransaction(transactionId: string): Promise<WagerTransaction | undefined> {
    const [row] = await this.rows<WagerTransactionRow>(`SELECT * FROM wager_transactions WHERE id = ? FOR UPDATE`, [
      transactionId,
    ]);
    return row ? toWagerTransaction(row) : undefined;
  }

  async insertTransaction(tx: WagerTransaction): Promise<void> {
    try {
      await this.rows(
        `INSERT INTO wager_transactions (
           id, provider_id, external_transaction_id, idempotency_key, payload_hash,
           wallet_id, player_id, round_id, game_id, kind, amount, currency,
           reference_external_transaction_id, reference_transaction_id, status, failure_code,
           balance_after, attempts, next_attempt_at, created_at, processed_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          tx.id,
          tx.providerId,
          tx.externalTransactionId,
          tx.idempotencyKey,
          tx.payloadHash,
          tx.walletId,
          tx.playerId,
          tx.roundId,
          tx.gameId,
          tx.kind,
          tx.money.toJSON().amount,
          tx.money.currency,
          tx.referenceExternalTransactionId ?? null,
          tx.referenceTransactionId ?? null,
          tx.status,
          tx.failureCode ?? null,
          tx.balanceAfter?.toJSON().amount ?? null,
          tx.attempts,
          tx.nextAttemptAt ?? null,
          tx.createdAt,
          tx.processedAt ?? null,
        ],
      );
    } catch (error) {
      if (isUniqueViolation(error, IDEMPOTENCY_CONSTRAINTS)) throw new DuplicateTransactionError();
      throw error;
    }
  }

  async updateTransaction(tx: WagerTransaction): Promise<void> {
    try {
      await this.rows(
        `UPDATE wager_transactions
         SET status = ?, reference_transaction_id = ?, failure_code = ?, balance_after = ?,
             attempts = ?, next_attempt_at = ?, processed_at = ?
         WHERE id = ?`,
        [
          tx.status,
          tx.referenceTransactionId ?? null,
          tx.failureCode ?? null,
          tx.balanceAfter?.toJSON().amount ?? null,
          tx.attempts,
          tx.nextAttemptAt ?? null,
          tx.processedAt ?? null,
          tx.id,
        ],
      );
    } catch (error) {
      if (isUniqueViolation(error, IDEMPOTENCY_CONSTRAINTS)) throw new DuplicateTransactionError();
      throw error;
    }
  }

  async hasProcessedReversal(referenceTransactionId: string, kind: WagerTransactionKind): Promise<boolean> {
    const found = await this.rows(
      `SELECT 1 FROM wager_transactions
       WHERE reference_transaction_id = ? AND kind = ? AND status = 'PROCESSED'
       LIMIT 1`,
      [referenceTransactionId, kind],
    );
    return found.length > 0;
  }

  async insertLedgerEntry(entry: WalletLedgerEntry): Promise<void> {
    await this.rows(
      `INSERT INTO wallet_ledger_entries (
         id, wallet_id, transaction_id, direction, amount, currency,
         balance_before, balance_after, wallet_version, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        entry.id,
        entry.walletId,
        entry.transactionId,
        entry.direction,
        entry.money.toJSON().amount,
        entry.money.currency,
        entry.balanceBefore.toJSON().amount,
        entry.balanceAfter.toJSON().amount,
        entry.walletVersion,
        entry.createdAt,
      ],
    );
  }

  async enqueueOutbox(messages: OutboxMessage[]): Promise<void> {
    for (const message of messages) {
      await this.rows(
        `INSERT INTO outbox_messages (id, aggregate_id, event_type, payload, occurred_at, attempts, next_attempt_at)
         VALUES (?, ?, ?, ?::jsonb, ?, ?, ?)`,
        [
          message.id,
          message.aggregateId,
          message.eventType,
          JSON.stringify(message.payload),
          message.occurredAt,
          message.attempts,
          message.nextAttemptAt ?? message.occurredAt,
        ],
      );
    }
  }
}
