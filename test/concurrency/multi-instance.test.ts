import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Subprocess } from 'bun';
import type { MikroORM } from '@mikro-orm/postgresql';
import { createTestOrm, TEST_DATABASE_URL } from '../support/database';
import { buildApp, count, ledgerSnapshot, newPlayerId, wagerCommand } from '../support/fixtures';
import { createTestQueues, sendWagerMessage } from '../support/sqs';

const INSTANCE_SCRIPT = `${import.meta.dir}/../support/instance-process.ts`;
const brl = (amount: string) => ({ amount, currency: 'BRL' });

let orm: MikroORM;
let app: ReturnType<typeof buildApp>;
const children: Subprocess[] = [];

beforeAll(async () => {
  orm = await createTestOrm();
  app = buildApp(orm);
});

afterAll(async () => {
  for (const child of children) child.kill(9);
  await orm.close(true);
});

function spawnInstance(...args: string[]): Subprocess<'ignore', 'pipe', 'inherit'> {
  const child = Bun.spawn(['bun', 'run', INSTANCE_SCRIPT, ...args], {
    env: { ...process.env, TEST_DATABASE_URL },
    stdout: 'pipe',
    stderr: 'inherit',
  });
  children.push(child);
  return child;
}

async function waitFor(condition: () => Promise<boolean>, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await Bun.sleep(200);
  }
  throw new Error('condição não atingida no tempo');
}

const openWallet = (amount: string) =>
  app.createWallet.execute({ playerId: newPlayerId(), initialBalance: brl(amount) }, { correlationId: 't' });

describe('Múltiplas instâncias (processos separados, pools de conexão separados)', () => {
  test('3 processos disputando a mesma carteira, com apostas repetidas entre eles', async () => {
    const wallet = await openWallet('100.00');

    const instances = ['a', 'b', 'c'].map((prefix) => spawnInstance('bets', wallet.id, wallet.playerId, prefix, '50', '20'));
    const summaries = await Promise.all(
      instances.map(async (child) => {
        expect(await child.exited).toBe(0);
        return JSON.parse((await new Response(child.stdout).text()).trim()) as {
          processed: number;
          rejected: number;
          replays: number;
        };
      }),
    );

    const total = summaries.reduce(
      (acc, s) => ({ processed: acc.processed + s.processed, rejected: acc.rejected + s.rejected, replays: acc.replays + s.replays }),
      { processed: 0, rejected: 0, replays: 0 },
    );

    expect(total.processed).toBe(100);
    expect(total.rejected).toBe(70);
    expect(total.replays).toBe(40);

    const snap = await ledgerSnapshot(orm, wallet.id);
    expect(snap).toMatchObject({ stored: '0.00', fromLedger: '0.00', version: 101, entries: 101 });
    expect(
      await count(orm, `SELECT count(*) n FROM wager_transactions WHERE wallet_id = ? AND external_transaction_id LIKE 'shared-%'`, [wallet.id]),
    ).toBe(20);
  }, 60_000);

  test('consumer morto com SIGKILL no meio do trabalho → outras 2 instâncias assumem; consistência final comprovada', async () => {
    const queues = await createTestQueues();
    const wallet = await openWallet('100.00');

    const commands = Array.from({ length: 40 }, () => wagerCommand(wallet, { money: brl('1.00') }));
    const messageIds: string[] = [];
    for (const cmd of commands) messageIds.push(await sendWagerMessage(queues.queueUrl, cmd));
    for (let i = 0; i < 10; i++) await sendWagerMessage(queues.queueUrl, commands[i]!, messageIds[i]);

    const applied = () =>
      count(orm, `SELECT count(*) n FROM wager_transactions WHERE wallet_id = ? AND kind = 'BET'`, [wallet.id]);

    const first = spawnInstance('consumer', queues.queueUrl, queues.dlqUrl);
    await waitFor(async () => (await applied()) >= 5, 20_000);
    first.kill(9);
    await first.exited;
    const appliedWhenKilled = await applied();
    expect(appliedWhenKilled).toBeLessThan(40);

    const survivors = [
      spawnInstance('consumer', queues.queueUrl, queues.dlqUrl),
      spawnInstance('consumer', queues.queueUrl, queues.dlqUrl),
    ];
    await waitFor(async () => (await applied()) === 40, 40_000);
    await Bun.sleep(3_000);
    for (const child of survivors) child.kill('SIGTERM');
    await Promise.all(survivors.map((child) => child.exited));

    expect(await applied()).toBe(40);
    const snap = await ledgerSnapshot(orm, wallet.id);
    expect(snap).toMatchObject({ stored: '60.00', fromLedger: '60.00', entries: 41 });
    expect(
      await count(orm, `SELECT count(*) n FROM inbox_messages WHERE message_id IN (?)`, [messageIds]),
    ).toBe(40);
  }, 90_000);
});
