#!/usr/bin/env bash
# Seed the Elasticsearch test node with a small ByteShop cluster:
#   orders             96 documents with a nested list and object fields
#   products-v3        behind the alias `products` (which writes to it) and `search-all`
#   products-v2        an older copy, closed
#   audit              asks for 3 replicas on one node, so it is yellow
#   logs-byteshop-api  a data stream with three backing indices
# and two API keys: one that may do everything, one that may only read `orders`.
#
# Run after `docker compose up -d`. Safe to re-run: it deletes what it made first.
# Needs curl and node (which the repo needs anyway).
set -euo pipefail

URL="${BT_ELASTICSEARCH_URL:-http://localhost:59200}"
AUTH="${BT_ELASTICSEARCH_AUTH:-elastic:bytetable}"

for _ in $(seq 1 90); do
  if curl -fsS -u "$AUTH" "$URL/_cluster/health" >/dev/null 2>&1; then break; fi
  sleep 1
done
if ! curl -fsS -u "$AUTH" "$URL/_cluster/health" >/dev/null 2>&1; then
  echo "Elasticsearch did not answer at $URL. Is the 'bt-elasticsearch' container up?" >&2
  docker ps -a --filter "name=^bt-elasticsearch$" --format '  {{.Names}}: {{.Status}}' >&2 || true
  echo "  An exited container most likely means Docker ran out of memory: give it more, or stop others." >&2
  exit 1
fi

es() { # method path [json]
  curl -fsS -u "$AUTH" -X "$1" "$URL$2" -H 'Content-Type: application/json' ${3:+-d "$3"} >/dev/null
}
gone() { es DELETE "$1" 2>/dev/null || true; }

gone "/_data_stream/logs-byteshop-api"
gone "/_index_template/logs-byteshop"
for index in orders products-v3 products-v2 audit; do gone "/$index"; done

KW='{"type":"keyword"}'
TEXT='{"type":"text","fields":{"keyword":{"type":"keyword","ignore_above":256}}}'
MONEY='{"type":"scaled_float","scaling_factor":100}'

PRODUCTS="{\"properties\":{\"sku\":$KW,\"name\":{\"type\":\"text\",\"analyzer\":\"english\",\"fields\":{\"keyword\":$KW}},\"description\":{\"type\":\"text\",\"analyzer\":\"english\"},\"category\":$KW,\"price\":$MONEY,\"stock\":{\"type\":\"integer\"},\"in_stock\":{\"type\":\"boolean\"},\"tags\":$KW,\"created_at\":{\"type\":\"date\"}}}"
ONE='"settings":{"number_of_shards":1,"number_of_replicas":0}'

es PUT /orders "{\"settings\":{\"number_of_shards\":3,\"number_of_replicas\":0},\"aliases\":{\"search-all\":{}},\"mappings\":{\"properties\":{\"order_id\":{\"type\":\"long\"},\"status\":$KW,\"customer\":{\"properties\":{\"name\":$TEXT,\"email\":$KW}},\"shipping\":{\"properties\":{\"country\":$KW,\"method\":$KW}},\"items\":{\"type\":\"nested\",\"properties\":{\"sku\":$KW,\"name\":$TEXT,\"qty\":{\"type\":\"integer\"},\"price\":$MONEY}},\"total\":$MONEY,\"paid\":{\"type\":\"boolean\"},\"created_at\":{\"type\":\"date\"}}}}"
es PUT /products-v3 "{$ONE,\"aliases\":{\"products\":{\"is_write_index\":true},\"search-all\":{}},\"mappings\":$PRODUCTS}"
es PUT /products-v2 "{$ONE,\"mappings\":$PRODUCTS}"
es PUT /audit "{\"settings\":{\"number_of_shards\":1,\"number_of_replicas\":3},\"mappings\":{\"properties\":{\"@timestamp\":{\"type\":\"date\"},\"actor\":$KW,\"action\":$KW,\"ip\":{\"type\":\"ip\"},\"ok\":{\"type\":\"boolean\"}}}}"
es PUT /_index_template/logs-byteshop "{\"index_patterns\":[\"logs-byteshop-*\"],\"priority\":200,\"data_stream\":{},\"template\":{\"settings\":{\"number_of_replicas\":0},\"mappings\":{\"properties\":{\"@timestamp\":{\"type\":\"date\"},\"level\":$KW,\"message\":{\"type\":\"text\"},\"service\":$KW,\"http\":{\"properties\":{\"path\":$KW,\"status\":{\"type\":\"short\"}}},\"duration_ms\":{\"type\":\"integer\"}}}}}"

bulk() { # reads _bulk lines
  curl -fsS -u "$AUTH" -X POST "$URL/_bulk?refresh=true" -H 'Content-Type: application/x-ndjson' --data-binary @- |
    grep -q '"errors":false' || { echo "seed-elasticsearch: a document was refused" >&2; exit 1; }
}

# The same documents every time, ending now.
documents() { # orders | products | audit | logs
  node -e '
    let seed = 11;
    const random = () => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 8) / 16777216;
    const int = (a, b) => a + Math.floor(random() * (b - a + 1));
    const pick = (l) => l[int(0, l.length - 1)];
    const H = 3600e3, now = Date.now(), iso = (t) => new Date(t).toISOString().replace(/\.\d+Z$/, "Z");
    const put = (index, id, source) =>
      console.log(JSON.stringify({ index: { _index: index, _id: id } }) + "\n" + JSON.stringify(source));
    const goods = [["Mechanical Keyboard 87", "Keyboards", 129.9], ["Low Profile Wireless Keyboard", "Keyboards", 89.5], ["Ergonomic Split Keyboard", "Keyboards", 219], ["27 inch 4K Monitor", "Monitors", 399], ["34 inch Ultrawide Monitor", "Monitors", 549], ["Wireless Mouse", "Mice", 39], ["USB-C Dock 11-in-1", "Docks", 119], ["Noise Cancelling Headphones", "Audio", 279], ["4K Webcam", "Cameras", 149], ["Laptop Stand", "Accessories", 34]];
    const people = [["Amira Haddad", "DE"], ["Jonas Weber", "DE"], ["Sofia Rossi", "IT"], ["Liam Murphy", "IE"], ["Elena Petrova", "BG"]];
    const make = {
      products: () => ["products-v3", "products-v2"].forEach((index) => goods.forEach(([name, category, price], i) => {
        const stock = i % 4 === 3 ? 0 : int(4, 240);
        put(index, "p-" + (1001 + i), { sku: "SKU-" + (1001 + i), name, description: name + " for a tidy desk.", category, price, stock, in_stock: stock > 0, tags: [category.toLowerCase(), "office"], created_at: iso(now - int(20, 700) * 24 * H) });
      })),
      orders: () => { for (let i = 0; i < 96; i++) {
        const [name, country] = pick(people);
        const items = Array.from({ length: int(1, 3) }, () => { const k = int(0, goods.length - 1); return { sku: "SKU-" + (1001 + k), name: goods[k][0], qty: int(1, 3), price: goods[k][2] }; });
        put("orders", "o-" + (20481 + i), { order_id: 20481 + i, status: pick(["delivered", "delivered", "shipped", "pending", "cancelled"]), customer: { name, email: name.toLowerCase().replace(" ", ".") + "@example.com" }, shipping: { country, method: pick(["standard", "express", "pickup"]) }, items, total: Math.round(items.reduce((a, x) => a + x.qty * x.price, 0) * 100) / 100, paid: random() > 0.1, created_at: iso(now - int(1, 720) * H) });
      } },
      audit: () => { for (let i = 0; i < 28; i++) put("audit", "a-" + (700 + i), { "@timestamp": iso(now - int(1, 480) * H), actor: pick(people)[0].split(" ")[0].toLowerCase(), action: pick(["login", "export", "role.change"]), ip: "10.0." + int(0, 9) + "." + int(2, 250), ok: random() > 0.1 }); },
      logs: () => { const day = Number(process.argv[2]); seed += day; for (let i = 0; i < 80; i++) {
        const level = pick(["info", "info", "info", "warn", "error"]);
        console.log(JSON.stringify({ create: { _index: "logs-byteshop-api" } }) + "\n" + JSON.stringify({ "@timestamp": iso(now - (day * 24 + int(0, 23)) * H - int(0, 3599) * 1000), level, message: level === "error" ? "upstream timed out" : "request completed", service: pick(["api", "worker"]), http: { path: pick(["/api/products", "/api/cart", "/healthz"]), status: level === "error" ? 504 : 200 }, duration_ms: int(4, 3200) }));
      } },
    };
    make[process.argv[1]]();
  ' "$@"
}

documents products | bulk
documents orders | bulk
documents audit | bulk
documents logs 2 | bulk
es POST /logs-byteshop-api/_rollover
documents logs 1 | bulk
es POST /logs-byteshop-api/_rollover
documents logs 0 | bulk
es POST /products-v2/_close

key() { # name role_descriptors
  curl -fsS -u "$AUTH" -X POST "$URL/_security/api_key" -H 'Content-Type: application/json' \
    -d "{\"name\":\"$1\",\"role_descriptors\":$2}" | sed -E 's/.*"encoded":"([^"]+)".*/\1/'
}
echo "Elasticsearch seeded at $URL ($AUTH)."
echo "  API key, everything:        $(key bytetable-all '{}')"
echo "  API key, reads orders only: $(key bytetable-reader '{"r":{"cluster":["monitor"],"indices":[{"names":["orders"],"privileges":["read","view_index_metadata"]}]}}')"
