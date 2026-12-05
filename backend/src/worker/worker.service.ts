import { BeforeApplicationShutdown, Inject, Injectable, Logger } from '@nestjs/common';
import { AppConfig, CONFIG } from '../config';
import { Processor } from './processor';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

@Injectable()
export class WorkerService implements BeforeApplicationShutdown {
  private readonly log = new Logger('Worker');
  private stopping = false;
  private loops: Promise<void>[] = [];

  constructor(
    private readonly processor: Processor,
    @Inject(CONFIG) private readonly cfg: AppConfig,
  ) {}

  start() {
    this.log.log(`${this.cfg.workerId} starting: concurrency=${this.cfg.concurrency} lease=${this.cfg.leaseMs}ms maxAttempts=${this.cfg.maxAttempts}`);
    for (let i = 0; i < this.cfg.concurrency; i++) this.loops.push(this.loop());
  }

  private async loop() {
    while (!this.stopping) {
      try {
        const worked = await this.processor.runOnce(this.cfg.workerId);
        if (!worked) await sleep(this.cfg.pollMs * (0.75 + Math.random() * 0.5));
      } catch (err) {
        this.log.error(`loop error: ${(err as Error).message}`);
        await sleep(1000);
      }
    }
  }

  /** Graceful shutdown: stop claiming, let in-flight events finish. (A hard kill is covered by leases.) */
  async beforeApplicationShutdown() {
    this.stopping = true;
    await Promise.all(this.loops);
  }
}
