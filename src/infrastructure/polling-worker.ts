import { Logger } from '@nestjs/common';
import type { BackgroundWorker } from './background-workers';

export abstract class PollingWorker implements BackgroundWorker {
  abstract readonly name: string;
  protected readonly logger = new Logger(this.constructor.name);
  private running = false;
  private loop: Promise<void> | undefined;
  private wake: (() => void) | undefined;

  protected constructor(private readonly idleIntervalMs: number) {}

  protected abstract tick(): Promise<number>;

  start(): void {
    if (this.running) return;
    this.running = true;
    this.loop = this.run();
    this.logger.log({ msg: 'worker_started', worker: this.name });
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    this.wake?.();
    await this.loop;
    this.logger.log({ msg: 'worker_stopped', worker: this.name });
  }

  private async run(): Promise<void> {
    while (this.running) {
      let processed = 0;
      try {
        processed = await this.tick();
      } catch (error) {
        this.logger.error({ msg: 'worker_tick_failed', worker: this.name, error: (error as Error).message });
      }
      if (processed === 0 && this.running) await this.idle();
    }
  }

  private idle(): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, this.idleIntervalMs);
      this.wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }
}
