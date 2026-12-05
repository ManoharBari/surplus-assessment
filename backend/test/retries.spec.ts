import { Pool } from 'pg';
import { count, drain, evt, setup } from './helpers';

describe('retries, backoff and manual retry', () => {
  let pool: Pool;
  afterAll(async () => { await pool.end(); });

  it('fail_then_succeed:2 -> 2 failed attempts then success, one row', async () => {
    const ctx = await setup();
    pool = ctx.pool;
    await ctx.repo.ingest(evt('evt_flaky', 'fail_then_succeed:2'));
    await drain(ctx.processor, 'w1');
    const r = (await pool.query('SELECT result FROM event_attempts ORDER BY attempt_number')).rows.map((x) => x.result);
    expect(r).toEqual(['failed', 'failed', 'succeeded']);
    expect(await count(pool, 'processed_orders')).toBe(1);
  });

  it('always_fail -> permanently failed after exactly maxAttempts, nothing written', async () => {
    const ctx = await setup({ maxAttempts: 4 });
    pool = ctx.pool;
    await ctx.repo.ingest(evt('evt_bad', 'always_fail'));
    await drain(ctx.processor, 'w1');
    await drain(ctx.processor, 'w2'); // nothing left to do: retries must have stopped
    const ev = (await pool.query('SELECT status, attempts, last_error FROM events')).rows[0];
    expect(ev.status).toBe('failed');
    expect(ev.attempts).toBe(4);
    expect(await count(pool, 'processed_orders')).toBe(0);
  });

  it('fail_then_succeed:N with N above the cap fails permanently at the cap', async () => {
    const ctx = await setup({ maxAttempts: 3 });
    pool = ctx.pool;
    await ctx.repo.ingest(evt('evt_over', 'fail_then_succeed:99'));
    await drain(ctx.processor, 'w1');
    expect((await pool.query('SELECT status, attempts FROM events')).rows[0]).toEqual({ status: 'failed', attempts: 3 });
  });

  it('backoff: a failed event is not runnable until next_run_at', async () => {
    const ctx = await setup({ backoffBaseMs: 60_000, backoffMaxMs: 60_000 });
    pool = ctx.pool;
    await ctx.repo.ingest(evt('evt_backoff', 'always_fail'));
    expect(await ctx.processor.runOnce('w1')).toBe(true);   // attempt 1 fails
    expect(await ctx.processor.runOnce('w1')).toBe(false);  // ...retry is ~60s away
    const ev = (await pool.query(`SELECT status, next_run_at > now() + interval '30 seconds' AS later FROM events`)).rows[0];
    expect(ev).toEqual({ status: 'pending', later: true });
  });

  it('malformed simulate value fails fast (no pointless retries)', async () => {
    const ctx = await setup();
    pool = ctx.pool;
    await ctx.repo.ingest(evt('evt_garbage', 'banana'));
    await drain(ctx.processor, 'w1');
    expect((await pool.query('SELECT status, attempts FROM events')).rows[0]).toEqual({ status: 'failed', attempts: 1 });
  });

  it('manual retry: fresh budget, attempt numbers keep increasing, success decided by attempt number', async () => {
    const ctx = await setup({ maxAttempts: 3 });
    pool = ctx.pool;
    await ctx.repo.ingest(evt('evt_manual', 'fail_then_succeed:4')); // fails attempts 1-4
    await drain(ctx.processor, 'w1');
    expect((await pool.query('SELECT status, attempts FROM events')).rows[0]).toEqual({ status: 'failed', attempts: 3 });

    expect(await ctx.repo.manualRetry('evt_manual')).toBe('retried');
    expect(await ctx.repo.manualRetry('evt_manual')).toBe('not_failed'); // not failed anymore
    expect(await ctx.repo.manualRetry('nope')).toBe('not_found');
    await drain(ctx.processor, 'w1');

    const attempts = (await pool.query('SELECT attempt_number, result FROM event_attempts ORDER BY 1')).rows;
    expect(attempts.map((a) => a.attempt_number)).toEqual([1, 2, 3, 4, 5]); // no reset
    expect(attempts[3].result).toBe('failed');    // attempt 4 still < N
    expect(attempts[4].result).toBe('succeeded'); // attempt 5 > N
    expect(await count(pool, 'processed_orders')).toBe(1);
  });
});
