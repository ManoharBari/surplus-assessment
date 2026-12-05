import { Inject, Injectable } from '@nestjs/common';
import { Pool, PoolClient } from 'pg';
import { AppConfig, CONFIG, PG_POOL } from '../config';

export interface ClaimedEvent {
  eventId: string;
  orderId: string;
  /** Global, monotonically increasing attempt number (also the fencing token). */
  attempt: number;
  /** 1-based position inside the current retry budget. */
  attemptInBudget: number;
  payload: any;
}

export type FailOutcome = 'retry_scheduled' | 'permanently_failed' | 'lease_lost';

@Injectable()
export class EventsRepository {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    @Inject(CONFIG) private readonly cfg: AppConfig,
  ) {}

  private async tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      const result = await fn(c);
      await c.query('COMMIT');
      return result;
    } catch (err) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      c.release();
    }
  }

  // ───────────────────────── ingestion ─────────────────────────

  /**
   * Persist-or-count-duplicate in ONE atomic statement. The PRIMARY KEY serialises
   * simultaneous deliveries of the same eventId; the first payload always wins.
   */
  async ingest(body: { eventId: string; type: string }): Promise<{ inserted: boolean; status: string }> {
    const { rows } = await this.pool.query(
      `INSERT INTO events (event_id, type, payload)
       VALUES ($1, $2, $3::jsonb)
       ON CONFLICT (event_id) DO UPDATE SET
         delivery_count = events.delivery_count + 1,
         conflicting_deliveries = events.conflicting_deliveries
           + CASE WHEN events.payload IS DISTINCT FROM EXCLUDED.payload THEN 1 ELSE 0 END
       RETURNING status, (xmax = 0) AS inserted`,
      [body.eventId, body.type, JSON.stringify(body)],
    );
    return { inserted: rows[0].inserted, status: rows[0].status };
  }

  // ───────────────────────── worker side ─────────────────────────

  /**
   * Claim one runnable event: either a due 'pending' event, or a 'processing' event whose
   * lease expired (its worker crashed / stalled). FOR UPDATE SKIP LOCKED guarantees that
   * concurrent workers never claim the same row.
   */
  async claim(workerId: string): Promise<ClaimedEvent | null> {
    return this.tx(async (c) => {
      for (let i = 0; i < 25; i++) {
        const { rows } = await c.query(
          `SELECT event_id, status, attempts, attempt_base
             FROM events
            WHERE (status = 'pending'    AND next_run_at      <= now())
               OR (status = 'processing' AND lease_expires_at <  now())
            ORDER BY next_run_at ASC
            LIMIT 1
            FOR UPDATE SKIP LOCKED`,
        );
        if (rows.length === 0) return null;
        const e = rows[0];

        if (e.status === 'processing') {
          // Crash recovery: close the dangling attempt record of the dead worker.
          await c.query(
            `UPDATE event_attempts
                SET result = 'abandoned', finished_at = now(), error = $2
              WHERE event_id = $1 AND result = 'running'`,
            [e.event_id, 'Lease expired: worker presumed crashed'],
          );
          if (e.attempts - e.attempt_base >= this.cfg.maxAttempts) {
            // The crashed attempt was the last one of the budget -> terminal state, not a stuck event.
            await c.query(
              `UPDATE events
                  SET status = 'failed', locked_by = NULL, lease_expires_at = NULL,
                      last_error = 'Worker lost (lease expired) and retry budget exhausted',
                      completed_at = now(), updated_at = now()
                WHERE event_id = $1`,
              [e.event_id],
            );
            continue; // look for the next runnable event
          }
        }

        const upd = await c.query(
          `UPDATE events
              SET status = 'processing',
                  attempts = attempts + 1,
                  locked_by = $2,
                  lease_expires_at = now() + ($3::int * interval '1 millisecond'),
                  updated_at = now()
            WHERE event_id = $1
        RETURNING attempts, attempt_base, payload`,
          [e.event_id, workerId, this.cfg.leaseMs],
        );
        const u = upd.rows[0];
        await c.query(
          `INSERT INTO event_attempts (event_id, attempt_number, worker_id) VALUES ($1, $2, $3)`,
          [e.event_id, u.attempts, workerId],
        );
        return {
          eventId: e.event_id,
          orderId: String(u.payload?.data?.orderId),
          attempt: u.attempts,
          attemptInBudget: u.attempts - u.attempt_base,
          payload: u.payload,
        };
      }
      return null;
    });
  }

  /** Extend the lease. Returns false if this worker no longer owns the event (lease lost). */
  async heartbeat(claim: ClaimedEvent, workerId: string): Promise<boolean> {
    const r = await this.pool.query(
      `UPDATE events
          SET lease_expires_at = now() + ($4::int * interval '1 millisecond')
        WHERE event_id = $1 AND status = 'processing' AND locked_by = $2 AND attempts = $3`,
      [claim.eventId, workerId, claim.attempt, this.cfg.leaseMs],
    );
    return r.rowCount === 1;
  }

  /**
   * Finish successfully. The ownership check (fencing on attempt number), the business
   * write (processed_orders) and the state change happen in ONE transaction:
   *  - a worker that lost its lease cannot write anything (check fails -> nothing happens);
   *  - a crash can never leave "business action done but event not complete" behind;
   *  - ON CONFLICT DO NOTHING keeps the table at one row even if a row already exists.
   */
  async complete(claim: ClaimedEvent, workerId: string): Promise<boolean> {
    return this.tx(async (c) => {
      const upd = await c.query(
        `UPDATE events
            SET status = 'succeeded', locked_by = NULL, lease_expires_at = NULL,
                last_error = NULL, completed_at = now(), updated_at = now()
          WHERE event_id = $1 AND status = 'processing' AND locked_by = $2 AND attempts = $3`,
        [claim.eventId, workerId, claim.attempt],
      );
      if (upd.rowCount !== 1) return false;

      await c.query(
        `INSERT INTO processed_orders (order_id, event_id) VALUES ($1, $2)
         ON CONFLICT (event_id) DO NOTHING`,
        [claim.orderId, claim.eventId],
      );
      await c.query(
        `UPDATE event_attempts SET result = 'succeeded', finished_at = now()
          WHERE event_id = $1 AND attempt_number = $2 AND result = 'running'`,
        [claim.eventId, claim.attempt],
      );
      return true;
    });
  }

  /** Record a failed attempt: schedule a retry with backoff, or fail permanently. */
  async fail(
    claim: ClaimedEvent,
    workerId: string,
    error: string,
    opts: { permanent: boolean; backoffMs: number },
  ): Promise<FailOutcome> {
    return this.tx(async (c) => {
      const upd = await c.query(
        `UPDATE events
            SET status = CASE WHEN $4::boolean OR attempts - attempt_base >= $5::int
                              THEN 'failed' ELSE 'pending' END,
                next_run_at = CASE WHEN $4::boolean OR attempts - attempt_base >= $5::int
                                   THEN next_run_at
                                   ELSE now() + ($6::int * interval '1 millisecond') END,
                completed_at = CASE WHEN $4::boolean OR attempts - attempt_base >= $5::int
                                    THEN now() ELSE NULL END,
                last_error = $7, locked_by = NULL, lease_expires_at = NULL, updated_at = now()
          WHERE event_id = $1 AND status = 'processing' AND locked_by = $2 AND attempts = $3
      RETURNING status`,
        [claim.eventId, workerId, claim.attempt, opts.permanent, this.cfg.maxAttempts,
         Math.round(opts.backoffMs), error.slice(0, 2000)],
      );
      if (upd.rowCount !== 1) return 'lease_lost';
      await c.query(
        `UPDATE event_attempts SET result = 'failed', finished_at = now(), error = $3
          WHERE event_id = $1 AND attempt_number = $2 AND result = 'running'`,
        [claim.eventId, claim.attempt, error.slice(0, 2000)],
      );
      return upd.rows[0].status === 'failed' ? 'permanently_failed' : 'retry_scheduled';
    });
  }

  // ───────────────────────── operator actions ─────────────────────────

  /** Manual retry of a permanently failed event: fresh budget, attempt numbers keep increasing. */
  async manualRetry(eventId: string): Promise<'retried' | 'not_found' | 'not_failed'> {
    const r = await this.pool.query(
      `UPDATE events
          SET status = 'pending', attempt_base = attempts, next_run_at = now(),
              completed_at = NULL, updated_at = now()
        WHERE event_id = $1 AND status = 'failed'`,
      [eventId],
    );
    if (r.rowCount === 1) return 'retried';
    const exists = await this.pool.query('SELECT 1 FROM events WHERE event_id = $1', [eventId]);
    return exists.rowCount ? 'not_failed' : 'not_found';
  }

  // ───────────────────────── read side ─────────────────────────

  async list(limit: number) {
    const { rows } = await this.pool.query(
      `SELECT event_id AS "eventId", type, status, attempts,
              attempts - attempt_base AS "attemptsInBudget",
              last_error AS "lastError", locked_by AS "lockedBy",
              delivery_count AS "deliveryCount", conflicting_deliveries AS "conflictingDeliveries",
              received_at AS "receivedAt", updated_at AS "updatedAt", next_run_at AS "nextRunAt",
              payload->'data'->>'orderId' AS "orderId"
         FROM events ORDER BY received_at DESC, event_id LIMIT $1`,
      [limit],
    );
    return rows;
  }

  async get(eventId: string) {
    const ev = await this.pool.query(
      `SELECT event_id AS "eventId", type, status, attempts, attempt_base AS "attemptBase",
              last_error AS "lastError", locked_by AS "lockedBy", lease_expires_at AS "leaseExpiresAt",
              delivery_count AS "deliveryCount", conflicting_deliveries AS "conflictingDeliveries",
              received_at AS "receivedAt", updated_at AS "updatedAt", next_run_at AS "nextRunAt",
              payload
         FROM events WHERE event_id = $1`,
      [eventId],
    );
    if (!ev.rows.length) return null;
    const attempts = await this.pool.query(
      `SELECT attempt_number AS "attemptNumber", worker_id AS "workerId",
              started_at AS "startedAt", finished_at AS "finishedAt", result, error
         FROM event_attempts WHERE event_id = $1 ORDER BY attempt_number`,
      [eventId],
    );
    const processed = await this.pool.query(
      `SELECT order_id AS "orderId", processed_at AS "processedAt" FROM processed_orders WHERE event_id = $1`,
      [eventId],
    );
    return { ...ev.rows[0], attemptHistory: attempts.rows, processedOrder: processed.rows[0] ?? null };
  }

  async stats() {
    const byStatus = await this.pool.query(`SELECT status, count(*)::int AS n FROM events GROUP BY status`);
    const po = await this.pool.query(`SELECT count(*)::int AS n FROM processed_orders`);
    const counts: Record<string, number> = { pending: 0, processing: 0, succeeded: 0, failed: 0 };
    for (const r of byStatus.rows) counts[r.status] = r.n;
    return { ...counts, processedOrders: po.rows[0].n };
  }
}
