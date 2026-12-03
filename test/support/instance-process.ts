import 'reflect-metadata';
import { MikroORM } from '@mikro-orm/postgresql';
import { ProcessWagerTransaction } from '../../src/application/process-wager-transaction';
import { WagerQueueConsumer } from '../../src/infrastructure/messaging/wager-queue-consumer';
import baseConfig from '../../src/infrastructure/persistence/mikro-orm.config';
import { PostgresWalletStore } from '../../src/infrastructure/persistence/postgres-wallet-store';
import { TEST_DATABASE_URL } from './database';
import { wagerCommand } from './fixtures';
import { consumerOptions, sqs } from './sqs';

const [mode, ...args] = process.argv.slice(2);

const orm = await MikroORM.init({ ...baseConfig, clientUrl: TEST_DATABASE_URL, pool: { min: 0, max: 10 } });
const processWager = new ProcessWagerTransaction(new PostgresWalletStore(orm));

if (mode === 'bets') {
  const [walletId, playerId, prefix, uniqueCount, sharedCount] = args;
  const wallet = { id: walletId!, playerId: playerId! };
  const money = { amount: '1.00', currency: 'BRL' };
  const commands = [
    ...Array.from({ length: Number(uniqueCount) }, (_, i) =>
      wagerCommand(wallet, { externalTransactionId: `${prefix}-${i}`, money }),
    ),
    ...Array.from({ length: Number(sharedCount) }, (_, i) =>
      wagerCommand(wallet, { externalTransactionId: `shared-${i}`, money }),
    ),
  ];
  const results = await Promise.all(commands.map((cmd) => processWager.execute(cmd, { correlationId: `pid-${process.pid}` })));
  const summary = {
    pid: process.pid,
    processed: results.filter((r) => r.status === 'PROCESSED' && !r.idempotentReplay).length,
    rejected: results.filter((r) => r.status === 'REJECTED' && !r.idempotentReplay).length,
    replays: results.filter((r) => r.idempotentReplay).length,
  };
  console.log(JSON.stringify(summary));
  await orm.close(true);
  process.exit(0);
}

if (mode === 'consumer') {
  const [queueUrl, dlqUrl] = args;
  const consumer = new WagerQueueConsumer(sqs, processWager, consumerOptions({ queueUrl: queueUrl!, dlqUrl: dlqUrl! }));
  consumer.start();
  console.log(JSON.stringify({ pid: process.pid, started: true }));
  process.on('SIGTERM', async () => {
    await consumer.stop();
    await orm.close(true);
    process.exit(0);
  });
}
