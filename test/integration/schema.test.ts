import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { MikroORM } from '@mikro-orm/postgresql';
import { createTestOrm } from '../support/database';

let orm: MikroORM;

beforeAll(async () => {
  orm = await createTestOrm();
});

afterAll(async () => {
  await orm.close(true);
});

const sql = (query: string, params: unknown[] = []) => orm.em.fork().execute(query, params);
const tables = async () =>
  ((await sql(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name <> 'mikro_orm_migrations' ORDER BY 1`,
  )) as { table_name: string }[]).map((r) => r.table_name);

const uuid = () => Bun.randomUUIDv7();

async function insertWallet(balance = '100.00', currency = 'BRL') {
  const id = uuid();
  const playerId = uuid();
  await sql(`INSERT INTO wallets VALUES (?, ?, ?, ?, 1, now(), now())`, [id, playerId, currency, balance]);
  return { id, playerId };
}

async function insertTx(wallet: { id: string; playerId: string }, overrides: Record<string, unknown> = {}) {
  const row = {
    id: uuid(),
    provider_id: 'p',
    external_transaction_id: uuid(),
    idempotency_key: uuid(),
    payload_hash: 'a'.repeat(64),
    wallet_id: wallet.id,
    player_id: wallet.playerId,
    round_id: 'r',
    game_id: 'g',
    kind: 'BET',
    amount: '10.00',
    currency: 'BRL',
    status: 'PROCESSED',
    processed_at: new Date(),
    ...overrides,
  };
  const cols = Object.keys(row);
  await sql(`INSERT INTO wager_transactions (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`, Object.values(row));
  return row;
}

describe('Migrations', () => {
  test('são reversíveis: down remove tudo, up recria tudo', async () => {
    const expected = ['inbox_messages', 'outbox_messages', 'wager_transactions', 'wallet_ledger_entries', 'wallets'];
    expect(await tables()).toEqual(expected);

    await orm.getMigrator().down();
    expect(await tables()).toEqual([]);

    await orm.getMigrator().up();
    expect(await tables()).toEqual(expected);
  });
});

describe('Constraints no banco (garantias que não dependem do código)', () => {
  test('saldo nunca negativo', async () => {
    const w = await insertWallet();
    await expect(sql(`UPDATE wallets SET balance = -0.01 WHERE id = ?`, [w.id])).rejects.toThrow(/wallets_balance_check/);
  });

  test('no máximo uma carteira por jogador + moeda', async () => {
    const w = await insertWallet();
    await expect(
      sql(`INSERT INTO wallets VALUES (?, ?, 'BRL', 0, 1, now(), now())`, [uuid(), w.playerId]),
    ).rejects.toThrow(/wallets_player_currency_uq/);
  });

  test('idempotência: (provider, externalTransactionId) e idempotency_key únicos', async () => {
    const w = await insertWallet();
    const tx = await insertTx(w);
    await expect(insertTx(w, { external_transaction_id: tx.external_transaction_id })).rejects.toThrow(/wager_tx_provider_external_uq/);
    await expect(insertTx(w, { idempotency_key: tx.idempotency_key })).rejects.toThrow(/wager_tx_idempotency_key_uq/);
  });

  test('moeda da transação tem que ser a da carteira (FK composta)', async () => {
    const w = await insertWallet();
    await expect(insertTx(w, { currency: 'USD' })).rejects.toThrow(/wager_tx_wallet_currency_fk/);
  });

  test('REFUND/ROLLBACK exigem referência', async () => {
    const w = await insertWallet();
    await expect(insertTx(w, { kind: 'REFUND' })).rejects.toThrow(/wager_tx_reference_required_ck/);
  });

  test('uma referência não pode ser revertida duas vezes pelo mesmo tipo', async () => {
    const w = await insertWallet();
    const bet = await insertTx(w);
    const refund = { kind: 'REFUND', reference_external_transaction_id: bet.external_transaction_id, reference_transaction_id: bet.id };
    await insertTx(w, refund);
    await expect(insertTx(w, refund)).rejects.toThrow(/wager_tx_single_reversal_uq/);
  });

  test('transação em estado terminal não pode ser alterada nem apagada', async () => {
    const w = await insertWallet();
    const tx = await insertTx(w);
    await expect(sql(`UPDATE wager_transactions SET status = 'REJECTED', failure_code = 'X' WHERE id = ?`, [tx.id])).rejects.toThrow(/terminal/);
    await expect(sql(`DELETE FROM wager_transactions WHERE id = ?`, [tx.id])).rejects.toThrow(/terminal/);
  });

  describe('ledger', () => {
    async function entry(w: { id: string }, txId: string, overrides: Record<string, unknown> = {}) {
      const row = {
        id: uuid(),
        wallet_id: w.id,
        transaction_id: txId,
        direction: 'DEBIT',
        amount: '10.00',
        currency: 'BRL',
        balance_before: '100.00',
        balance_after: '90.00',
        wallet_version: 2,
        ...overrides,
      };
      const cols = Object.keys(row);
      await sql(`INSERT INTO wallet_ledger_entries (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`, Object.values(row));
      return row;
    }

    test('aritmética do lançamento tem que fechar', async () => {
      const w = await insertWallet();
      const tx = await insertTx(w);
      await expect(entry(w, tx.id, { balance_after: '95.00' })).rejects.toThrow(/ledger_arithmetic_ck/);
    });

    test('no máximo um lançamento por transação', async () => {
      const w = await insertWallet();
      const tx = await insertTx(w);
      await entry(w, tx.id);
      await expect(entry(w, tx.id, { wallet_version: 3 })).rejects.toThrow(/ledger_one_entry_per_tx_uq/);
    });

    test('duas mudanças de saldo não podem ter a mesma versão (barreira contra lost update)', async () => {
      const w = await insertWallet();
      await entry(w, (await insertTx(w)).id);
      await expect(entry(w, (await insertTx(w)).id)).rejects.toThrow(/ledger_wallet_version_uq/);
    });

    test('é append-only: UPDATE, DELETE e TRUNCATE bloqueados', async () => {
      const w = await insertWallet();
      const e = await entry(w, (await insertTx(w)).id);
      await expect(sql(`UPDATE wallet_ledger_entries SET amount = 1 WHERE id = ?`, [e.id])).rejects.toThrow(/append-only/);
      await expect(sql(`DELETE FROM wallet_ledger_entries WHERE id = ?`, [e.id])).rejects.toThrow(/append-only/);
      await expect(sql(`TRUNCATE wallet_ledger_entries CASCADE`)).rejects.toThrow(/append-only/);
    });
  });

  test('inbox: mesma mensagem não entra duas vezes para o mesmo consumidor', async () => {
    const id = uuid();
    await sql(`INSERT INTO inbox_messages (consumer_name, message_id, payload_hash) VALUES ('c', ?, ?)`, [id, 'h'.repeat(64)]);
    await expect(
      sql(`INSERT INTO inbox_messages (consumer_name, message_id, payload_hash) VALUES ('c', ?, ?)`, [id, 'h'.repeat(64)]),
    ).rejects.toThrow(/inbox_messages_pkey/);
  });
});
