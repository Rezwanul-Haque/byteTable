#!/usr/bin/env bash
# Seed the Amazon S3 stand-in (Moto) with four buckets, each built to show one case:
#   byteshop-assets-prod   eu-central-1; versioned, Infrequent Access, a rule that moves
#   byteshop-static-site   us-east-1; no Block public access, public
#   byteshop-archive       eu-west-1; object lock, the Glacier classes, one restored object
#   byteshop-data-lake     eu-central-1; Intelligent-Tiering, an unfinished upload
#
# Run after `docker compose up -d`. It runs inside the container, which carries
# boto3. Safe to re-run: Moto keeps everything in memory and is emptied first.
set -euo pipefail

C="${BT_S3_CONTAINER:-bt-s3}"

docker exec -i "$C" python - <<'INSIDE'
import json, os, time, urllib.request

os.environ.update(AWS_ACCESS_KEY_ID="bytetable", AWS_SECRET_ACCESS_KEY="bytetable-secret")
import boto3

URL = "http://localhost:5000"
for _ in range(60):
    try:
        urllib.request.urlopen(urllib.request.Request(URL + "/moto-api/reset", method="POST"))
        break
    except OSError:
        time.sleep(1)

BLOCK = dict.fromkeys(
    ["BlockPublicAcls", "IgnorePublicAcls", "BlockPublicPolicy", "RestrictPublicBuckets"], True
)


def bucket(name, region, block=True, **more):
    s3 = boto3.client("s3", endpoint_url=URL, region_name=region)
    if region != "us-east-1":
        more["CreateBucketConfiguration"] = {"LocationConstraint": region}
    s3.create_bucket(Bucket=name, **more)
    if block:
        s3.put_public_access_block(Bucket=name, PublicAccessBlockConfiguration=BLOCK)

    def put(key, size=2048, body=None, cls="STANDARD", **extra):
        body = body if body is not None else os.urandom(size)
        s3.put_object(Bucket=name, Key=key, Body=body, StorageClass=cls, **extra)

    return s3, put


s3, put = bucket("byteshop-assets-prod", "eu-central-1")
s3.put_bucket_versioning(
    Bucket="byteshop-assets-prod", VersioningConfiguration={"Status": "Enabled"}
)
s3.put_bucket_lifecycle_configuration(
    Bucket="byteshop-assets-prod",
    LifecycleConfiguration={
        "Rules": [
            {
                "ID": "ia",
                "Status": "Enabled",
                "Filter": {"Prefix": "products/"},
                "Transitions": [{"Days": 90, "StorageClass": "STANDARD_IA"}],
            }
        ]
    },
)
for i in range(1001, 1007):
    cls = "STANDARD_IA" if i % 3 == 0 else "STANDARD"
    put(f"products/p-{i}-front.jpg", 90_000, cls=cls, ContentType="image/jpeg")
put("brand/readme.txt", body=b"Logos and colours.\n", ContentType="text/plain")
put("brand/readme.txt", body=b"Logos, colours and type.\n", ContentType="text/plain")

s3, put = bucket("byteshop-static-site", "us-east-1", block=False)
put("index.html", body=b"<!doctype html>\n<title>ByteShop</title>\n", ContentType="text/html")
s3.put_bucket_policy(
    Bucket="byteshop-static-site",
    Policy=json.dumps(
        {
            "Version": "2012-10-17",
            "Statement": [
                {
                    "Effect": "Allow",
                    "Principal": "*",
                    "Action": "s3:GetObject",
                    "Resource": "arn:aws:s3:::byteshop-static-site/*",
                }
            ],
        }
    ),
)

s3, put = bucket("byteshop-archive", "eu-west-1", ObjectLockEnabledForBucket=True)
put("postgres/2026-09/dump.sql.gz", cls="GLACIER_IR")
put("postgres/2026-06/dump.sql.gz", cls="GLACIER")
put("postgres/2026-03/dump.sql.gz", cls="DEEP_ARCHIVE")
put("postgres/2025-12/dump.sql.gz", cls="DEEP_ARCHIVE")
s3.restore_object(
    Bucket="byteshop-archive",
    Key="postgres/2025-12/dump.sql.gz",
    RestoreRequest={"Days": 30, "GlacierJobParameters": {"Tier": "Standard"}},
)
put("README.txt", body=b"Ask platform before restoring: a restore costs money.\n")

s3, put = bucket("byteshop-data-lake", "eu-central-1")
for day in ("08", "09", "10"):
    for n in range(3):
        put(f"orders/dt=2026-09-{day}/part-000{n}.parquet", 40_000, cls="INTELLIGENT_TIERING")
up = s3.create_multipart_upload(Bucket="byteshop-data-lake", Key="orders/part-0003.parquet")
s3.upload_part(
    Bucket="byteshop-data-lake",
    Key="orders/part-0003.parquet",
    UploadId=up["UploadId"],
    PartNumber=1,
    Body=os.urandom(5 * 1024 * 1024),
)
print("Seeded S3: 4 buckets in 3 regions.")
INSIDE
