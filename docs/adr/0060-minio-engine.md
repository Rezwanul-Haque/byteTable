# ADR-0060 — MinIO engine: object-store port family over the S3 API, transfers in Rust, undo left to versioning

- **Status:** Accepted
- **Date:** 2026-12-26
- **Area:** Engines
- **Related:** ADR-0002, ADR-0003, ADR-0004, ADR-0006, ADR-0008, ADR-0016, ADR-0042, ADR-0048, ADR-0049, ADR-0051, ADR-0056, ADR-0061

## Context

MinIO is object storage: buckets of files, each under a key, reached over the S3 API. Any
S3-compatible store speaks the same API, so one engine can serve them all.

Five facts about it shape everything below:

- **A bucket is flat.** A folder is only the part of a key before a slash.
- **A listing is the only query.** It returns 1,000 names at a time and can match only the start
  of a name. There is no "size of this folder".
- **What a delete does depends on the bucket.** With versioning on it adds a delete marker and
  keeps the data. With versioning off the data is gone. With versioning **paused** it is both:
  versions made while it was on are kept, and data written since is gone.
- **Some space never shows in a listing:** earlier versions, and uploads that were started in
  parts and never finished.
- **Files are large.** A backup is hundreds of megabytes; the webview must not hold one.

## Decision

- **Own port family, named for the capability.** `src-tauri/src/shared/ports/object_store.rs`
  defines `ObjectReader`, `ObjectWriter` and `ObjectStoreConnection`, carried by
  `OpenConnection::Object` (wire token `"minio"`). The Rust slice is
  `src-tauri/src/features/object_store/`; its commands are prefixed `minio_`.
- **Transport: `aws-sdk-s3`.** `src-tauri/src/engines/minio/` has `client.rs` (endpoint, trust,
  tunnel), `reader.rs`, `writer.rs`, `body.rs`, `admin.rs` and `error.rs`. (Since ADR-0062
  all but `admin.rs` are in `engines/s3/`, shared with S3 and R2.) The SDK's default
  features are off, because they bring a second, older TLS stack. It is the only new crate; the
  other AWS crates named in `Cargo.toml` were already in the tree through DynamoDB (ADR-0042).
  Checksum trailers are sent only where S3 requires them, because many compatible stores refuse
  them.
- **The connection asks only what MinIO has:** protocol, host, port, region, access key, secret
  key, path or host style, and a CA certificate for https. The access key is an identifier and is
  saved with the connection; the secret key lives in the OS keychain (ADR-0004). An `http(s)` URL
  on port 9000 imports as MinIO.
- **A tunnelled client keeps the real host name** and resolves it to the tunnel, so the
  certificate is still checked against the real name. Share links are signed by a second client
  for the address the user typed, since a link to a tunnel's local port opens nowhere else.
- **The CA file is checked before the SDK sees it.** The SDK panics on a certificate it cannot
  parse, and a release build aborts on panic.
- **MinIO's admin API is optional.** Size limits, drives and the usage scan come from three
  endpoints under `/minio/admin/v3/`, signed with `aws-sigv4`. Any refusal means "not here": the
  Size limit card is not drawn and sizes come from listings alone.
- **One pass counts a folder and every folder in it.** `application::summarize` lists the prefix
  without a delimiter. Keys arrive in order, so a sub-folder is finished when the next one starts
  and is reported then. Counts stream over a channel, stop when the view goes away, are kept per
  folder, and are dropped when ByteTable writes to the bucket.
- **Transfers run in Rust and outlive the command that starts them** (`transfers.rs`): three files
  at once, four parts per file, read from and written to disk in small chunks. Finished parts are
  remembered, so pause, a dropped connection and resume cost at most the parts that were moving.
  A download goes to a `.part` file and is renamed at the end; resume refuses if the object
  changed. Cancel clears the parts on the server. The part size grows past 16 MB only when a file
  would need more than S3's 10,000 parts.
- **Closing a workspace with transfers running asks first**, through a guard registered in
  `src/features/workspaces/closeGuards.ts`.
- **Previews come from a `btobject` URL scheme answered by Rust.** The page asks it for a picture
  or a range of a video. It serves only images, media and PDF, never a type the page could run.
  The CSP gains that one scheme for `img-src` and `media-src`.
- **Deletes and overwrites are not recorded in the change history.** This departs from ADR-0016:
  an object can be larger than the history may hold. The bucket's versioning is the undo ("Show
  deleted", "Bring it back", "Make current"), and every dialog says what applies to this bucket,
  with its own wording for a paused one.
- **Typed confirmation** is asked for ten objects or more anywhere, for any folder or more than
  one object on production, and always for emptying or deleting a bucket. A folder still being
  counted is treated as large.
- **Who can read a bucket is always on screen, and is where it is changed.** Each
  bucket in the sidebar has a switch: off is private, on is public (red when anyone can also
  change it), and in between is a custom policy. It opens the dialog that makes the change.
  The plain policies MinIO's own presets write are recognised by what they allow,
  including the ones that let anyone upload and delete. Anything finer is custom: it is shown, and
  can be copied, before being replaced, because nothing keeps the old one.
- **Lifecycle rules are edited one at a time** on the
  server's own list, so the parts of a rule ByteTable does not show survive.
- **A refused write turns that bucket's write actions off**, with the server's reason, until the
  buckets are refreshed. A refused removal of one version does not: it says nothing about the
  bucket.
- **Three layouts, one browser.** List, Columns and Map share the bar, the panel, the dialogs and
  the footer. Columns is the default, because it always shows where you are; the choice is the
  `objectLayout` setting (ADR-0049).
- **The search box looks at the open folder, and at the whole bucket when asked.** The first asks the
  server and can only match the start of a name. The second is a switch in the box: it goes through
  every key, matches any part of it whatever the capitals, says how many it has looked at, and can
  be stopped. It shares its code with the console's `find`.
- **A small console that only reads.** `ls`, `du`, `find`, `stat`, `versions` and `share`, close
  enough to `mc` that a pasted command often works (`consoleCommand.ts`). `find` is why it exists:
  it looks at every name under a place, so it can match inside a name and by size and age, which
  a listing cannot. It keeps only the best N matches in memory, counts the rest, and can be
  stopped. Changes stay in the browser, where every one has its own confirmation.
- **The assistant writes for that console** (`Language::Minio`, ADR-0048). It sees each bucket with
  its settings, and folders as `<bucket>/<folder>/*.<ext>` with counts and sizes, from the first
  page of names. A file's own name is never sent, because it is often a person's or a customer's;
  neither are contents, metadata or links. Its answers are checked with the console's own parser,
  and "Use in terminal" places one on the prompt without running it.

## Alternatives considered

- **Presigned links as the source of previews.** Rejected: the CSP would have to allow images from
  any host, and the webview knows neither the tunnel nor a private CA.
- **Recording small objects in the change history.** Rejected: "undo works below some size" is
  harder to trust than a dialog that says plainly whether this bucket keeps the old data.
- **The document or key-value family.** Rejected: neither has versions, parts, policies or files.
- **Sizes from the admin scan only.** Rejected: the scan lags a fresh write, does not separate
  earlier versions, and exists only on MinIO. It is shown until a count is done.
- **Folders first across the whole listing.** Rejected: a later page would push rows already on
  screen. Folders come first within each page.
- **`rm`, `mv` and `cp` in the console.** Left out: the browser already does them, with wording
  that depends on versioning and a typed name on production, and a second path would have to repeat
  all of it.

## Consequences

- **Positive:** one engine for MinIO and other S3-compatible stores; memory does not follow file
  size; the space a listing hides is visible in the footer, the settings, Storage use and the Map.
- **Negative / trade-offs:**
  - Opening a bucket lists all of it in the background to size its folders. On a store that
    charges per request, a very large bucket costs something to look at.
  - MinIO has no lifecycle rule for unfinished uploads: it refuses one, or drops it when it comes
    with another rule. ByteTable does not offer it on MinIO, and checks after adding it elsewhere.
  - MinIO lists unfinished uploads only for a whole bucket, so they are never shown per folder.
  - `find` lists everything under its place, so it is slow on a very large bucket. The assistant
    sees at most 20 buckets and 1,000 names of each, and can miss a folder.
  - Transfers are not resumed after the app quits. What an interrupted upload left behind shows as
    an unfinished upload.
  - PDF first pages are drawn only where the webview can draw a PDF as a picture (macOS).
  - The test server is a community build of MinIO, because MinIO no longer publishes its own.
- **Follow-ups:** opening a CSV, JSON or Parquet object as a table; users, groups and access keys;
  editing a policy by hand; a recorded pass against a second S3-compatible store.
