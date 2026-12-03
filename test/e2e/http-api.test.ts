import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { MikroORM } from '@mikro-orm/postgresql';
import { AppModule } from '../../src/app.module';
import { createTestOrm } from '../support/database';
import { newPlayerId } from '../support/fixtures';

let orm: MikroORM;
let app: INestApplication;
let base: string;

beforeAll(async () => {
  orm = await createTestOrm();
  app = await NestFactory.create(AppModule.forRoot({ orm, backgroundWorkers: false }), { logger: false });
  await app.listen(0);
  base = await app.getUrl();
});

afterAll(async () => {
  await app.close();
});

const brl = (amount: string) => ({ amount, currency: 'BRL' });

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any, headers: res.headers };
}

async function newWallet(amount = '100.00') {
  const playerId = newPlayerId();
  const { body } = await call('POST', '/wallets', { playerId, initialBalance: brl(amount) });
  return body as { id: string; playerId: string };
}

function wager(wallet: { id: string; playerId: string }, extra: Record<string, unknown> = {}) {
  const externalTransactionId = (extra.externalTransactionId as string) ?? `ext-${Bun.randomUUIDv7()}`;
  return {
    key: `provider-a:${externalTransactionId}`,
    body: {
      providerId: 'provider-a',
      externalTransactionId,
      playerId: wallet.playerId,
      walletId: wallet.id,
      roundId: 'round-1',
      gameId: 'fortune-chimp',
      kind: 'BET',
      money: brl('25.00'),
      ...extra,
    },
  };
}

const submit = (w: ReturnType<typeof wager>) =>
  call('POST', '/wagering/transactions', w.body, { 'Idempotency-Key': w.key });

describe('API HTTP', () => {
  test('POST /wallets → 201; duplicada → 409', async () => {
    const playerId = newPlayerId();
    const created = await call('POST', '/wallets', { playerId, initialBalance: brl('1000.00') });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ playerId, balance: brl('1000.00'), version: 1 });

    const dup = await call('POST', '/wallets', { playerId, initialBalance: brl('1.00') });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('WALLET_ALREADY_EXISTS');
  });

  test('status distintos por situação: 200, 200 replay, 409, 422, 202, 400', async () => {
    const wallet = await newWallet('100.00');
    const bet = wager(wallet);

    const ok = await submit(bet);
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ status: 'PROCESSED', balance: brl('75.00'), idempotentReplay: false });

    const replay = await submit(bet);
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual({ ...ok.body, idempotentReplay: true });

    const conflict = await submit({ ...bet, body: { ...bet.body, money: brl('26.00') } });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('IDEMPOTENCY_CONFLICT');

    const rejected = await submit(wager(wallet, { money: brl('500.00') }));
    expect(rejected.status).toBe(422);
    expect(rejected.body.failureCode).toBe('INSUFFICIENT_BALANCE');

    const pending = await submit(wager(wallet, { kind: 'REFUND', referenceExternalTransactionId: 'ainda-nao-chegou' }));
    expect(pending.status).toBe(202);
    expect(pending.body.status).toBe('PENDING_REFERENCE');

    const invalid = await submit(wager(wallet, { money: brl('1.5') }));
    expect(invalid.status).toBe(400);
    expect(invalid.body.error.code).toBe('INVALID_MONEY');
  });

  test('Idempotency-Key ausente → 400; OPENING pela API → 400; JSON malformado → 400', async () => {
    const wallet = await newWallet();
    const noKey = await call('POST', '/wagering/transactions', wager(wallet).body);
    expect(noKey.status).toBe(400);

    const opening = await submit(wager(wallet, { kind: 'OPENING' }));
    expect(opening.status).toBe(400);

    const malformed = await call('POST', '/wallets', '{nao-e-json');
    expect(malformed.status).toBe(400);
    expect(malformed.body.error.correlationId).toBeString();
  });

  test('GETs: carteira, transação por id e por id externo; 404 quando não existe', async () => {
    const wallet = await newWallet('50.00');
    const bet = wager(wallet, { money: brl('10.00') });
    const { body: result } = await submit(bet);

    expect((await call('GET', `/wallets/${wallet.id}`)).body).toMatchObject({ balance: brl('40.00'), version: 2 });

    const byId = await call('GET', `/wagering/transactions/${result.transactionId}`);
    expect(byId.body).toMatchObject({ transactionId: result.transactionId, status: 'PROCESSED', kind: 'BET' });

    const byExt = await call('GET', `/providers/provider-a/wagering/transactions/${bet.body.externalTransactionId}`);
    expect(byExt.body.transactionId).toBe(result.transactionId);

    expect((await call('GET', `/wallets/${Bun.randomUUIDv7()}`)).status).toBe(404);
    expect((await call('GET', `/wagering/transactions/${Bun.randomUUIDv7()}`)).status).toBe(404);
    expect((await call('GET', '/wallets/nao-e-uuid')).status).toBe(400);
  });

  test('ledger paginado com cursor estável e opaco', async () => {
    const wallet = await newWallet('100.00');
    for (let i = 0; i < 4; i++) await submit(wager(wallet, { money: brl('1.00') }));

    const seen: number[] = [];
    let cursor: string | null = null;
    do {
      const query: string = cursor ? `?limit=2&cursor=${cursor}` : '?limit=2';
      const page = await call('GET', `/wallets/${wallet.id}/ledger${query}`);
      expect(page.status).toBe(200);
      seen.push(...page.body.items.map((i: { walletVersion: number }) => i.walletVersion));
      cursor = page.body.nextCursor;
    } while (cursor);

    expect(seen).toEqual([1, 2, 3, 4, 5]);
    expect((await call('GET', `/wallets/${wallet.id}/ledger?cursor=lixo`)).status).toBe(400);
    expect((await call('GET', `/wallets/${wallet.id}/ledger?limit=0`)).status).toBe(400);
  });

  test('reconciliação: consistente → true; divergência é sinalizada, não corrigida', async () => {
    const wallet = await newWallet('100.00');
    await submit(wager(wallet, { money: brl('30.00') }));

    const ok = await call('POST', `/wallets/${wallet.id}/reconciliation`);
    expect(ok.body).toMatchObject({
      storedBalance: brl('70.00'),
      calculatedBalance: brl('70.00'),
      difference: brl('0.00'),
      consistent: true,
      checkedEntries: 2,
    });

    await orm.em.fork().execute('UPDATE wallets SET balance = 75 WHERE id = ?', [wallet.id]);

    const bad = await call('POST', `/wallets/${wallet.id}/reconciliation`);
    expect(bad.body).toMatchObject({ consistent: false, difference: brl('5.00'), storedBalance: brl('75.00') });
    expect((await call('GET', `/wallets/${wallet.id}`)).body.balance).toEqual(brl('75.00'));
  });

  test('correlationId: o recebido é devolvido no header', async () => {
    const res = await call('GET', '/health/live', undefined, { 'X-Correlation-Id': 'meu-id-123' });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-correlation-id')).toBe('meu-id-123');
  });

  test('GET /metrics expõe as métricas no formato Prometheus, sem autenticação', async () => {
    const wallet = await newWallet('10.00');
    await submit(wager(wallet, { money: brl('1.00') }));
    const res = await fetch(`${base}/metrics`);
    const text = await res.text();
    expect(res.status).toBe(200);
    for (const metric of [
      'wager_transactions_total',
      'wager_processing_duration_seconds',
      'wallet_lock_wait_seconds',
      'outbox_lag_seconds',
      'outbox_pending_messages',
    ]) {
      expect(text).toContain(metric);
    }
  });
});
