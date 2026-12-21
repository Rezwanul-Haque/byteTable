#!/usr/bin/env bash
# Seed the Consul test agent with a small ByteShop datacenter:
#   key-value — config folders, feature flags, a 36-line JSON config and a
#               near-copy to compare it with, a YAML and an HCL value, a secret,
#               an empty folder, and a key held as a lock
#   catalog   — three services (one with a failing check) on the agent's node
#   mesh      — intentions, including a wildcard deny
#   sessions  — one session holding the lock key
#
# Run after `docker compose up -d`. Consul has no auto-init dir, so this is
# manual. Safe to re-run: it deletes the folders it manages first.
set -euo pipefail

URL="${BT_CONSUL_URL:-http://localhost:58500}"

# Wait for a leader: a dev agent answers before it has elected itself.
for _ in $(seq 1 30); do
  if curl -fsS "$URL/v1/status/leader" 2>/dev/null | grep -q ':'; then break; fi
  sleep 1
done

put() { curl -fsS -X PUT --data-binary "$2" "$URL/v1/kv/$1" >/dev/null; }

for folder in byteshop platform service; do
  curl -fsS -X DELETE "$URL/v1/kv/$folder/?recurse" >/dev/null
done

NOTIFICATIONS='{
  "notificationservice": {
    "name": "Notification Service",
    "port": "9400",
    "alloworigins": "*",
    "loglevel": "debug",
    "logrequestbody": true,
    "logresponsebody": false,
    "httpreadtimeout": 60,
    "httpwritetimeout": 60,
    "httpidleconntimeoutsec": 10,
    "httpmaxidleconnsperhost": 10,
    "batchmaxsize": 100,
    "env": "dev",
    "retrybackoffsec": [
      20,
      30,
      50
    ],
    "email": {
      "provider": "smtp",
      "host": "smtp.internal",
      "port": 587,
      "from": "orders@byteshop.dev",
      "maxattempts": 5
    },
    "push": {
      "queuename": "byteshop:push",
      "retryintervalsec": 60,
      "inprocessworker": false
    }
  },
  "worker": {
    "port": "9401"
  }
}'

put byteshop/checkout/config/timeout_ms 8000
put byteshop/checkout/config/retry '{"attempts": 3, "backoff_ms": [200, 800, 2000]}'
put byteshop/checkout/feature/one_click true
put byteshop/payments/config/provider stripe
put byteshop/payments/secret/api_key sk_test_not_a_real_key
put byteshop/notifications/config "$NOTIFICATIONS"
put byteshop/notifications/config_canary "${NOTIFICATIONS/\"loglevel\": \"debug\"/\"loglevel\": \"info\"}"
put byteshop/web/config/cdn_base https://cdn.byteshop.dev
put byteshop/web/config/proxy $'listen: 8080\nupstreams:\n  - name: api\n    weight: 3\n  - name: web\n    weight: 1\ntimeouts:\n  read: 30s\n  write: 30s'
put byteshop/web/config/limits $'service "web" {\n  max_connections = 512\n  tags = [\n    "storefront",\n    "http"\n  ]\n}'
put byteshop/web/feature/dark_mode true
put byteshop/web/feature/new_nav false
put byteshop/drafts/ ''
put platform/rate_limits/anonymous 60
put platform/rate_limits/authenticated 600
put platform/maintenance/window 'Sun 02:00-04:00 UTC'
put platform/tls/min_version TLSv1.3

# Services, registered on the agent. `notifications` points its check at a
# closed port so there is a failing check to look at.
register() { curl -fsS -X PUT --data-binary "$1" "$URL/v1/agent/service/register?replace-existing-checks=true" >/dev/null; }
register '{"Name":"web","ID":"web-1","Port":8080,"Tags":["storefront","http"],"Check":{"Name":"web alive","TTL":"24h","Status":"passing"}}'
register '{"Name":"checkout","ID":"checkout-1","Port":9100,"Tags":["v2","http"],"Check":{"Name":"checkout alive","TTL":"24h","Status":"warning"}}'
register '{"Name":"notifications","ID":"notifications-1","Port":9400,"Tags":["worker"],"Check":{"Name":"notifications port","TCP":"127.0.0.1:9","Interval":"10s","Timeout":"1s"}}'

# Intentions (the dev agent has the mesh on).
# `*` is the wildcard source; it goes in the URL escaped.
intend() { curl -fsS -X PUT --data-binary "{\"Action\":\"$3\",\"Description\":\"$4\"}" "$URL/v1/connect/intentions/exact?source=${1/\*/%2A}&destination=$2" >/dev/null; }
intend web checkout allow 'Storefront to checkout'
intend checkout notifications allow 'Order confirmation'
intend '*' notifications deny 'Only checkout may send notifications'

# A session holding a key as a lock, the way leader election does it. Sessions
# from an earlier run are destroyed first, so a re-run leaves exactly one.
uuids() { grep -oE '[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}' || true; }
for id in $(curl -fsS "$URL/v1/session/list" | uuids); do
  curl -fsS -X PUT "$URL/v1/session/destroy/$id" >/dev/null
done
SESSION=$(curl -fsS -X PUT --data-binary '{"Name":"checkout-leader","TTL":"86400s","Behavior":"release"}' "$URL/v1/session/create" | uuids | head -1)
curl -fsS -X PUT --data-binary 'checkout-1' "$URL/v1/kv/service/checkout/leader?acquire=$SESSION" >/dev/null

echo "Consul seeded at $URL: $(curl -fsS "$URL/v1/kv/?keys" | grep -c '"') keys, 3 services, 3 intentions, 1 lock."
