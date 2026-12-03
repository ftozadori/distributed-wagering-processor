import type { MikroORM } from '@mikro-orm/postgresql';
import { CreateWallet } from '../../src/application/create-wallet';
import { ProcessWagerTransaction } from '../../src/application/process-wager-transaction';
import type { Clock } from '../../src/application/ports/clock';
import type { SubmitWagerCommand } from '../../src/application/wager-command';
import { Money } from '../../src/domain/money';
import { PostgresWalletStore } from '../../src/infrastructure/persistence/postgres-wallet-store';

export class FakeClock implements Clock {
  constructor(private current = new Date('2026-12-03T12:00:00Z')) {}
  now(): Date {
    return new Date(this.current);
  }
  advance(ms: number): void {
    this.current = new Date(this.current.getTime() + ms);
  }
}

export function buildApp(orm: MikroORM, clock?: Clock) {
  const store = new PostgresWalletStore(orm);
  return {
    store,
    createWallet: new CreateWallet(store, clock),
    processWager: new ProcessWagerTransaction(store, clock),
  };
}

let counter = 0;
export const uid = (prefix: string) => `${prefix}-${Date.now()}-${++counter}`;

export function wagerCommand(
  wallet: { id: string; playerId: string },
  overrides: Partial<SubmitWagerCommand> = {},
): SubmitWagerCommand {
  const externalTransactionId = overrides.externalTransactionId ?? uid('ext');
  return {
    idempotencyKey: `provider-a:${externalTransactionId}`,
    providerId: 'provider-a',
    externalTransactionId,
    playerId: wallet.playerId,
    walletId: wallet.id,
    roundId: 'round-1',
    gameId: 'fortune-chimp',
    kind: 'BET',
    money: { amount: '10.00', currency: 'BRL' },
    ...overrides,
  };
}

export async function ledgerSnapshot(orm: MikroORM, walletId: string) {
  const em = orm.em.fork();
  const [wallet] = await em.execute<{ balance: string; currency: string; version: number }[]>(
    'SELECT balance, currency, version FROM wallets WHERE id = ?',
    [walletId],
  );
  const entries = await em.execute<{ direction: string; amount: string }[]>(
    'SELECT direction, amount FROM wallet_ledger_entries WHERE wallet_id = ? ORDER BY seq',
    [walletId],
  );
  const currency = wallet!.currency;
  const fromLedger = entries.reduce((sum, e) => {
    const m = Money.from({ amount: e.amount, currency });
    return e.direction === 'CREDIT' ? sum.add(m) : sum.subtract(m);
  }, Money.zero(currency));
  return {
    stored: wallet!.balance,
    fromLedger: fromLedger.toJSON().amount,
    version: wallet!.version,
    entries: entries.length,
  };
}

export async function count(orm: MikroORM, sql: string, params: unknown[] = []): Promise<number> {
  const [row] = await orm.em.fork().execute<{ n: string }[]>(sql, params);
  return Number(row!.n);
}

export const newPlayerId = () => Bun.randomUUIDv7();
