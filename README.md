# Reliable Webhook Processor

A small service that receives webhooks and processes them **exactly once**, even when the sender retries, a job fails halfway, or a worker gets killed in the middle of the work.

Built with **NestJS** (API and workers), **Next.js** (ops dashboard) and **PostgreSQL**, all in TypeScript.

## Why this exists

Webhooks are unreliable by nature. In practice you have to expect that:

- the same event is delivered more than once, sometimes at the same instant
- processing fails temporarily (a downstream service is down)
- a worker crashes at the worst possible moment, for example right after doing the work but before recording that it was done

The goal is that the system stays correct and recoverable through all of that. The proof is one table, `processed_orders`, which must never contain more than one row per event.

## Quick start

You only need Docker.

```bash
docker compose up --build
```

| Service | URL |
|---|---|
| API | http://localhost:3000 |
| Ops dashboard | http://localhost:3001 |
| Postgres | localhost:5432 |

This starts Postgres, the API, three worker containers (`worker-1`, `worker-2`, `worker-3`) and the dashboard. No other setup is needed.

Send an event:

```bash
curl -X POST localhost:3000/webhooks \
  -H 'content-type: application/json' \
  -d '{"eventId":"evt_123","type":"order.created","data":{"orderId":"ORD-1001","customerId":"CUS-42"}}'
```

Run the tests:

```bash
docker compose --profile test run --rm tests

# or without Docker, against a local Postgres:
cd backend && npm ci && TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/webhooks_test npm test
```

## Try the failure scenarios

`./scripts/demo.sh <scenario>` reproduces each case and prints the database evidence. Use `all` to run everything.

| Scenario | What it does | What you should see |
|---|---|---|
| `duplicate` | Sends the same `eventId` 30 times at once, plus one with a different payload | 1 event, `delivery_count = 31`, **1 row** in `processed_orders`, first payload kept |
| `flaky` | `fail_then_succeed:2` | Attempts 1 and 2 fail, attempt 3 succeeds, 1 row |
| `permanent` | `always_fail` | Retries with backoff, then the event is marked `failed` after the last attempt. No more retries, 0 rows |
| `retry` | Manual retry of the failed event | Attempt numbers continue (6, 7, ...) with a fresh retry budget |
| `parallel` | 8 events of `slow:6` | Start times overlap across different workers |
| `crash` | 4 events of `slow:25`, then `docker kill` on the busiest worker | The killed worker's attempts show `abandoned`, another worker finishes them, still 1 row per event |
| `burst` | 500 mixed events at once | API stays responsive, every event reaches a final state |

The dashboard shows the same story live: state, attempts, which worker has the event, and the full attempt history.

## How it works

```
sender --POST /webhooks--> API --INSERT ... ON CONFLICT--> events (Postgres)
                                                              ^    |
       worker-1 / worker-2 / worker-3 --claim (SKIP LOCKED)---+    |
             |  renews its lease while working                     |
             +-- complete: ONE transaction =                       |
                 ownership check + processed_orders row + state change
```

**Postgres is the queue.** An event moves through `pending -> processing -> succeeded | failed`. Three tables hold everything:

| Table | Purpose |
|---|---|
| `events` | The queue and state machine: status, attempt counter, next run time, lease |
| `processed_orders` | The business result. `event_id` is the primary key, so a second row is impossible |
| `event_attempts` | History of every attempt: worker, start, finish, result, error |

### The five mechanisms

1. **Duplicate-safe ingestion.** The webhook is stored with a single `INSERT ... ON CONFLICT (event_id)`. The primary key makes simultaneous deliveries line up one after another. The first payload always wins. A later delivery with a different payload is only counted in `conflicting_deliveries`. The API answers `202` only after the commit.

2. **One worker per event.** Workers claim work with `SELECT ... FOR UPDATE SKIP LOCKED`. If another worker already holds the row, it is skipped instead of waited for, so two workers can never take the same event.

3. **Leases and heartbeats.** A claimed event gets a time-limited lease. While the worker is busy it renews the lease on a timer, so a slow job is not stolen from a healthy worker. If the worker dies, renewals stop, the lease runs out, and any other worker picks the event up.

4. **Atomic completion with a fencing check.** To finish, a worker runs one transaction that:
   - updates the event to `succeeded` only if it still owns it (matching worker id and attempt number),
   - inserts the `processed_orders` row (`ON CONFLICT DO NOTHING`),
   - closes the attempt record.

   Because these happen together, there is no state where the work is recorded but the event is not marked complete. A worker that stalled and lost its lease fails the ownership check, so its late write does nothing.

5. **Retries with backoff.** A failed attempt goes back to `pending` with a delay (`1s x 2^(n-1)`, capped at 30s, plus or minus 20% jitter). After `MAX_ATTEMPTS` the event is marked `failed`. A manual retry (`POST /events/:id/retry`) gives a fresh budget by moving a baseline marker, while the attempt counter keeps increasing, so the history stays truthful.

All lease and retry times use Postgres' `now()`, so clock differences between containers do not matter.

## API

| Endpoint | Description |
|---|---|
| `POST /webhooks` | Ingest an event. Returns `202` for new and duplicate deliveries, `400` for malformed bodies |
| `GET /events` | List events (latest first) |
| `GET /events/:id` | One event with its full attempt history |
| `POST /events/:id/retry` | Retry a permanently failed event (`404` unknown, `409` if not failed) |
| `GET /stats` | Counts per state and the number of `processed_orders` rows |
| `GET /health` | Liveness check |

The processor honours `data.simulate`: `ok` (default), `fail_then_succeed:N`, `always_fail`, `slow:N` (N seconds).

## Configuration

Set in `docker-compose.yml`:

| Variable | Compose value | Meaning |
|---|---|---|
| `MAX_ATTEMPTS` | 5 | Attempts per retry budget |
| `LEASE_MS` | 10000 | How long an event stays locked without a heartbeat |
| `HEARTBEAT_MS` | `LEASE_MS / 3` | Lease renewal interval |
| `BACKOFF_BASE_MS` / `BACKOFF_MAX_MS` | 1000 / 30000 | Retry delay: start and cap |
| `WORKER_CONCURRENCY` | 2 | Events processed in parallel inside one worker |
| `POLL_MS` | 500 | How often an idle worker looks for work |

## Tests

16 integration tests, run against a real PostgreSQL because mocks cannot prove locking or transaction behaviour.

| File | What it proves |
|---|---|
| `concurrency.spec.ts` | 50 simultaneous duplicates and 6 racing workers give 1 row. 100 events across 6 workers are each claimed exactly once. A slow event longer than the lease is not stolen from a live worker |
| `recovery.spec.ts` | An abandoned event is recovered by another worker. A crash after the business row exists still leaves 1 row. A stalled worker that lost its lease cannot write. A crash on the last attempt ends in `failed`, not stuck in `processing` |
| `retries.spec.ts` | Retry sequence, stop at the cap, `fail_then_succeed` above the cap, backoff timing, malformed `simulate` fails fast, manual retry keeps attempt numbers increasing |
| `http.spec.ts` | `202` for new and duplicate deliveries, first payload kept, `400` and `404`/`409` cases |

## Project layout

```
backend/
  src/main.ts                 API entry point
  src/worker.ts               worker entry point (no HTTP)
  src/events/                 controller + repository (all the important SQL)
  src/worker/                 claim loop, processor, failure simulation
  src/db/                     schema and startup migration
  test/                       integration tests
frontend/                     Next.js ops dashboard (single page)
scripts/demo.sh               reproducible demo scenarios
docker-compose.yml
```

The core logic is in `backend/src/events/events.repository.ts` (`claim`, `heartbeat`, `complete`, `fail`).

## Technology choices

- **PostgreSQL as the queue, not Redis.** The business write and the "done" marker must commit together. With a separate broker that is not possible without extra machinery (outbox, reconciliation). Cost: polling and a throughput ceiling set by Postgres.
- **Raw SQL with `pg`, no ORM.** The correctness lives in a few precise statements (`SKIP LOCKED`, fenced updates, `xmax = 0`). Plain SQL keeps them visible and reviewable.
- **`zod`** for request validation, **NestJS** to share modules between the API and the headless worker, **jest + supertest** for tests.

## Design decisions

- **Crashed attempts count toward the retry budget** and are recorded as `abandoned`. This stops a poison event that keeps killing workers from looping forever, and keeps the history honest.
- **`attempts` never resets.** A manual retry moves `attempt_base` instead, so attempt numbers stay unique and increasing.
- **Duplicates are defined by `eventId`, not `orderId`.** Two different events for the same order would create two rows.
- **An unknown `simulate` value fails permanently at once**, since retrying cannot fix it.
- **Invalid webhooks return 400 and are not stored.** Anything well formed gets `202`.

## Known limitations

These are the real gaps. I would rather list them than hide them.

- **A hung handler keeps its lease forever.** The heartbeat runs in the same process, so a handler that hangs without crashing is never reclaimed. There is no per-attempt timeout yet.
- **Real external calls could run twice.** Database writes are protected by the fencing check, but if a worker freezes longer than the lease and later wakes up, a real HTTP call it was making could overlap with the new owner's. External calls need `eventId` as an idempotency key.
- **Crashes use up retries.** Several worker crashes on one event can exhaust `MAX_ATTEMPTS` even if the event itself is fine.
- **Recovery is not instant.** A crashed worker's event waits up to `LEASE_MS` (10s) plus one poll before another worker takes it.
- **Polling, not push.** Idle workers poll every 500ms. The claim query combines two conditions with `OR`, which is fine at moderate volume but would need rework for a very large backlog.
- **A flood of duplicates for one `eventId` is serialized** by the row lock. Still correct, just slower for that single key.
- **Schema is created at startup**, not through versioned migrations.
- **No authentication or rate limiting** on the API or dashboard. The dashboard polls every 2s and shows the latest 300 events.
- A `docker stop` gives workers 10s to finish. Longer jobs are recovered through lease expiry, the same as a crash.

## What I would do next

1. **Per-attempt timeout** wired into the abort signal, so a hung handler stops renewing its lease. This closes the biggest gap.
2. **Idempotency keys** (`eventId`) on any real downstream call.
3. **Versioned migrations** (for example `node-pg-migrate`) before the schema ever changes.
4. **Metrics and alerts**: queue depth, age of the oldest pending event, lease reclaims, permanent failures.
5. **`LISTEN/NOTIFY` wake-ups** and archiving of old events, once load justifies it.
6. **Authentication and rate limiting** on the API and dashboard.
