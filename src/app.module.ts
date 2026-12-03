import { Logger, Module, type DynamicModule, type MiddlewareConsumer, type NestModule, type OnApplicationShutdown, Inject } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { MikroORM } from '@mikro-orm/postgresql';
import type { SQSClient } from '@aws-sdk/client-sqs';
import { CreateWallet } from './application/create-wallet';
import { systemClock } from './application/ports/clock';
import { ProcessWagerTransaction } from './application/process-wager-transaction';
import type { WalletQueries } from './application/ports/wallet-queries';
import type { WalletStore } from './application/ports/wallet-store';
import { ReconcileWallet } from './application/reconcile-wallet';
import { config } from './config';
import { NoopProviderIdentity, PROVIDER_IDENTITY } from './infrastructure/http/auth/provider-identity';
import { ProviderAuthGuard } from './infrastructure/http/auth/provider-auth.guard';
import { CorrelationMiddleware } from './infrastructure/http/correlation.middleware';
import { HealthController } from './infrastructure/http/health.controller';
import { HttpErrorFilter } from './infrastructure/http/http-error.filter';
import { HttpLoggingInterceptor } from './infrastructure/http/http-logging.interceptor';
import { MetricsController } from './infrastructure/http/metrics.controller';
import { PrometheusMetrics } from './infrastructure/observability/prometheus-metrics';
import { WageringController } from './infrastructure/http/wagering.controller';
import { WalletsController } from './infrastructure/http/wallets.controller';
import { BackgroundWorkers } from './infrastructure/background-workers';
import { createSqsClient } from './infrastructure/messaging/sqs-client';
import { OutboxPublisher } from './infrastructure/messaging/outbox-publisher';
import { SqsEventBus } from './infrastructure/messaging/sqs-event-bus';
import { WagerQueueConsumer } from './infrastructure/messaging/wager-queue-consumer';
import { PendingReferenceWorker } from './infrastructure/pending-reference-worker';
import mikroOrmConfig from './infrastructure/persistence/mikro-orm.config';
import { PostgresWalletQueries } from './infrastructure/persistence/postgres-wallet-queries';
import { PostgresWalletStore } from './infrastructure/persistence/postgres-wallet-store';
import { SQS_CLIENT, WALLET_QUERIES, WALLET_STORE } from './infrastructure/tokens';

export interface AppModuleOptions {
  orm?: MikroORM;
  backgroundWorkers?: boolean;
}

@Module({})
export class AppModule implements NestModule, OnApplicationShutdown {
  constructor(
    @Inject(MikroORM) private readonly orm: MikroORM,
    @Inject(SQS_CLIENT) private readonly sqs: SQSClient,
  ) {}

  static forRoot(options: AppModuleOptions = {}): DynamicModule {
    const reconcileLogger = new Logger('Reconciliation');
    return {
      module: AppModule,
      controllers: [HealthController, MetricsController, WalletsController, WageringController],
      providers: [
        options.orm
          ? { provide: MikroORM, useValue: options.orm }
          : { provide: MikroORM, useFactory: () => MikroORM.init({ ...mikroOrmConfig, clientUrl: config.databaseUrl }) },
        { provide: SQS_CLIENT, useFactory: createSqsClient },
        { provide: PrometheusMetrics, useFactory: (orm: MikroORM) => new PrometheusMetrics(orm), inject: [MikroORM] },
        { provide: WALLET_STORE, useFactory: (orm: MikroORM) => new PostgresWalletStore(orm), inject: [MikroORM] },
        { provide: WALLET_QUERIES, useFactory: (orm: MikroORM) => new PostgresWalletQueries(orm), inject: [MikroORM] },
        { provide: CreateWallet, useFactory: (s: WalletStore) => new CreateWallet(s), inject: [WALLET_STORE] },
        {
          provide: ProcessWagerTransaction,
          useFactory: (s: WalletStore, metrics: PrometheusMetrics) => new ProcessWagerTransaction(s, systemClock, metrics),
          inject: [WALLET_STORE, PrometheusMetrics],
        },
        {
          provide: ReconcileWallet,
          useFactory: (q: WalletQueries, metrics: PrometheusMetrics) =>
            new ReconcileWallet(q, (report) => {
              metrics.reconciliationDivergence();
              reconcileLogger.warn({
                msg: 'reconciliation_divergence',
                walletId: report.walletId,
                difference: report.difference,
                checkedEntries: report.checkedEntries,
              });
            }),
          inject: [WALLET_QUERIES, PrometheusMetrics],
        },
        {
          provide: WagerQueueConsumer,
          useFactory: (sqs: SQSClient, processWager: ProcessWagerTransaction, metrics: PrometheusMetrics) =>
            new WagerQueueConsumer(
              sqs,
              processWager,
              {
              queueUrl: config.queues.wager,
              dlqUrl: config.queues.wagerDlq,
              consumerName: config.consumer.name,
              batchSize: config.consumer.batchSize,
              waitTimeSeconds: config.consumer.waitTimeSeconds,
              maxAttempts: config.consumer.maxAttempts,
              baseBackoffSeconds: config.consumer.baseBackoffSeconds,
              maxBackoffSeconds: config.consumer.maxBackoffSeconds,
              },
              metrics,
            ),
          inject: [SQS_CLIENT, ProcessWagerTransaction, PrometheusMetrics],
        },
        {
          provide: OutboxPublisher,
          useFactory: (orm: MikroORM, sqs: SQSClient, metrics: PrometheusMetrics) =>
            new OutboxPublisher(orm, new SqsEventBus(sqs, config.queues.events), config.outbox, systemClock, metrics),
          inject: [MikroORM, SQS_CLIENT, PrometheusMetrics],
        },
        {
          provide: PendingReferenceWorker,
          useFactory: (queries: WalletQueries, processWager: ProcessWagerTransaction, metrics: PrometheusMetrics) =>
            new PendingReferenceWorker(queries, processWager, config.pendingReferences, systemClock, metrics),
          inject: [WALLET_QUERIES, ProcessWagerTransaction, PrometheusMetrics],
        },
        {
          provide: BackgroundWorkers,
          useFactory: (consumer: WagerQueueConsumer, outbox: OutboxPublisher, pending: PendingReferenceWorker) =>
            new BackgroundWorkers([consumer, outbox, pending], options.backgroundWorkers ?? config.runBackgroundWorkers),
          inject: [WagerQueueConsumer, OutboxPublisher, PendingReferenceWorker],
        },
        { provide: PROVIDER_IDENTITY, useClass: NoopProviderIdentity },
        { provide: APP_GUARD, useClass: ProviderAuthGuard },
        { provide: APP_FILTER, useClass: HttpErrorFilter },
        { provide: APP_INTERCEPTOR, useClass: HttpLoggingInterceptor },
      ],
      exports: [MikroORM, SQS_CLIENT, WALLET_STORE, ProcessWagerTransaction],
    };
  }

  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(CorrelationMiddleware).forRoutes('*');
  }

  async onApplicationShutdown(): Promise<void> {
    this.sqs.destroy();
    await this.orm.close();
  }
}
