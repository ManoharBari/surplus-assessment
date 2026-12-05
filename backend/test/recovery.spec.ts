import { Pool } from 'pg';
import { count, drain, evt, setup } from './helpers';

const expireLease = (pool: Pool, id: string) =>
  pool.query(`UPDATE events SET lease_expires_at = now() - interval '1 second' WHERE event_id = $1`, [id]);

describe('crash recovery', () => {
  let pool: Pool;
  afterAll(async () => { await pool.end(); });

  it('event abandoned by a dead worker is recovered by another; one row, attempt history is honest', async () => {
    const ctx = await setup();
    pool = ctx.pool;
    await ctx.repo.ingest(evt('evt_crash'));
    const claim = await ctx.repo.claim('dead-worker'); // ...and the worker is then killed
    expect(claim!.attempt).toBe(1);
    expect(await ctx.repo.claim('other')).toBeNull(); // lease still valid -> nobody may take it

    await expireLease(pool, 'evt_crash');
    await drain(ctx.processor, 'other');

    expect(await count(pool, 'processed_orders')).toBe(1);
    const attempts = (await pool.query('SELECT attempt_number, worker_id, result FROM event_attempts ORDER BY 1')).rows;
    expect(attempts).toEqual([
      { attempt_number: 1, worker_id: 'dead-worker', result: 'abandoned' },
      { attempt_number: 2, worker_id: 'other', result: 'succeeded' },
    ]);
  });

  it('crash AFTER the business row was written: recovery still leaves exactly one row', async () => {
    const ctx = await setup();
    pool = ctx.pool;
    await ctx.repo.ingest(evt('evt_late_crash'));
    await ctx.repo.claim('dead-worker');
    // simulate the worst case the brief describes: row exists, event never marked complete
    await pool.query(`INSERT INTO processed_orders (order_id, event_id) VALUES ('ORD-evt_late_crash', 'evt_late_crash')`);
    await expireLease(pool, 'evt_late_crash');
    await drain(ctx.processor, 'other');

    expect(await count(pool, 'processed_orders')).toBe(1);
    expect(await count(pool, 'events', `status = 'succeeded'`)).toBe(1);
  });

  it('a worker that lost its lease cannot complete (fencing): no write, no duplicate row', async () => {
    const ctx = await setup();
    pool = ctx.pool;
    await ctx.repo.ingest(evt('evt_zombie'));
    const stale = (await ctx.repo.claim('A'))!;          // A stalls (GC pause, network partition...)
    await expireLease(pool, 'evt_zombie');
    const fresh = (await ctx.repo.claim('B'))!;          // B legitimately takes over
    expect(fresh.attempt).toBe(2);

    expect(await ctx.repo.complete(stale, 'A')).toBe(false); // zombie wakes up: rejected
    expect(await count(pool, 'processed_orders')).toBe(0);
    expect(await ctx.repo.complete(fresh, 'B')).toBe(true);
    expect(await count(pool, 'processed_orders')).toBe(1);
  });

  it('crash on the LAST attempt of the budget ends in a terminal state, not "processing" forever', async () => {
    const ctx = await setup({ maxAttempts: 2 });
    pool = ctx.pool;
    await ctx.repo.ingest(evt('evt_last'));
    for (let i = 0; i < 2; i++) { await ctx.repo.claim('doomed'); await expireLease(pool, 'evt_last'); }
    await drain(ctx.processor, 'janitor');

    const ev = (await pool.query('SELECT status, attempts FROM events')).rows[0];
    expect(ev).toEqual({ status: 'failed', attempts: 2 });
    expect(await count(pool, 'processed_orders')).toBe(0);
  });
});
