export interface AppConfig {
  databaseUrl: string;
  port: number;
  /** Max attempts per "retry budget" (initial run, and again after each manual retry). */
  maxAttempts: number;
  /** A claimed event whose lease is not renewed for this long is considered abandoned. */
  leaseMs: number;
  /** How often a worker renews the lease of an event it is processing. */
  heartbeatMs: number;
  pollMs: number;
  backoffBaseMs: number;
  backoffMaxMs: number;
  workerId: string;
  /** Events processed in parallel inside ONE worker process. */
  concurrency: number;
}

function num(env: NodeJS.ProcessEnv, name: string, def: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error(`Invalid env ${name}=${raw}`);
  return n;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const leaseMs = num(env, 'LEASE_MS', 15_000);
  return {
    databaseUrl: env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/webhooks',
    port: num(env, 'PORT', 3000),
    maxAttempts: Math.max(1, num(env, 'MAX_ATTEMPTS', 5)),
    leaseMs,
    heartbeatMs: num(env, 'HEARTBEAT_MS', Math.max(100, Math.floor(leaseMs / 3))),
    pollMs: num(env, 'POLL_MS', 500),
    backoffBaseMs: num(env, 'BACKOFF_BASE_MS', 1_000),
    backoffMaxMs: num(env, 'BACKOFF_MAX_MS', 30_000),
    workerId: env.WORKER_ID ?? env.HOSTNAME ?? `worker-${process.pid}`,
    concurrency: Math.max(1, num(env, 'WORKER_CONCURRENCY', 2)),
  };
}

export const CONFIG = 'APP_CONFIG';
export const PG_POOL = 'PG_POOL';
