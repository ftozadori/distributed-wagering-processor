import type { Clock } from '../application/ports/clock';
import { noopMetrics, type Metrics } from '../application/ports/metrics';
import { systemClock } from '../application/ports/clock';
import type { WalletQueries } from '../application/ports/wallet-queries';
import type { ProcessWagerTransaction } from '../application/process-wager-transaction';
import { PollingWorker } from './polling-worker';

export interface PendingReferenceWorkerOptions {
  batchSize: number;
  pollIntervalMs: number;
}

export class PendingReferenceWorker extends PollingWorker {
  readonly name = 'pending-reference-worker';

  constructor(
    private readonly queries: WalletQueries,
    private readonly processWager: ProcessWagerTransaction,
    private readonly options: PendingReferenceWorkerOptions,
    private readonly clock: Clock = systemClock,
    private readonly metrics: Metrics = noopMetrics,
  ) {
    super(options.pollIntervalMs);
  }

  protected async tick(): Promise<number> {
    const outcomes = await this.retryDue();
    return outcomes.length;
  }

  async retryDue(): Promise<string[]> {
    const ids = await this.queries.findDuePendingReferences(this.clock.now(), this.options.batchSize);
    const outcomes: string[] = [];
    for (const id of ids) {
      try {
        const status = await this.processWager.retryPendingReference(id, `pending-reference:${id}`);
        if (status) {
          outcomes.push(status);
          this.metrics.pendingReferenceRetry(status);
          this.logger.log({ msg: 'pending_reference_retried', transactionId: id, status });
        }
      } catch (error) {
        this.logger.error({ msg: 'pending_reference_retry_failed', transactionId: id, error: (error as Error).message });
      }
    }
    return outcomes;
  }
}
