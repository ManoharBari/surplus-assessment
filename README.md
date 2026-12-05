# Reliable Webhook Processor

A fault-tolerant webhook ingestion and processing service built with NestJS (API + background workers), Next.js (operations dashboard), and PostgreSQL, written end-to-end in TypeScript.

```bash
docker compose up --build        # starts postgres, api, worker-1..3, and web
# API: http://localhost:3000     Ops dashboard: http://localhost:3001
./scripts/demo.sh all            # runs all scenarios (or: duplicate|flaky|permanent|retry|parallel|crash|burst)
docker compose --profile test run --rm tests   # runs the integration suite against Postgres
```

To run the test suite outside Docker against a local Postgres instance:
`cd backend && npm ci && TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/webhooks_test npm test`

Endpoints: `POST /webhooks` · `GET /events` · `GET /events/:id` · `POST /events/:id/retry` · `GET /stats` · `GET /health`.

## Architecture

```
sender ──POST /webhooks──▶ api ──INSERT … ON CONFLICT──▶ events (Postgres)
                                                          ▲   │
        worker-1 / worker-2 / worker-3  ── claim (SKIP LOCKED) ┘   │
              │  heartbeat extends lease while active              │
              └─ complete: single tx = fence check + processed_orders insert + state update
```

**PostgreSQL acts as both the durable queue and the system of record.** The `events` table tracks the lifecycle (`pending → processing → succeeded | failed`) alongside `attempts`, `attempt_base`, `next_run_at`, `locked_by`, and `lease_expires_at`. `processed_orders` (keyed by `event_id`) stores the business outcome, and `event_attempts` keeps an append-only history of every execution attempt.

* **Ingest**: A single `INSERT … ON CONFLICT (event_id) DO UPDATE` increments `delivery_count` and, when the incoming payload differs from the stored one, increments `conflicting_deliveries`. The `event_id` primary key serializes concurrent deliveries so the original payload is never overwritten. Returns `202` once committed.
* **Claim**: Workers pick up either a due `pending` row (`next_run_at <= now()`) or a `processing` row whose `lease_expires_at < now()` using `SELECT … FOR UPDATE SKIP LOCKED LIMIT 1`. In the same transaction, the worker increments `attempts`, assigns `locked_by` and `lease_expires_at`, and inserts a `running` row into `event_attempts`. If the claimed row had an expired lease, the dangling `running` attempt is marked `abandoned`, and if the retry budget was already exhausted, the event transitions directly to `failed`.
* **Heartbeat**: While processing an event, the worker renews `lease_expires_at` every `HEARTBEAT_MS` (default `LEASE_MS / 3`). If the conditional update matches zero rows, the worker aborts its `AbortController` because another worker has taken over.
* **Complete**: In one transaction, the worker updates `events` to `succeeded` **only if** `status = 'processing' AND locked_by = $workerId AND attempts = $attempt` (using `attempts` as a fencing token). Only if that row is updated does it insert into `processed_orders` (`ON CONFLICT (event_id) DO NOTHING`) and mark the `event_attempts` row `succeeded`.
* **Fail**: Uses the same fencing predicate. Depending on whether the error is permanent (`PermanentError`) or `attempts - attempt_base >= maxAttempts`, the event either becomes `failed` or returns to `pending` with `next_run_at = now() + backoffMs` (exponential backoff with ±20% jitter, capped at `BACKOFF_MAX_MS`).
* **Manual retry**: `POST /events/:id/retry` moves a `failed` event back to `pending` by setting `attempt_base = attempts` and `next_run_at = now()`, granting a fresh retry budget without resetting the monotonic `attempts` counter.
* All lease expirations and retry schedules rely on PostgreSQL's `now()`, avoiding drift across worker clocks.

## Libraries

| Choice | Rationale |
|---|---|
| `pg` (raw SQL) | Concurrency safety depends on exact SQL semantics (`FOR UPDATE SKIP LOCKED`, fenced `UPDATE`s, `xmax = 0`). Writing SQL directly keeps those invariants explicit and reviewable. |
| `zod` | Concise runtime schema validation at the HTTP boundary (`eventId`, `type`, `data.orderId`). |
| NestJS | Shares `DatabaseModule` and configuration across the HTTP API and headless worker context (`createApplicationContext`), with clean shutdown hooks. |
| `jest` + `supertest` | Integration tests run against real PostgreSQL rather than mocks, which cannot validate row locking or transaction isolation. |
| Postgres over Redis/BullMQ | Keeping the queue and `processed_orders` in one database lets state transition, fencing, and the business write commit atomically in a single transaction—no outbox or dual-write reconciliation needed. |

## Correctness guarantees (and why)

1. **Durability before acknowledgement**: `POST /webhooks` awaits the `INSERT … ON CONFLICT` commit before returning `202 Accepted`.
2. **At-most-once business record per `eventId`**: `processed_orders.event_id` is a `PRIMARY KEY`, and the insert only executes inside the fenced `complete` transaction. Verified in `concurrency.spec.ts` with 50 simultaneous deliveries and 6 racing workers.
3. **Exclusive active ownership**: `FOR UPDATE SKIP LOCKED` prevents two workers from claiming the same row simultaneously, and heartbeats preserve ownership for slow jobs (`slow:N` exceeding `LEASE_MS`). Verified in `concurrency.spec.ts` (6 workers × 100 events, plus slow-event lease retention).
4. **Crash safety before or after business work**: Because the state update and `processed_orders` insert share one transaction, a crash cannot leave a committed order with an incomplete event. Even if a row already existed in `processed_orders`, `ON CONFLICT DO NOTHING` prevents duplicate-key failures during recovery (`recovery.spec.ts`).
5. **Fencing against stalled ("zombie") workers**: A worker that stalls past `LEASE_MS` and wakes up later fails the `locked_by` + `attempts` check in `complete`/`fail`, so its write is a no-op (`recovery.spec.ts`).
6. **No permanently stuck `processing` rows**: Expired leases are reclaimed by active workers, and if the crashed attempt was the final one in the budget, the event is finalized as `failed` (`recovery.spec.ts`).
7. **Deterministic simulation edge cases**: `fail_then_succeed:N` evaluates against the monotonic `attempts` counter, `slow:N` chunks `setTimeout` in 1-hour increments to avoid 32-bit timer overflow, and malformed `simulate` directives fail immediately without wasting retries (`retries.spec.ts`).

## Known limitations

* **No per-attempt execution timeout**: Heartbeats run on an interval in the same Node process as the handler. If a handler hangs without crashing the event loop (e.g., an unresolved promise), the worker will keep renewing the lease indefinitely.
* **Non-transactional side effects can still duplicate**: Database writes are fenced, but if `Processor.handle` is extended to call an external HTTP service, a worker stalled in a GC pause or network partition past `LEASE_MS` could execute that external call while another worker reclaims the event. External calls must supply `eventId` as an idempotency key.
* **Crashes spend retry budget**: When a worker dies mid-attempt, recovery marks that attempt `abandoned` and increments `attempts` on the next claim. Repeated infrastructure crashes can exhaust `MAX_ATTEMPTS` even if the payload is healthy.
* **Polling-based dispatch and `OR` claim query**: Idle workers poll every `POLL_MS` (500 ms ±25% jitter) rather than using `LISTEN/NOTIFY`. Additionally, the `WHERE (status = 'pending' AND next_run_at <= now()) OR (status = 'processing' AND lease_expires_at < now())` predicate works well at moderate scale, but under a deep backlog it limits how cleanly Postgres can use a single partial index.
* **Recovery delay**: An abandoned event waits up to `LEASE_MS` (10 s in Compose) plus one poll cycle before another worker reclaims it.
* **Event-level, not order-level, deduplication**: Deduplication keys strictly on `eventId`. Two distinct `eventId`s referencing the same `orderId` will produce two `processed_orders` rows.
* **Row-lock contention on hot duplicate keys**: Simultaneous bursts of the exact same `eventId` serialize on the `events` row lock during `ON CONFLICT DO UPDATE`. Correctness holds, but throughput for a single hot key is bounded by row-lock latency.
* **Startup DDL instead of versioned migrations**: `migrate()` runs `CREATE TABLE IF NOT EXISTS` under an advisory lock (`727274`). That is convenient for bootstrapping but cannot evolve existing columns safely in production.
* **Unauthenticated endpoints and polling UI**: There is no auth or rate limiting on the API or dashboard, and the Next.js page polls `/api/events?limit=300` and `/api/stats` every 2 seconds.

## Decisions where the brief was open

* **Single-store Postgres queue**: Choosing Postgres over Redis/BullMQ trades raw queue throughput for transactional atomicity between `events`, `event_attempts`, and `processed_orders`, eliminating distributed-transaction edge cases.
* **Monotonic `attempts` + `attempt_base` for manual retries**: Resetting `attempts = 0` on manual retry would erase auditability and break `event_attempts` uniqueness. Tracking `attempt_base` gives operators a fresh `MAX_ATTEMPTS` budget while preserving global attempt numbering.
* **Counting abandoned runs against the budget**: Recording crashed attempts as `abandoned` in `event_attempts` and letting them count toward `MAX_ATTEMPTS` guarantees a poison-pill payload that crashes workers cannot loop forever.
* **Exponential backoff with jitter (`1s * 2^(n-1)`, capped at `30s`, ±20%)**: Prevents thundering-herd retries when a downstream dependency recovers, while remaining configurable via environment variables.
* **Fail-fast on invalid `simulate` values**: Unrecognized `data.simulate` strings raise `PermanentError` and mark the event `failed` immediately rather than burning retries on an unfixable payload.
* **Configurable per-worker concurrency (`WORKER_CONCURRENCY=2`)**: Allows each worker container to process multiple I/O-bound events concurrently without multiplying database connection pools.

## What I'd do next (in this order)

1. **Add a hard per-attempt timeout** wired into the `AbortController` so a hung handler stops renewing its lease and yields to recovery.
2. **Propagate `eventId` as an idempotency key** to any real downstream HTTP client to protect non-DB side effects.
3. **Adopt versioned SQL migrations** (e.g., `node-pg-migrate` or `drizzle-kit`) before the schema needs `ALTER TABLE` changes.
4. **Split the claim query or add `LISTEN/NOTIFY`**: Separate the expired-lease sweep from the hot `pending` index scan, and add `NOTIFY` wake-ups to cut idle polling overhead.
5. **Add structured logging and metrics** (queue depth, oldest pending age, lease reclaims, terminal failure rate) with alerting on `failed` events.
6. **Secure the surface area**: Add API authentication, rate limiting on `POST /webhooks`, and access control on the ops dashboard.
