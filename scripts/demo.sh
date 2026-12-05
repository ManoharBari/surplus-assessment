#!/usr/bin/env bash
# Demonstration scenarios. Usage: ./scripts/demo.sh <duplicate|flaky|permanent|parallel|crash|burst|retry|all>
# Requires: docker compose up (running), curl. Uses `docker compose exec postgres psql` for evidence.
set -uo pipefail
API=${API:-http://localhost:3000}
cd "$(dirname "$0")/.."
sql() { docker compose exec -T postgres psql -U postgres -d webhooks -P pager=off -c "$1"; }
post() { curl -s -o /dev/null -w '%{http_code} ' -X POST "$API/webhooks" -H 'content-type: application/json' -d "$1"; }
evt() { # id [simulate]
  if [ -n "${2:-}" ]; then echo "{\"eventId\":\"$1\",\"type\":\"order.created\",\"data\":{\"orderId\":\"ORD-$1\",\"customerId\":\"CUS-42\",\"simulate\":\"$2\"}}"
  else echo "{\"eventId\":\"$1\",\"type\":\"order.created\",\"data\":{\"orderId\":\"ORD-$1\",\"customerId\":\"CUS-42\"}}"; fi
}
wait_terminal() { # pattern timeout
  for _ in $(seq 1 "${2:-60}"); do
    n=$(docker compose exec -T postgres psql -U postgres -d webhooks -Atc "select count(*) from events where event_id like '$1' and status in ('pending','processing')")
    [ "$n" = "0" ] && return 0; sleep 1
  done; echo "!! timed out waiting for $1"; return 1
}
RUN=${RUN:-$(date +%s)}

duplicate() {
  echo "### Duplicate: same eventId x30, simultaneously (+ a conflicting payload)"
  for i in $(seq 1 30); do post "$(evt dup-$RUN)" & done
  post "{\"eventId\":\"dup-$RUN\",\"type\":\"order.created\",\"data\":{\"orderId\":\"ORD-DIFFERENT\"}}" & wait; echo
  wait_terminal "dup-$RUN" 30
  sql "select event_id, status, attempts, delivery_count, conflicting_deliveries from events where event_id='dup-$RUN'"
  sql "select * from processed_orders where event_id='dup-$RUN'"
}
flaky() {
  echo "### Temporary failure: fail_then_succeed:2"; post "$(evt flaky-$RUN fail_then_succeed:2)"; echo
  wait_terminal "flaky-$RUN" 30
  sql "select attempt_number, worker_id, result, error from event_attempts where event_id='flaky-$RUN' order by 1"
  sql "select count(*) as processed_rows from processed_orders where event_id='flaky-$RUN'"
}
permanent() {
  echo "### Permanent failure: always_fail (MAX_ATTEMPTS from compose, default 5)"; post "$(evt bad-$RUN always_fail)"; echo
  wait_terminal "bad-$RUN" 60
  sql "select event_id, status, attempts, last_error from events where event_id='bad-$RUN'"
  sql "select attempt_number, worker_id, started_at::time(2), result from event_attempts where event_id='bad-$RUN' order by 1"
  sql "select count(*) as processed_rows from processed_orders where event_id='bad-$RUN'"
}
retry() {
  echo "### Manual retry of the permanently failed event from 'permanent'"
  curl -s -X POST "$API/events/bad-$RUN/retry"; echo
  wait_terminal "bad-$RUN" 60
  sql "select attempt_number, result from event_attempts where event_id='bad-$RUN' order by 1"
}
parallel() {
  echo "### Parallel: 8 x slow:6 -> expect overlapping started_at across different workers"
  for i in $(seq 1 8); do post "$(evt par-$RUN-$i slow:6)"; done; echo
  wait_terminal "par-$RUN-%" 90
  sql "select worker_id, count(*) as events, min(started_at)::time(1) as first_start, max(finished_at)::time(1) as last_finish from event_attempts where event_id like 'par-$RUN-%' group by 1 order by 1"
  sql "select count(*) as processed_rows from processed_orders where event_id like 'par-$RUN-%'"
}
crash() {
  echo "### Crash: slow:25 events (> LEASE_MS=10s, so heartbeats matter), then docker kill the busiest worker"
  for i in 1 2 3 4; do post "$(evt crash-$RUN-$i slow:25)"; done; echo
  sleep 4
  sql "select event_id, locked_by from events where event_id like 'crash-$RUN-%' and status='processing' order by 1"
  victim=$(docker compose exec -T postgres psql -U postgres -d webhooks -Atc "select locked_by from events where event_id like 'crash-$RUN-%' and status='processing' group by 1 order by count(*) desc limit 1")
  echo ">>> docker kill $victim"; docker kill "$(docker compose ps -q "$victim")" >/dev/null
  wait_terminal "crash-$RUN-%" 120
  sql "select event_id, attempt_number, worker_id, result, left(coalesce(error,''),45) as error from event_attempts where event_id like 'crash-$RUN-%' order by 1,2"
  sql "select event_id, count(*) as rows from processed_orders where event_id like 'crash-$RUN-%' group by 1 order by 1"
  echo ">>> restarting $victim"; docker compose up -d "$victim" >/dev/null 2>&1
}
burst() {
  echo "### Burst: 500 events at once (mixed: ok / fail_then_succeed:1 / slow:1 / always_fail)"
  seq 1 500 | xargs -P 100 -I{} bash -c '
    i={}; case $((i % 10)) in
      0) s=fail_then_succeed:1;; 1) s=slow:1;; 2) s=always_fail;; *) s=ok;; esac
    curl -s -o /dev/null -w "%{http_code}\n" -X POST '"$API"'/webhooks -H "content-type: application/json" \
      -d "{\"eventId\":\"burst-'"$RUN"'-$i\",\"type\":\"order.created\",\"data\":{\"orderId\":\"ORD-b$i\",\"simulate\":\"$s\"}}"' | sort | uniq -c
  echo "API still responsive:"; curl -s -o /dev/null -w "GET /stats -> %{http_code} in %{time_total}s\n" "$API/stats"
  wait_terminal "burst-$RUN-%" 180
  sql "select status, count(*) from events where event_id like 'burst-$RUN-%' group by 1 order by 1"
  sql "select count(*) as processed_rows, count(distinct event_id) as distinct_events from processed_orders where event_id like 'burst-$RUN-%'"
}

case "${1:-all}" in
  duplicate|flaky|permanent|retry|parallel|crash|burst) "$1" ;;
  all) duplicate; flaky; permanent; retry; parallel; crash; burst ;;
  *) echo "unknown scenario"; exit 1 ;;
esac
