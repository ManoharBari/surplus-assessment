import { Pool } from 'pg';
import { SCHEMA_SQL } from './schema';

const LOCK_KEY = 727274;

export async function migrate(pool: Pool, retries = 30): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      const c = await pool.connect();
      try {
        await c.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]);
        await c.query(SCHEMA_SQL);
      } finally {
        await c.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]).catch(() => undefined);
        c.release();
      }
      return;
    } catch (err) {
      if (i >= retries) throw err;
      await new Promise((r) => setTimeout(r, 1000)); // DB may still be starting
    }
  }
}
