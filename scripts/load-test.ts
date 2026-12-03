import 'reflect-metadata';
import { CreateQueueCommand } from '@aws-sdk/client-sqs';
import { MikroORM } from '@mikro-orm/postgresql';
import { Logger } from '@nestjs/common';
import os from 'node:os';
import { CreateWallet } from '../src/application/create-wallet';
import { ProcessWagerTransaction } from '../src/application/process-wager-transaction';
import { systemClock } from '../src/application/ports/clock';
import type { SubmitWagerCommand } from '../src/application/wager-command';
import { createSqsClient } from '../src/infrastructure/messaging/sqs-client';
import { OutboxPublisher } from '../src/infrastructure/messaging/outbox-publisher';
import { SqsEventBus } from '../src/infrastructure/messaging/sqs-event-bus';
import baseConfig from '../src/infrastructure/persistence/mikro-orm.config';
import { PostgresWalletStore } from '../src/infrastructure/persistence/postgres-wallet-store';
import { PrometheusMetrics } from '../src/infrastructure/observability/prometheus-metrics';

Logger.overrideLogger(false);

const DURATION_S = Number(process.env.LOAD_DURATION_S ?? 20);
const CONCURRENCY = Number(process.env.LOAD_CONCURRENCY ?? 32);
const WALLETS = Number(process.env.LOAD_WALLETS ?? 200);
const HOT_SHARE = Number(process.env.LOAD_HOT_SHARE ?? 0.2);
const DUPLICATE_SHARE = Number(process.env.LOAD_DUPLICATE_SHARE ?? 0.05);
const DATABASE_URL = process.env.LOAD_DATABASE_URL ?? 'postgresql://wallet:wallet@localhost:5432/wallet_load';

async function ensureDatabase(): Promise<void> {
  const admin = new Bun.SQL(process.env.DATABASE_URL ?? 'postgresql://wallet:wallet@localhost:5432/wallet');
  const name = new URL(DATABASE_URL).pathname.slice(1);
  const found = await admin`SELECT 1 FROM pg_database WHERE datname = ${name}`;
  if (found.length === 0) await admin.unsafe(`CREATE DATABASE "${name}"`);
  await admin.close();
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!;
}

const metricValue = async (metrics: PrometheusMetrics, name: string): Promise<number> => {
  const metric = await metrics.registry.getSingleMetric(name)?.get();
  return (metric?.values ?? []).reduce((sum, v) => sum + v.value, 0);
};

await ensureDatabase();
const orm = await MikroORM.init({
  ...baseConfig,
  clientUrl: DATABASE_URL,
  pool: { min: 0, max: CONCURRENCY + 5 },
  migrations: { ...baseConfig.migrations, silent: true },
});
await orm.em.execute('DROP SCHEMA IF EXISTS public CASCADE');
await orm.em.execute('CREATE SCHEMA public');
await orm.getMigrator().up();

const metrics = new PrometheusMetrics(orm);
const store = new PostgresWalletStore(orm);
const createWallet = new CreateWallet(store);
const processWager = new ProcessWagerTransaction(store, systemClock, metrics);

const sqs = createSqsClient();
const { QueueUrl } = await sqs.send(
  new CreateQueueCommand({ QueueName: `load-events-${Date.now()}.fifo`, Attributes: { FifoQueue: 'true' } }),
);
const publisher = new OutboxPublisher(orm, new SqsEventBus(sqs, QueueUrl!), { batchSize: 200, pollIntervalMs: 100 }, systemClock, metrics);

publisher.start();
const wallets = await Promise.all(
  Array.from({ length: WALLETS }, () =>
    createWallet.execute({ playerId: Bun.randomUUIDv7(), initialBalance: { amount: '100000.00', currency: 'BRL' } }, { correlationId: 'load' }),
  ),
);
const hot = wallets[0]!;
const recent: SubmitWagerCommand[] = [];

function nextCommand(): SubmitWagerCommand {
  if (recent.length > 0 && Math.random() < DUPLICATE_SHARE) {
    return recent[Math.floor(Math.random() * recent.length)]!;
  }
  const wallet = Math.random() < HOT_SHARE ? hot : wallets[Math.floor(Math.random() * wallets.length)]!;
  const externalTransactionId = `load-${Bun.randomUUIDv7()}`;
  const kind = Math.random() < 0.7 ? 'BET' : 'WIN';
  const command: SubmitWagerCommand = {
    idempotencyKey: `provider-load:${externalTransactionId}`,
    providerId: 'provider-load',
    externalTransactionId,
    playerId: wallet.playerId,
    walletId: wallet.id,
    roundId: `round-${Math.floor(Math.random() * 1000)}`,
    gameId: 'fortune-chimp',
    kind,
    money: { amount: (1 + Math.floor(Math.random() * 50)).toFixed(2), currency: 'BRL' },
  };
  recent.push(command);
  if (recent.length > 500) recent.shift();
  return command;
}

console.log(`Rodando ${DURATION_S}s com concorrência ${CONCURRENCY}...`);
const latencies: number[] = [];
const statuses = new Map<string, number>();
let errors = 0;
let maxOutboxLag = 0;
const deadline = Date.now() + DURATION_S * 1000;
const startedAt = performance.now();

const lagSampler = setInterval(async () => {
  maxOutboxLag = Math.max(maxOutboxLag, await metricValue(metrics, 'outbox_lag_seconds'));
}, 1000);

await Promise.all(
  Array.from({ length: CONCURRENCY }, async () => {
    while (Date.now() < deadline) {
      const t0 = performance.now();
      try {
        const result = await processWager.execute(nextCommand(), { correlationId: 'load' });
        const key = result.idempotentReplay ? 'REPLAY' : result.status;
        statuses.set(key, (statuses.get(key) ?? 0) + 1);
        latencies.push(performance.now() - t0);
      } catch {
        errors += 1;
      }
    }
  }),
);
const elapsedS = (performance.now() - startedAt) / 1000;

const drainStart = performance.now();
while ((await metricValue(metrics, 'outbox_pending_messages')) > 0 && performance.now() - drainStart < 30_000) {
  await Bun.sleep(200);
}
const drainS = (performance.now() - drainStart) / 1000;
clearInterval(lagSampler);
await publisher.stop();

const [consistency] = (await orm.em.fork().execute(
  `SELECT count(*)::int AS divergent FROM wallets w
   WHERE w.balance <> COALESCE((SELECT SUM(CASE WHEN l.direction = 'CREDIT' THEN l.amount ELSE -l.amount END)
                                FROM wallet_ledger_entries l WHERE l.wallet_id = w.id), 0)`,
)) as { divergent: number }[];

latencies.sort((a, b) => a - b);
const total = latencies.length + errors;
const report = {
  ambiente: {
    cpu: os.cpus()[0]?.model,
    nucleos: os.cpus().length,
    memoriaGb: Math.round(os.totalmem() / 1024 ** 3),
    runtime: `Bun ${Bun.version}`,
    banco: 'PostgreSQL local',
  },
  metodologia: {
    duracaoSegundos: DURATION_S,
    concorrencia: CONCURRENCY,
    carteiras: WALLETS,
    fracaoNaCarteiraQuente: HOT_SHARE,
    fracaoDuplicadas: DUPLICATE_SHARE,
    mix: '70% BET / 30% WIN, valores de 1.00 a 50.00',
    entrada: 'caso de uso direto (sem HTTP), PostgreSQL e SQS reais, publisher da outbox ativo',
  },
  resultados: {
    requisicoes: total,
    throughputRps: Math.round(total / elapsedS),
    latenciaMs: {
      p50: +percentile(latencies, 50).toFixed(1),
      p95: +percentile(latencies, 95).toFixed(1),
      p99: +percentile(latencies, 99).toFixed(1),
      max: +(latencies.at(-1) ?? 0).toFixed(1),
    },
    taxaDeErro: `${((errors / Math.max(total, 1)) * 100).toFixed(2)}%`,
    porResultado: Object.fromEntries(statuses),
    locksComEspera: await metricValue(metrics, 'wallet_lock_contention_total'),
    retriesDeConcorrencia: await metricValue(metrics, 'wager_concurrency_retries_total'),
    outboxLagMaxSegundos: +maxOutboxLag.toFixed(2),
    outboxTempoParaZerarSegundos: +drainS.toFixed(2),
    outboxPendenteAoFinal: await metricValue(metrics, 'outbox_pending_messages'),
    eventosPublicadosPorSegundo: Math.round((await metricValue(metrics, 'outbox_publish_total')) / (elapsedS + drainS)),
    carteirasDivergentes: consistency!.divergent,
  },
};
console.log(JSON.stringify(report, null, 2));
await orm.close(true);
sqs.destroy();
process.exit(consistency!.divergent === 0 && errors === 0 ? 0 : 1);
