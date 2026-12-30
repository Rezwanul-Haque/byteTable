# ADR-0062 — Amazon S3 engine: one client per region, archives that say so, and Block public access over the policy

- **Status:** Accepted
- **Date:** 2026-12-30
- **Area:** Engines
- **Related:** ADR-0002, ADR-0003, ADR-0004, ADR-0042, ADR-0060, ADR-0061

## Context

S3 is what the object-store family (ADR-0060) is modelled on, so the adapter and the workspace
fit it. Four things are its own:

- A bucket lives in a region, and a request sent to another one fails.
- An object can be in an archive class, where it cannot be read until a restore has run for
  minutes to hours.
- Block public access overrules every bucket policy, for one bucket or for the whole account.
- Sign-in is usually a shared profile, often with SSO, and every request is billed.

## Decision

- **`engines/s3` holds the shared adapter**: client, reads, writes, regions and errors, moved there
  from `engines/minio`, because S3 is the API all three stores speak. `engines/minio` and
  `engines/r2` are connectors on top of it, and the Amazon connector is `engines/s3/aws/`. The
  adapter names neither: MinIO's admin API reaches it through the `AdminApi` trait.
- **Amazon S3 is a store profile**, as R2 is (ADR-0061). No screen compares a provider's name.
- **One client per region** (`engines/s3/regions.rs`). Every call about a bucket asks for that
  bucket's client. A region comes with the bucket listing, or else from the header S3 puts on any
  answer to `HeadBucket`, refusals included. It is asked once. A custom endpoint keeps its
  address and only the signing region changes.
- **A shared profile is read by the SDK's profile provider alone**, not the default chain: a
  profile the user named must not lose to an environment variable. Nothing of it is stored.
  Credentials are resolved before the first request, so a missing profile and an expired SSO
  session each get their own sentence, the second with the command to run.
- **A session token shares the secret key's keychain entry**, on a second line. The two are only
  valid together, and a third kind of secret would have to go through every engine's save path.
- **What a policy says does not count while the block holds it back.** The bucket shows as
  private. If a public policy is waiting behind the block, turning the block off says that this
  alone makes the bucket public.
- **The four settings are one switch.** A bucket with only some of them says "partly on".
- **The account's block is asked with two hand-signed requests** (STS, then `s3-control`), as
  MinIO's admin API is, so no further AWS client is needed. It is read when connecting. A refusal
  means "not known".
- **An archived object offers Restore and nothing that would fail**: no preview, download, link or
  class change, and no rename, duplicate or metadata edit either, because S3 does those by
  copying. Listings ask for the restore status, so a restored object is not taken for an archived
  one.
- **When a restore was asked, and at what speed, is shown only for restores made in this session.**
  S3 reports neither.
- **Uploads carry an MD5**, which S3 requires in a bucket with object lock. The part is read twice
  for it.
- **A bucket in a region the account has not turned on is greyed**, with the reason.

## Alternatives considered

- **`GetBucketLocation` for regions.** Rejected: it needs its own permission, and the header does
  not.
- **Following redirects.** Rejected: every first request to a bucket would be sent twice, and an
  upload's body with it.
- **`aws-sdk-s3control`.** Left out: a large crate for one request.
- **Polling a restore.** Rejected: it takes hours. The state is read on refresh and on open.

## Consequences

- **Positive:** profiles, SSO and assumed roles behave as in the AWS CLI; buckets in any region
  open alike.
- **Negative / trade-offs:**
  - Opening a bucket lists all of it to size its folders, and in a versioned bucket its versions
    too. S3 bills a listing per 1,000 names, so a bucket with very many objects costs something to
    look at. Storage use can be stopped; this cannot.
  - A change to the account's block is seen after connecting again.
  - Objects that Intelligent-Tiering has archived are not marked; reading one says it is archived.
  - The test server is Moto. It finishes restores at once and has one address for every region;
    AWS's own addresses are covered by a transport that answers inside the test.
- **Follow-ups:** a pass against a real account; policies edited by hand; IAM.
