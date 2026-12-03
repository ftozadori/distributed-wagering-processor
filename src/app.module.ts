import { Logger, Module, type DynamicModule, type MiddlewareConsumer, type NestModule, type OnApplicationShutdown, Inject } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { MikroORM } from '@mikro-orm/postgresql';
import type { SQSClient } from '@aws-sdk/client-sqs';
import { CreateWallet } from './application/create-wallet';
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
import { WageringController } from './infrastructure/http/wagering.controller';
import { WalletsController } from './infrastructure/http/wallets.controller';
import { createSqsClient } from './infrastructure/messaging/sqs-client';
import mikroOrmConfig from './infrastructure/persistence/mikro-orm.config';
import { PostgresWalletQueries } from './infrastructure/persistence/postgres-wallet-queries';
import { PostgresWalletStore } from './infrastructure/persistence/postgres-wallet-store';
import { SQS_CLIENT, WALLET_QUERIES, WALLET_STORE } from './infrastructure/tokens';

export interface AppModuleOptions {
  orm?: MikroORM;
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
      controllers: [HealthController, WalletsController, WageringController],
      providers: [
        options.orm
          ? { provide: MikroORM, useValue: options.orm }
          : { provide: MikroORM, useFactory: () => MikroORM.init({ ...mikroOrmConfig, clientUrl: config.databaseUrl }) },
        { provide: SQS_CLIENT, useFactory: createSqsClient },
        { provide: WALLET_STORE, useFactory: (orm: MikroORM) => new PostgresWalletStore(orm), inject: [MikroORM] },
        { provide: WALLET_QUERIES, useFactory: (orm: MikroORM) => new PostgresWalletQueries(orm), inject: [MikroORM] },
        { provide: CreateWallet, useFactory: (s: WalletStore) => new CreateWallet(s), inject: [WALLET_STORE] },
        {
          provide: ProcessWagerTransaction,
          useFactory: (s: WalletStore) => new ProcessWagerTransaction(s),
          inject: [WALLET_STORE],
        },
        {
          provide: ReconcileWallet,
          useFactory: (q: WalletQueries) =>
            new ReconcileWallet(q, (report) => reconcileLogger.warn({ msg: 'reconciliation_divergence', ...report })),
          inject: [WALLET_QUERIES],
        },
        { provide: PROVIDER_IDENTITY, useClass: NoopProviderIdentity },
        { provide: APP_GUARD, useClass: ProviderAuthGuard },
        { provide: APP_FILTER, useClass: HttpErrorFilter },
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
