import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { Pool } from 'pg';
import { TEST_DB, setup } from './helpers';

describe('POST /webhooks', () => {
  let app: INestApplication;
  let pool: Pool;

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB;
    const ctx = await setup();
    pool = ctx.pool;
    const { AppModule } = await import('../src/app.module');
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication();
    await app.init();
  });
  afterAll(async () => { await app.close(); await pool.end(); });

  it('returns 202 for new AND duplicate deliveries, persists before acking, keeps the first payload', async () => {
    const body = { eventId: 'evt_http', type: 'order.created', data: { orderId: 'ORD-1' } };
    const a = await request(app.getHttpServer()).post('/webhooks').send(body);
    const b = await request(app.getHttpServer()).post('/webhooks').send({ ...body, data: { orderId: 'ORD-CHANGED' } });
    expect([a.status, b.status]).toEqual([202, 202]);
    expect([a.body.duplicate, b.body.duplicate]).toEqual([false, true]);
    const row = (await pool.query('SELECT payload, conflicting_deliveries FROM events WHERE event_id = $1', ['evt_http'])).rows[0];
    expect(row.payload.data.orderId).toBe('ORD-1');
    expect(row.conflicting_deliveries).toBe(1);
  });

  it('rejects malformed bodies with 400', async () => {
    const r = await request(app.getHttpServer()).post('/webhooks').send({ type: 'x' });
    expect(r.status).toBe(400);
  });

  it('manual retry endpoint: 404 unknown, 409 when not failed', async () => {
    expect((await request(app.getHttpServer()).post('/events/nope/retry')).status).toBe(404);
    expect((await request(app.getHttpServer()).post('/events/evt_http/retry')).status).toBe(409);
  });
});
