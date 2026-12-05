import { Inject, Injectable, Logger } from '@nestjs/common';
import { AppConfig, CONFIG } from '../config';
import { ClaimedEvent, EventsRepository } from '../events/events.repository';
import { PermanentError, parseSimulate, runSimulation } from './simulate';

@Injectable()
export class Processor {
  private readonly log = new Logger('Processor');

  constructor(
    private readonly repo: EventsRepository,
    @Inject(CONFIG) private readonly cfg: AppConfig,
  ) {}

  backoffMs(attemptInBudget: number): number {
    const exp = Math.min(this.cfg.backoffMaxMs, this.cfg.backoffBaseMs * 2 ** (attemptInBudget - 1));
    return Math.round(exp * (0.8 + Math.random() * 0.4)); // ±20% jitter
  }

  /** Claim and fully process one event. Returns false when nothing was runnable. */
  async runOnce(workerId: string): Promise<boolean> {
    const claim = await this.repo.claim(workerId);
    if (!claim) return false;
    await this.handle(claim, workerId);
    return true;
  }

  async handle(claim: ClaimedEvent, workerId: string): Promise<void> {
    const tag = `${claim.eventId} attempt=${claim.attempt}`;
    const abort = new AbortController();

    // Keep the lease alive while we work, so slow events are not stolen from a LIVE worker.
    const hb = setInterval(async () => {
      try {
        if (!(await this.repo.heartbeat(claim, workerId))) {
          this.log.warn(`${tag}: lease lost, aborting`);
          abort.abort();
        }
      } catch (err) {
        this.log.warn(`${tag}: heartbeat error (will retry): ${(err as Error).message}`);
      }
    }, this.cfg.heartbeatMs);

    try {
      const directive = parseSimulate(claim.payload?.data?.simulate);
      await runSimulation(directive, claim.attempt, abort.signal);
      // (A real downstream call would go here, before the atomic "complete" below.)
      const ok = await this.repo.complete(claim, workerId);
      this.log.log(ok ? `${tag}: succeeded` : `${tag}: lease lost before completion, result discarded`);
    } catch (err) {
      const message = (err as Error).message ?? String(err);
      if (abort.signal.aborted) {
        this.log.warn(`${tag}: aborted, another worker owns this event now`);
        return;
      }
      const outcome = await this.repo.fail(claim, workerId, message, {
        permanent: err instanceof PermanentError,
        backoffMs: this.backoffMs(claim.attemptInBudget),
      });
      this.log.warn(`${tag}: failed (${message}) -> ${outcome}`);
    } finally {
      clearInterval(hb);
    }
  }
}
