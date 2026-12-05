Quick manual commands (API on :3000)

# duplicate x simultaneous
for i in $(seq 1 30); do curl -s -X POST localhost:3000/webhooks -H 'content-type: application/json' \
  -d '{"eventId":"evt_123","type":"order.created","data":{"orderId":"ORD-1001","customerId":"CUS-42"}}' & done; wait
docker compose exec postgres psql -U postgres -d webhooks -c "select * from processed_orders"

# the four simulate values
-d '{"eventId":"a","type":"order.created","data":{"orderId":"O-a","simulate":"ok"}}'
-d '{"eventId":"b","type":"order.created","data":{"orderId":"O-b","simulate":"fail_then_succeed:2"}}'
-d '{"eventId":"c","type":"order.created","data":{"orderId":"O-c","simulate":"always_fail"}}'
-d '{"eventId":"d","type":"order.created","data":{"orderId":"O-d","simulate":"slow:20"}}'

# crash by hand: find the worker holding "d", kill it
docker compose exec postgres psql -U postgres -d webhooks -c "select event_id, locked_by from events where status='processing'"
docker kill $(docker compose ps -q worker-1)

# manual retry of a failed event
curl -X POST localhost:3000/events/c/retry
