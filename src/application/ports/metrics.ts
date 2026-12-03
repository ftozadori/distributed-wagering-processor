export type WagerSource = 'http' | 'sqs' | 'worker';
export type DuplicateKind = 'idempotent_replay' | 'inbox_redelivery' | 'idempotency_conflict';

export interface Metrics {
  wagerProcessed(labels: { source: WagerSource; kind: string; status: string; replay: boolean }, seconds: number): void;
  duplicateDetected(kind: DuplicateKind): void;
  walletLockWait(seconds: number): void;
  concurrencyRetry(): void;
  sqsMessage(outcome: string, reason?: string): void;
  outboxPublish(result: 'published' | 'failed'): void;
  pendingReferenceRetry(status: string): void;
  reconciliationDivergence(): void;
}

export const noopMetrics: Metrics = {
  wagerProcessed: () => {},
  duplicateDetected: () => {},
  walletLockWait: () => {},
  concurrencyRetry: () => {},
  sqsMessage: () => {},
  outboxPublish: () => {},
  pendingReferenceRetry: () => {},
  reconciliationDivergence: () => {},
};
