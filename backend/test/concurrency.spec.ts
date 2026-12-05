import { Pool } from 'pg';
import { count, drain, evt, setup } from './helpers';

describe('duplicate protection & concurrent workers', () => {
  let pool: Pool;
  afterAll(async () => { await pool.end(); });

  it('50 simultaneous deliveries of one eventId -> one event, first payload wins, one processed_orders row', async () => {
    const ctx = await setup();
    pool = ctx.pool;
    const first = evt('evt_dup', undefined, 'ORD-FIRST');
    const later = evt('evt_dup', undefined, 'ORD-DIFFERENT');
    await Promise.all(Array.from({ length: 50 }, (_, i) => ctx.repo.ingest(i === 7 ? first : i % 2 ? later : first)));

    // whichever won the race is "the first"; every other delivery must be counted, not stored
    const row = (await pool.query('SELECT delivery_count, payload FROM events WHERE event_id = $1', ['evt_dup'])).rows[0];
    expect(await count(pool, 'events')).toBe(1);
    expect(row.delivery_count).toBe(50);

    // 6 workers race for it
    await Promise.all(Array.from({ length: 6 }, (_, i) => drain(ctx.processor, `w${i}`)));
    expect(await count(pool, 'processed_orders')).toBe(1);
    expect(await count(pool, 'event_attempts')).toBe(1);
    const po = (await pool.query('SELECT order_id FROM processed_orders')).rows[0];
    expect(po.order_id).toBe(row.payload.data.orderId); // the stored (first) payload was processed
  });

  it('6 workers x 100 events: every event processed exactly once, never claimed twice', async () => {
    const ctx = await setup();
    pool = ctx.pool;
    await Promise.all(Array.from({ length: 100 }, (_, i) => ctx.repo.ingest(evt(`evt_${i}`))));
    await Promise.all(Array.from({ length: 6 }, (_, i) => drain(ctx.processor, `w${i}`)));

    expect(await count(pool, 'events', `status = 'succeeded'`)).toBe(100);
    expect(await count(pool, 'processed_orders')).toBe(100);
    expect(await count(pool, 'events', 'attempts <> 1')).toBe(0); // no double claim
    expect(await count(pool, 'event_attempts', `result <> 'succeeded'`)).toBe(0);
  });

  it('a slow event longer than the lease is NOT stolen while its worker is alive (heartbeat)', async () => {
    const ctx = await setup({ leaseMs: 600, heartbeatMs: 150 });
    pool = ctx.pool;
    await ctx.repo.ingest(evt('evt_slow', 'slow:2')); // 2s > 600ms lease
    const slow = drain(ctx.processor, 'owner');
    await new Promise((r) => setTimeout(r, 1500));
    expect(await ctx.repo.claim('thief')).toBeNull(); // lease kept alive past its original expiry
    await slow;
    expect(await count(pool, 'processed_orders')).toBe(1);
    expect((await pool.query('SELECT attempts FROM events')).rows[0].attempts).toBe(1);
  });
});
