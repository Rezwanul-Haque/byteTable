 # ADR-0061 — Cloudflare R2 engine: the MinIO adapter and workspace, narrowed by a store profile

- **Status:** Accepted
- **Date:** 2026-12-30
- **Area:** Engines
- **Related:** ADR-0002, ADR-0003, ADR-0004, ADR-0048, ADR-0060, ADR-0062

## Context

Cloudflare R2 speaks the S3 API, so the object-store family (ADR-0060) fits it. It leaves parts
of that API out: versions, object lock, tags on objects and buckets, bucket policies. It adds a
second storage class and a choice of location. More S3 providers will differ in other ways.

## Decision

- **A store profile says what a store can do.** `StoreProfile` in
  `src-tauri/src/shared/ports/object_store.rs` is part of the connection and travels to the
  renderer with the open result. Screens read it and never compare a provider's name. MinIO's
  screens were moved onto it first and look as they did.
- **The adapter reads it too.** `engines/r2` is a connector alone: it opens the object-store
  adapter (`engines/minio` then, `engines/s3` since ADR-0062) on Cloudflare's endpoint. Every call the profile rules out is answered inside the
  adapter without a request, so a caller cannot send R2 an operation it does not implement. A
  test records every request the workspace's loaders and writes make and checks this.
- **The wire kind stays `"minio"`**, because it names the workspace. The engine token is `"r2"`.
- **The endpoint is built, not typed**, from the account ID and the jurisdiction. The account ID
  is checked first, since it becomes part of a host name that receives signed requests. Pasting
  the endpoint Cloudflare shows fills in both.
- **A token limited to some buckets may not list them**, so the connection can name them. They are
  then used in place of a listing.
- **Public access is shown, not changed.** The S3 API can neither report nor change it, so the
  connection holds pairs of a bucket and its address. An address alone would be wrong for every
  other bucket of the connection.
- **A class change is a copy onto itself** that repeats the type, headers and metadata, shared
  with editing metadata.
- **`UploadPartCopy` takes no conditions on R2**, so when copying a very large object the source
  is checked again before the parts are joined.
- **Emptying a bucket lists objects, not versions**, where the profile has no versions.

## Alternatives considered

- **A MinIO connection pointed at R2.** Rejected: it asks for versions, tags and policies, shows
  the refusals as settings that cannot be read, and never says that a delete is final.
- **A separate adapter.** Rejected: transfers, listing, copying and lifecycle are the same calls.
- **Cloudflare's own API for public access.** Left out: it needs a second token.

## Consequences

- **Positive:** the next S3 provider is a profile and a connector.
- **Negative / trade-offs:**
  - `GetBucketLocation` has been documented to answer `auto`, so a bucket's location shows only
    when R2 names it, or in the session that created it.
  - Opening a bucket lists all of it to size its folders, which R2 counts as Class A operations.
  - There is no local R2, so the live suite runs only with a real account.
- **Follow-ups:** a pass of the live suite on a real account; public access through Cloudflare's
  API.
