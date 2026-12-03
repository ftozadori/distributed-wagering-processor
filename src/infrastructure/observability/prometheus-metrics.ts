import type { MikroORM } from '@mikro-orm/postgresql';
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';
import type { DuplicateKind, Metrics, WagerSource } from '../../application/ports/metrics';

export class PrometheusMetrics implements Metrics {
  readonly registry = new Registry();

  private readonly transactions = new Counter({
    name: 'wager_transactions_total',
    help: 'Transações de aposta por status final',
    labelNames: ['source', 'kind', 'status', 'replay'] as const,
    registers: [this.registry],
  });

  private readonly latency = new Histogram({
    name: 'wager_processing_duration_seconds',
    help: 'Latência de processamento de uma transação de aposta',
    labelNames: ['source', 'status'] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
    registers: [this.registry],
  });

  private readonly duplicates = new Counter({
    name: 'wager_duplicates_detected_total',
    help: 'Duplicatas detectadas (replay idempotente, redelivery da inbox, conflito de payload)',
    labelNames: ['kind'] as const,
    registers: [this.registry],
  });

  private readonly lockWait = new Histogram({
    name: 'wallet_lock_wait_seconds',
    help: 'Tempo esperando o lock da carteira (SELECT ... FOR UPDATE)',
    buckets: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5],
    registers: [this.registry],
  });

  private readonly lockContention = new Counter({
    name: 'wallet_lock_contention_total',
    help: 'Aquisições de lock que precisaram esperar outra transação (> 10ms)',
    registers: [this.registry],
  });

  private readonly concurrencyRetries = new Counter({
    name: 'wager_concurrency_retries_total',
    help: 'Repetições por corrida de inserção concorrente (DuplicateTransactionError)',
    registers: [this.registry],
  });

  private readonly sqsMessages = new Counter({
    name: 'sqs_messages_total',
    help: 'Mensagens SQS por desfecho (acked, retry_scheduled, dead_lettered, returned)',
    labelNames: ['outcome', 'reason'] as const,
    registers: [this.registry],
  });

  private readonly outbox = new Counter({
    name: 'outbox_publish_total',
    help: 'Tentativas de publicação da outbox por resultado',
    labelNames: ['result'] as const,
    registers: [this.registry],
  });

  private readonly pendingRetries = new Counter({
    name: 'pending_reference_retries_total',
    help: 'Reprocessamentos de PENDING_REFERENCE por status resultante',
    labelNames: ['status'] as const,
    registers: [this.registry],
  });

  private readonly divergences = new Counter({
    name: 'reconciliation_divergences_total',
    help: 'Reconciliações que encontraram saldo divergente do ledger',
    registers: [this.registry],
  });

  constructor(orm?: MikroORM) {
    collectDefaultMetrics({ register: this.registry });
    if (orm) this.registerDatabaseGauges(orm);
  }

  wagerProcessed(labels: { source: WagerSource; kind: string; status: string; replay: boolean }, seconds: number): void {
    this.transactions.inc({ ...labels, replay: String(labels.replay) });
    this.latency.observe({ source: labels.source, status: labels.status }, seconds);
  }

  duplicateDetected(kind: DuplicateKind): void {
    this.duplicates.inc({ kind });
  }

  walletLockWait(seconds: number): void {
    this.lockWait.observe(seconds);
    if (seconds > 0.01) this.lockContention.inc();
  }

  concurrencyRetry(): void {
    this.concurrencyRetries.inc();
  }

  sqsMessage(outcome: string, reason = ''): void {
    this.sqsMessages.inc({ outcome, reason });
  }

  outboxPublish(result: 'published' | 'failed'): void {
    this.outbox.inc({ result });
  }

  pendingReferenceRetry(status: string): void {
    this.pendingRetries.inc({ status });
  }

  reconciliationDivergence(): void {
    this.divergences.inc();
  }

  private registerDatabaseGauges(orm: MikroORM): void {
    const query = async () => {
      const [row] = (await orm.em.fork().execute(
        `SELECT
           (SELECT count(*) FROM outbox_messages WHERE published_at IS NULL)::int AS outbox_pending,
           COALESCE((SELECT EXTRACT(EPOCH FROM now() - min(occurred_at)) FROM outbox_messages WHERE published_at IS NULL), 0)::float AS outbox_lag,
           (SELECT count(*) FROM wager_transactions WHERE status = 'PENDING_REFERENCE')::int AS pending_references`,
      )) as { outbox_pending: number; outbox_lag: number; pending_references: number }[];
      return row!;
    };

    new Gauge({
      name: 'outbox_lag_seconds',
      help: 'Idade do evento mais antigo ainda não publicado (0 = outbox em dia)',
      registers: [this.registry],
      async collect() {
        this.set((await query()).outbox_lag);
      },
    });
    new Gauge({
      name: 'outbox_pending_messages',
      help: 'Eventos na outbox aguardando publicação',
      registers: [this.registry],
      async collect() {
        this.set((await query()).outbox_pending);
      },
    });
    new Gauge({
      name: 'wager_pending_references',
      help: 'Transações aguardando referência (PENDING_REFERENCE)',
      registers: [this.registry],
      async collect() {
        this.set((await query()).pending_references);
      },
    });
  }
}
