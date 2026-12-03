import { Logger, type BeforeApplicationShutdown, type OnApplicationBootstrap } from '@nestjs/common';

export interface BackgroundWorker {
  readonly name: string;
  start(): void;
  stop(): Promise<void>;
}

export class BackgroundWorkers implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly logger = new Logger('BackgroundWorkers');

  constructor(
    private readonly workers: BackgroundWorker[],
    private readonly enabled: boolean,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.enabled) {
      this.logger.log({ msg: 'background_workers_disabled' });
      return;
    }
    for (const worker of this.workers) worker.start();
  }

  async beforeApplicationShutdown(signal?: string): Promise<void> {
    this.logger.log({ msg: 'stopping_background_workers', signal });
    await Promise.all(this.workers.map((worker) => worker.stop()));
  }
}
