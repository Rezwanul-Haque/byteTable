# ByteTable test fixtures

Throwaway databases for exercising all engines. **Test data only — never production.**

## Bring it up

```sh
make db-up      # everything below, seeded — the usual way
make db-down    # stop + wipe both compose projects
```

By hand, if you want only some of it:

```sh
cd test-fixtures
docker compose up -d        # Postgres + MySQL + SQL Server + Redis + DynamoDB + MongoDB + Cassandra + ClickHouse + Typesense + Consul + MinIO + S3 + Elasticsearch (Postgres/MySQL/MongoDB/ClickHouse auto-seed on first init)
./seed/seed-redis.sh        # seed Redis (no auto-init dir for Redis)
./seed/seed-dynamo.sh       # seed DynamoDB (creates tables + items)
./seed/seed-cassandra.sh    # seed Cassandra (waits for the node, ~30–60s)
./seed/seed-typesense.sh    # seed Typesense (collections, curation, a search-only key)
./seed/seed-consul.sh       # seed Consul (keys, services, intentions, a lock)
./seed/seed-minio.sh        # seed MinIO (five buckets, versions, unfinished uploads, a read-only key)
./seed/seed-s3.sh           # seed the S3 stand-in (four buckets in three regions, Glacier classes)
./seed/seed-elasticsearch.sh  # seed Elasticsearch (indices, a data stream, two API keys)
./seed/seed-mssql.sh        # seed SQL Server (waits for it, ~30–60s)
docker compose down -v      # stop + wipe volumes (next `up` re-seeds)

# The Redis Cluster rig is a second compose project — see its section below.
docker compose -p bytetable-rediscluster -f docker-compose.redis-cluster.yml up -d
./seed/seed-redis-cluster.sh
```

Ports are offset (5**5432**/3**3306**/1**1433**/6**3790**) so they won't collide with any local Postgres/MySQL/SQL Server/Redis. DynamoDB Local keeps the standard **8000**, MongoDB the standard **27017**, Cassandra the standard **9042**, and Typesense the standard **8108** so the connect modal's defaults work as-is.

## Credentials — add these in ByteTable's "New connection" modal (TLS: disable)

### PostgreSQL

| field    | value       |
| -------- | ----------- |
| Host     | `localhost` |
| Port     | `55432`     |
| Database | `byteshop`  |
| User     | `postgres`  |
| Password | `bytetable` |

### MySQL

| field    | value       |
| -------- | ----------- |
| Host     | `127.0.0.1` |
| Port     | `33306`     |
| Database | `byteshop`  |
| User     | `root`      |
| Password | `bytetable` |

### MS SQL Server

Run `./seed/seed-mssql.sh` once after `up` (SQL Server takes ~30–60s to accept connections; re-running drops + recreates everything).

| field    | value          |
| -------- | -------------- |
| Host     | `localhost`    |
| Port     | `11433`        |
| Database | `byteshop`     |
| User     | `sa`           |
| Password | `ByteTable1!`  |

> SQL Server enforces a strong SA password, so it isn't `bytetable` like the others. Uses the arm64-native `azure-sql-edge` image (`mssql/server:2022` segfaults under qemu on Apple Silicon).

### Redis

| field    | value                       |
| -------- | --------------------------- |
| Host     | `127.0.0.1`                 |
| Port     | `63790`                     |
| DB index | `0`                         |
| ACL user | _(leave blank → `default`)_ |
| Password | `bytetable`                 |

### Redis Cluster (M36)

A real 3-master + 3-replica cluster over the 16384 hash slots. `make db-up` starts and seeds it along with everything else, and `make db-down` wipes it. It lives in its own compose file + project name (`bytetable-rediscluster`) rather than as six more services in `docker-compose.yml`, so it can also be run on its own:

```sh
make redis-cluster-up      # just the cluster: up + form + seed
make redis-cluster-down    # just the cluster: stop + wipe

# or, by hand:
docker compose -p bytetable-rediscluster -f docker-compose.redis-cluster.yml up -d
./seed/seed-redis-cluster.sh
```

| field    | value                                    |
| -------- | ---------------------------------------- |
| Host     | `127.0.0.1`                              |
| Port     | `7001` _(or 7002…7006 — any node works)_ |
| DB index | `0` _(cluster mode has only db0)_        |
| ACL user | _(leave blank → `default`)_              |
| Password | `bytetable`                              |

Same credentials as the standalone Redis above: the rig sets `--requirepass bytetable` (and `--masterauth bytetable`, so replicas can authenticate to their masters) with no ACL file, so `default` is the only user.

ByteTable detects cluster mode from the server's own `redis_mode:cluster` — there is no toggle. The workspace then opens on the **Cluster** dashboard, the sidebar's db switcher is replaced by a locked `cluster keyspace` chip, and the status bar reports `cluster · 3 shards · 6 nodes`.

The seed makes the cluster views worth looking at: keys spread across all three shards, a `{user:5521}` hash-tag family that all lands on slot 4403 (so the key resolver can show a legal multi-key `MGET` next to a `CROSSSLOT` error), and 400 keys under a deliberately hot `{tenant:acme}` tag so the health panel's "key distribution is uneven" warning has something real to fire on.

> All six nodes share one Docker network namespace (owned by `bt-rc-net`), which is what lets them announce `127.0.0.1:700N` — an address that is correct both for gossip between the nodes and for the host dialling in. Announcing container IPs would break the host; announcing loopback from separate namespaces would break gossip.

**To exercise the failure warnings:** `docker pause bt-rc-6` — it has the shortest `cluster-node-timeout`, so it is flagged `PFAIL` first and its shard shows "no healthy replica". `docker unpause bt-rc-6` restores it.

### DynamoDB (Local)

New connection → **DynamoDB** → **Local endpoint**:

| field        | value                              |
| ------------ | ---------------------------------- |
| Endpoint URL | `http://localhost:8000`            |
| Region       | `eu-central-1` _(label only)_      |
| Credentials  | _(any — DynamoDB Local ignores them)_ |

Run `./seed/seed-dynamo.sh` once after `up` (re-running it drops + recreates the tables).

### MongoDB

No auth — use either connect mode (no password):

**Host / port:**

| field    | value       |
| -------- | ----------- |
| Host     | `localhost` |
| Port     | `27017`     |
| Database | `byteshop`  |
| User     | _(blank)_   |
| Password | _(blank)_   |

**Connection string:** `mongodb://localhost:27017`

Auto-seeds on first init (like the SQL engines) — no manual step.

### Cassandra

New connection → **Cassandra**:

| field            | value         |
| ---------------- | ------------- |
| Contact points   | `127.0.0.1`   |
| Port             | `9042`        |
| Keyspace         | `byteshop` _(optional)_ |
| Local datacenter | `dc1` _(optional — matches the container's DC)_ |
| User / Password  | _(blank — no auth)_ |
| TLS              | `disable`     |

Run `./seed/seed-cassandra.sh` once after `up` (the node takes ~30–60s to accept CQL; re-running drops + recreates the keyspaces).

### ClickHouse

New connection → **ClickHouse**. Columnar OLAP over the HTTP port (8123); native TCP
9000 is offset to 19000. Auto-seeds on first init (like the SQL engines) — no manual step.

| field    | value       |
| -------- | ----------- |
| Host     | `localhost` |
| Port     | `8123`      |
| Database | `default`   |
| User     | `default`   |
| Password | `bytetable` |

> The e-commerce tables live in `default`; the analytics dataset (with a view, a
> SummingMergeTree materialized view, a SQL UDF, and a data-skipping index) lives in the
> `analytics` database. `system` is ClickHouse's built-in catalog.

### Consul

New connection → **Consul**. A key-value store beside a service catalog, reached over
its HTTP API: there is no database, user or password.

| Field      | Value       |
| ---------- | ----------- |
| Protocol   | `http`      |
| Host       | `localhost` |
| Port       | `58500`     |
| Datacenter | leave empty |
| ACL token  | leave empty |

The fixture is one dev-mode agent (datacenter `dc1`, ACLs off, mesh on). It keeps
nothing on disk, so run `./seed/seed-consul.sh` after every `up`. The port is offset
from the standard 8500 so it does not collide with a Consul you already run.

The live tests need only the URL:

```sh
BYTETABLE_TEST_CONSUL_URL='http://localhost:58500' \
  cargo test --test consul_integration
```

### MinIO

New connection → **MinIO**. Object storage over the S3 API.

| Field            | Value              |
| ---------------- | ------------------ |
| Protocol         | http               |
| Host / Port      | `localhost:59000`  |
| Access key       | `bytetable`        |
| Secret key       | `bytetable-secret` |
| Bucket addresses | Path style         |

A second key, `reader` / `reader-secret`, may read every bucket and change nothing. Port
59001 is the web console; connecting to it shows the "this is the web console" message.
MinIO clears unfinished uploads by itself after a day, so re-run `./seed/seed-minio.sh`
to get them back.

```sh
cd src-tauri
BYTETABLE_TEST_MINIO_URL='http://localhost:59000' BYTETABLE_TEST_MINIO_READER=reader \
  cargo test --test minio_integration
```

### Amazon S3

New connection → **Amazon S3**. The fixture is Moto, a stand-in for AWS that keeps everything
in memory, so re-run `./seed/seed-s3.sh` after a restart.

| Field           | Value                    |
| --------------- | ------------------------ |
| Home region     | `eu-central-1`           |
| Credentials     | Access keys              |
| Access key ID   | `bytetable`              |
| Secret          | `bytetable-secret`       |
| Custom endpoint | `http://localhost:55100` |

Moto finishes every restore at once, and its data cannot expire, so "Restore in progress" is
only seen against AWS.

```sh
cd src-tauri
BYTETABLE_TEST_S3_URL='http://localhost:55100' cargo test --test s3_integration
```

### Cloudflare R2

There is no local stand-in for R2. To test against a real account, make an **Admin Read &
Write** API token in Cloudflare (R2 → Manage API tokens). The suite makes one bucket and
removes it.

```sh
cd src-tauri
BYTETABLE_TEST_R2_ACCOUNT=… BYTETABLE_TEST_R2_KEY=… BYTETABLE_TEST_R2_SECRET=… \
  cargo test --test r2_integration
```

### Typesense

New connection → **Typesense**. A search engine, not a table store: collections replace
databases and there is no user or password — a single API key authenticates every request.

The fixture is a **real 3-node raft cluster** (one leader, two followers) on ports
8108/8118/8128, so the dashboard's leader/follower column is genuinely exercisable —
connect to 8118 instead and the same workspace reports a follower.

| field              | value                            |
| ------------------ | -------------------------------- |
| Protocol           | `http`                           |
| Host               | `localhost`                      |
| Port               | `8108`                           |
| Default collection | `products`                       |
| Other nodes        | `localhost:8118, localhost:8128` |
| API key            | `bytetable`                      |

> **Other nodes** is not optional decoration: Typesense has no cluster-membership
> endpoint, so a client can only display the peers it is configured with (its own
> clients take the same list). Leave it blank and the node table shows one row — which
> is correct, just not the whole cluster.

Analytics is switched on (`--enable-search-analytics`, flushing every 10s) and the seed
creates the `popular_queries` / `nohits_queries` rules plus their destination collections,
then sends real traffic — so the dashboard's analytics panel has genuine data rather than
an empty state. `product_queries` and `product_no_hits` appear in the sidebar because they
are ordinary collections; that is where Typesense writes the aggregated counts.

Run `./seed/seed-typesense.sh` once after `up`. It prints a **search-only key** as well —
reconnect with that key instead to exercise the degraded views (the schema, curation and
API-key tabs then show "an admin key is required", and the sidebar can only show the one
configured collection, because a scoped key's allowed collections cannot be read back).

> The fixture pins Typesense **29**, where synonyms and curation still live under
> `/collections/{c}/synonyms` and `/overrides`. v30 moved them to top-level `/synonym_sets`
> and `/curation_sets`; the adapter detects the version and speaks either dialect, so bump
> the image to test the other path.

### Elasticsearch

New connection → **Elasticsearch**: protocol **http**, host `localhost`, port **59200**, sign in
with user `elastic` and password `bytetable`, or with one of the two API keys
`./seed/seed-elasticsearch.sh` prints. The reader key may only read `orders`: counts are blank and
each change it tries is turned off with the privilege it needs.

To try https with a private CA, start a second node with the image's own defaults and point the
form's CA certificate at the file:

```sh
docker run -d --name bt-es-tls -p 59243:9200 -e discovery.type=single-node \
  -e ELASTIC_PASSWORD=bytetable -e ES_JAVA_OPTS="-Xms512m -Xmx512m" \
  docker.elastic.co/elasticsearch/elasticsearch:8.15.1
docker cp bt-es-tls:/usr/share/elasticsearch/config/certs/http_ca.crt .
```

### SQLite

Use **"Open SQLite file…"** → `test-fixtures/byteshop.db` (committed in this folder).

## What's seeded

- **SQL engines** (Postgres/MySQL/SQLite): an e-commerce schema — `users` ← `orders` ← `order_items` → `products`, plus a unique index, FKs (for FK-hop + structure view), booleans, a `numeric`/`REAL` price column (for column insights). Postgres also has an `analytics` schema (for the schema switcher).
- **SQL Server** (M21): the same e-commerce model across three schemas — `dbo` (`users` ← `orders` ← `order_items` → `products`), `sales` (`invoices` → `orders`), `audit` (`events` → `users`) — with `IDENTITY` pks, `BIT` booleans, `DECIMAL`/`MONEY`, `UNIQUEIDENTIFIER` + `VARBINARY` (`accounts`/`documents`, for binary cells + the JSON viewer), and the full object set: `active_users` (view), `order_totals` (**indexed view** = the "matview" section), `user_order_count` (function), `deactivate_user` (procedure), `orders_touch` (trigger). Exercises bracket-quoted T-SQL DDL, the schema switcher, cross-schema FK-hop, staged ALTER, insights, and the sqlcmd terminal.
- **Redis** (db0, 8 keys, one of every type): `user:1:name` (string), `config:json` (JSON string), `user:1` (hash), `queue:emails` (list), `tags:user:1` (set), `leaderboard:sales` (zset), `events:log` (stream), `session:abc` (string with a 3600s TTL).
- **DynamoDB** (M17): `ShopApp` — the **single-table design** (PK + SK + `GSI1`, on-demand): heterogeneous `USER` profiles, `ORDER`s sharing each user's partition (item collections), and `PRODUCT`s with `L`/`N`/`M` attributes. Plus `Sessions` (partition-only, a `byUser` GSI, provisioned 5/5, a `ttl` TimeToLive attr) and `EventLog` (PK + SK with a `byType` GSI). Exercises the dashboard, scan/query (base table + GSI sort-key ops), item editor, schema map, and export/import.
- **MongoDB** (M18): two databases — `byteshop` (`users` 24, `products` 12, `orders` 30, `reviews` 26) and `analytics` (`events` 40, `sessions` 18). Real `ObjectId`/`ISODate` values with referential integrity (`orders.userId`/`items.productId`, `reviews`/`events`/`sessions` → users/products) for the schema-map edges; secondary + unique + sparse indexes; a `$jsonSchema` validator on `byteshop.products`. Exercises the dashboard, Find (filter/projection/sort, IXSCAN vs COLLSCAN explain), aggregation pipeline (incl. `$lookup`), document editor + validation, inferred-schema/Structure, mongosh, schema map, and export/import.
- **ClickHouse** (M25): the ByteShop e-commerce model adapted to columnar OLAP — no PK/FK, every table a `MergeTree` with an `ORDER BY` sort key. `default` holds the shared tables (`users`/`orders`/`products`/`order_items`, plus `accounts`/`documents` with `UUID` + JSON-in-`String`); `analytics` holds the analytics dataset (`events`, partitioned `PARTITION BY toYYYYMM(ts)` with a `set` **data-skipping index** on `kind`) and the full object set — `active_users` (view), `orders_by_day` (**SummingMergeTree materialized view**), `line_total` (SQL UDF function). Exercises ENGINE + ORDER BY + PARTITION BY DDL, `Nullable(...)` wrapping, secondary indexes as `ALTER TABLE … ADD INDEX`, the schema switcher (`default`/`analytics`/`system`), and the `clickhouse-client` terminal.
- **Consul**: the **ByteShop datacenter** `dc1` — key-value folders `byteshop/` (per-service `config/` and `feature/` keys, a 36-line JSON `notifications/config` with a near-copy `config_canary` to compare it with, a YAML `web/config/proxy` and an HCL `web/config/limits`, a secret under `payments/secret/`, and an empty `drafts/` folder kept by a marker key), `platform/` and `service/` (where `service/checkout/leader` is held as a lock by a session). Three services (`web` passing, `checkout` warning, `notifications` critical), three intentions including a wildcard deny, and one session.
- **MinIO**: five buckets, one per case — `byteshop-media` (public; pictures, SVG, text), `byteshop-backups` (object lock and versioning, earlier versions of `postgres/latest.json`, and a deleted object to bring back), `byteshop-exports` (CSV and JSON previews, a clean-up rule on `orders/`), `byteshop-logs` (deep folders, near its size limit) and `tmp-uploads` (empty, with two unfinished uploads).
- **Amazon S3**: four buckets in three regions — `byteshop-assets-prod` (versioned, Infrequent Access, a rule that moves), `byteshop-static-site` (no Block public access, public), `byteshop-archive` (object lock and every Glacier class, one object restored) and `byteshop-data-lake` (Intelligent-Tiering, an unfinished upload).
- **Elasticsearch**: `orders` (96 documents with a nested `items` list), `products-v3` behind the aliases `products` and `search-all`, `products-v2` (closed), `audit` (asks for 3 replicas on one node, so the cluster is yellow) and the data stream `logs-byteshop-api` with three backing indices, the newest covering the last 24 hours.
- **Typesense** (M30): the **ByteShop search cluster**, running as a real 3-node raft cluster with search analytics enabled — `products` (28 docs, faceted on `brand`/`categories`/`price`/`rating`/`in_stock`), `articles` (12 docs with a `body` snippet field, so highlighting and the title/snippet split are exercised) and `users` (16 docs). Plus everything the harder states need: a multi-way **synonym** set (`keyboard`/`keeb`/`kbd`, so the x-ray can label a `synonym` match), a **curation rule** with both a pin and a hide (so the `curated` badge and the `N hidden` chip both appear), a `catalog` **alias**, and a **search-only API key**. The `Kestrel` brand is deliberate: searching `Kstrl` is the milestone's empty-state acceptance case (2 edits, 5 characters — reachable only with `relax min_len` on).
- **Cassandra** (M19): the **query-first wide-column** ByteShop model across two keyspaces — `byteshop` (`users_by_id` + a 2i on `email`, `orders_by_user` + the `orders_by_status` materialized view, `order_items_by_order`, `products_by_category`) and `analytics` (`events_by_user`, `sessions_by_day`, TimeWindowCompaction). Denormalized `*_by_*` tables with consistent `uuid`/`timeuuid` keys (so the schema map's shared-key edges line up) and CQL types throughout (`uuid`/`timeuuid`/`decimal`/`timestamp`/`date`/`inet`/`set`/`map`). `byteshop` uses `NetworkTopologyStrategy {dc1:1}`, `analytics` `SimpleStrategy RF 1`. Exercises the keyspace dashboard (tables/indexes/views + replication + cluster ring), the query builder (partition key, clustering order, ALLOW FILTERING), hybrid inline editing + row modal, the structure view (Kind badges, indexes/MVs), the standalone CQL tab + cqlsh, the schema map, the create flows, and export/import.

## Files

- `docker-compose.yml` — the seven services.
- `seed/postgres.sql`, `seed/mysql.sql`, `seed/mongo.js`, `seed/clickhouse.sql` — auto-run on first container init.
- `seed/seed-redis.sh`, `seed/seed-dynamo.sh`, `seed/seed-cassandra.sh`, `seed/seed-mssql.sh` — run manually after `up`.
- `seed/cassandra.cql` — the CQL seed run by `seed-cassandra.sh` (mounted at `/seed.cql`).
- `seed/mssql.sql` — the T-SQL seed run by `seed-mssql.sh` (mounted at `/seed.mssql.sql`; run via an ephemeral `mssql-tools` container since azure-sql-edge bundles no `sqlcmd`).
- `seed/sqlite.sql` — rebuilds `byteshop.db` (`rm -f byteshop.db && sqlite3 byteshop.db < seed/sqlite.sql`).
- `byteshop.db` — ready-to-open SQLite sample.

## Note: containers may already be running

The same containers (`bt-pg`/`bt-mysql`/`bt-mssql`/`bt-redis`/`bt-dynamo`/`bt-mongo`/`bt-cassandra`/`bt-clickhouse`) may already be up from an ad-hoc launch with identical credentials. If `docker compose up` reports a port/name conflict, remove the ad-hoc ones first: `docker rm -f bt-pg bt-mysql bt-mssql bt-redis bt-dynamo bt-mongo bt-cassandra bt-clickhouse`, then `docker compose up -d`.
