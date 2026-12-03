export const config = {
  port: Number(process.env.PORT ?? 3000),
  databaseUrl: process.env.DATABASE_URL ?? 'postgresql://wallet:wallet@localhost:5432/wallet',
  aws: {
    region: process.env.AWS_REGION ?? 'us-east-1',
    endpoint: process.env.AWS_ENDPOINT ?? 'http://localhost:4566',
    accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? 'test',
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? 'test',
  },
  runBackgroundWorkers: process.env.RUN_BACKGROUND_WORKERS !== 'false',
  consumer: {
    name: 'wager-transactions-consumer',
    batchSize: 10,
    waitTimeSeconds: 10,
    maxAttempts: Number(process.env.SQS_MAX_ATTEMPTS ?? 5),
    baseBackoffSeconds: 2,
    maxBackoffSeconds: 300,
  },
  outbox: {
    batchSize: 50,
    pollIntervalMs: 500,
  },
  pendingReferences: {
    batchSize: 50,
    pollIntervalMs: 1_000,
  },
  queues: {
    wager: process.env.SQS_WAGER_QUEUE_URL ?? 'http://localhost:4566/000000000000/wager-transactions.fifo',
    wagerDlq: process.env.SQS_WAGER_DLQ_URL ?? 'http://localhost:4566/000000000000/wager-transactions-dlq.fifo',
    events: process.env.SQS_EVENTS_QUEUE_URL ?? 'http://localhost:4566/000000000000/wallet-events.fifo',
  },
} as const;
