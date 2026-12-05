import { Inject, Injectable } from '@nestjs/common';
import { Pool, PoolClient } from 'pg';
import { AppConfig, CONFIG, PG_POOL } from '../config';

@Injectable()
export class EventsRepository {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    @Inject(CONFIG) private readonly cfg: AppConfig,
  ) {}

  protected async tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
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
