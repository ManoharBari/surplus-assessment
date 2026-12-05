import { Logger } from '@nestjs/common';
Logger.overrideLogger(false);
import { Pool } from 'pg';
import { AppConfig, loadConfig } from '../src/config';
import { migrate } from '../src/db/migrate';
import { EventsRepository } from '../src/events/events.repository';
import { Processor } from '../src/worker/processor';

export const TEST_DB = process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/webhooks_test';

export function testConfig(over: Partial<AppConfig> = {}): AppConfig {
  return {
    ...loadConfig({ DATABASE_URL: TEST_DB } as any),
    maxAttempts: 5, leaseMs: 5000, heartbeatMs: 1000, pollMs: 20,
    backoffBaseMs: 0, backoffMaxMs: 0, concurrency: 1, ...over,
  };
}

export async function setup(over: Partial<AppConfig> = {}) {
  const pool = new Pool({ connectionString: TEST_DB, max: 30 });
  await migrate(pool);
  await pool.query('TRUNCATE processed_orders, event_attempts, events CASCADE');
  const cfg = testConfig(over);
  const repo = new EventsRepository(pool, cfg);
  const processor = new Processor(repo, cfg);
  return { pool, cfg, repo, processor };
}

export const evt = (eventId: string, simulate?: string, orderId = `ORD-${eventId}`) => ({
  eventId, type: 'order.created', data: { orderId, customerId: 'CUS-1', ...(simulate ? { simulate } : {}) },
});

/** A "worker": keeps claiming+processing until nothing is runnable. */
export async function drain(processor: Processor, workerId: string) {
  while (await processor.runOnce(workerId)) { /* keep going */ }
}

export async function count(pool: Pool, table: string, where = 'true') {
  return (await pool.query(`SELECT count(*)::int AS n FROM ${table} WHERE ${where}`)).rows[0].n as number;
}
