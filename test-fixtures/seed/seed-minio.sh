#!/usr/bin/env bash
# Seed the MinIO test server with five buckets, each built to show one case:
#   byteshop-media    public; pictures, an SVG, text
#   byteshop-backups  object lock + versioning, earlier versions, a deleted object
#   byteshop-exports  CSV and JSON previews, a clean-up rule on a prefix
#   byteshop-logs     deep folders, a size limit near full
#   tmp-uploads       empty, with two unfinished uploads
# and a `reader` key that may read everything and change nothing.
#
# Run after `docker compose up -d`. Everything runs inside the container, which
# carries MinIO's own client. Safe to re-run: it removes these buckets first.
set -euo pipefail

C="${BT_MINIO_CONTAINER:-bt-minio}"
HERE="$(cd "$(dirname "$0")" && pwd)"

docker cp "$HERE/../../src-tauri/icons/128x128@2x.png" "$C:/tmp/front.png" >/dev/null
docker cp "$HERE/../../src-tauri/icons/32x32.png" "$C:/tmp/thumb.png" >/dev/null

docker exec -i "$C" bash -s <<'INSIDE'
set -euo pipefail
KEY="$MINIO_ROOT_USER:$MINIO_ROOT_PASSWORD"
until mc alias set bt http://localhost:9000 "$MINIO_ROOT_USER" "$MINIO_ROOT_PASSWORD" >/dev/null 2>&1; do sleep 1; done

# A locked bucket is only emptied once its default retention is off.
mc retention clear --default bt/byteshop-backups >/dev/null 2>&1 || true
mc rm -q --recursive --force --versions --bypass bt/byteshop-backups >/dev/null 2>&1 || true
for b in media backups exports logs; do
  mc rb --force "bt/byteshop-$b" >/dev/null 2>&1 || true
done
mc rb --force bt/tmp-uploads >/dev/null 2>&1 || true

put() { mc pipe -q "bt/$1" >/dev/null; }          # text from stdin
blob() { head -c "$2" /dev/urandom | put "$1"; }  # random bytes
copy() { mc cp -q "$1" "bt/$2" >/dev/null; }

# --- media: public
mc mb -q bt/byteshop-media >/dev/null
printf 'User-agent: *\nAllow: /products/\nDisallow: /brand/internal/\n' | put byteshop-media/robots.txt
printf '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 32">\n  <rect width="32" height="32" rx="8" fill="#2dd4a7"/>\n  <text x="42" y="22" font-family="sans-serif" font-size="18">ByteShop</text>\n</svg>\n' | put byteshop-media/brand/logo.svg
for n in 1001 1002 1003 1004 1005; do
  copy /tmp/front.png "byteshop-media/products/p-$n-front.png"
  copy /tmp/thumb.png "byteshop-media/products/thumbs/p-$n-32.png"
done
mc cp -q --attr 'Cache-Control=public, max-age=86400;uploaded-by=cms' --tags 'campaign=summer-26' /tmp/front.png bt/byteshop-media/banners/summer-sale.png >/dev/null
cat > /tmp/public.json <<'J'
{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"AWS":["*"]},"Action":["s3:GetObject"],"Resource":["arn:aws:s3:::byteshop-media/*"]}]}
J
mc anonymous set-json -q /tmp/public.json bt/byteshop-media >/dev/null
mc tag set -q bt/byteshop-media 'team=storefront' >/dev/null

# --- backups: lock and versions. One day, so the fixture can be rebuilt.
mc mb -q --with-lock bt/byteshop-backups >/dev/null
for day in 08 09 10; do
  printf '{\n  "database": "byteshop_prod",\n  "engine": "postgres 16.4",\n  "file": "postgres/2026-09-%s/byteshop_prod.sql.gz",\n  "tables": 41\n}\n' "$day" | put byteshop-backups/postgres/latest.json
  blob "byteshop-backups/postgres/2026-09-$day/byteshop_prod.sql.gz" 4300000
done
blob byteshop-backups/postgres/2026-09-07/byteshop_prod.sql.gz 4200000
mc rm -q bt/byteshop-backups/postgres/2026-09-07/byteshop_prod.sql.gz >/dev/null
mc retention set -q --default GOVERNANCE 1d bt/byteshop-backups >/dev/null
blob byteshop-backups/redis/dump-2026-09-10.rdb 860000
mc ilm rule add --noncurrent-expire-days 30 bt/byteshop-backups >/dev/null

# --- exports: previews
mc mb -q bt/byteshop-exports >/dev/null
{ echo 'id,user_id,status,total,created_at'; for i in $(seq 1 12000); do echo "$((1041 + i)),$((i % 97)),shipped,$((i % 400)).90,2026-09-10T08:14:02Z"; done; } | put byteshop-exports/orders/2026-09/orders-2026-09-10.csv
printf '{\n  "month": "2026-08",\n  "currency": "EUR",\n  "orders": 4812,\n  "revenue": 318420.55\n}\n' | put byteshop-exports/reports/monthly-revenue.json
blob byteshop-exports/orders/2026-09/orders-2026-09-10.parquet 310000
blob byteshop-exports/invoices/INV-1042.pdf 88000
mc ilm rule add --prefix orders/ --expire-days 7 bt/byteshop-exports >/dev/null

# --- logs: deep folders, near the limit
mc mb -q bt/byteshop-logs >/dev/null
for d in 08 09 10; do
  for f in api-00 api-01 worker-00; do blob "byteshop-logs/app/2026/09/$d/$f.jsonl.gz" 1050000; done
done
for i in $(seq 1 4000); do echo "10.0.4.$((i % 40)) - - [10/Sep/2026:11:58:02 +0000] \"GET /api/products?page=$i HTTP/1.1\" 200 18422 0.041"; done | put byteshop-logs/nginx/access.log
mc quota set bt/byteshop-logs --size 10MiB >/dev/null

# --- tmp-uploads: started in parts, never finished
mc mb -q bt/tmp-uploads >/dev/null
head -c 5242880 /dev/zero > /tmp/part
for key in imports/customers-full.csv video/launch-raw.mov; do
  id=$(curl -sf --aws-sigv4 aws:amz:us-east-1:s3 --user "$KEY" -X POST "http://localhost:9000/tmp-uploads/$key?uploads=")
  id=${id#*<UploadId>}
  id=${id%%</UploadId>*}
  curl -sf --aws-sigv4 aws:amz:us-east-1:s3 --user "$KEY" -X PUT --data-binary @/tmp/part "http://localhost:9000/tmp-uploads/$key?partNumber=1&uploadId=$id" >/dev/null
done

mc admin user add bt reader reader-secret >/dev/null
mc admin policy attach bt readonly --user reader >/dev/null 2>&1 || true
cat > /tmp/reader.json <<'J'
{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":["s3:Get*","s3:List*"],"Resource":["arn:aws:s3:::*"]}]}
J
mc admin policy create bt bt-reader /tmp/reader.json >/dev/null
mc admin policy attach bt bt-reader --user reader >/dev/null 2>&1 || true
mc ls bt
INSIDE
echo "MinIO seeded: http://localhost:59000 (bytetable / bytetable-secret)"
