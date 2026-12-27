# ADR-0056 — Consul engine: registry port family over HTTP, key-value first, undo through the change history

- **Status:** Accepted
- **Date:** 2026-12-21
- **Area:** Engines
- **Related:** ADR-0002, ADR-0003, ADR-0004, ADR-0006, ADR-0008, ADR-0016, ADR-0018, ADR-0041, ADR-0045, ADR-0051

## Context

Consul is a key-value store beside a service catalog (services, nodes, health checks, mesh
intentions, sessions, ACL), reached over an HTTP API. Most people open it to read and change
configuration, so key-value is the part that has to be good, and a key often holds a whole
service config: tens or hundreds of lines of JSON, YAML or HCL.

Four facts about Consul shape everything below:

- **Key-value is flat.** A folder is only the part of a key before a slash. Nothing stores
  folders; Consul's own UI keeps an empty one visible by writing an empty key that ends in a
  slash.
- **Consul keeps no earlier values and no time of change.** A key has a `ModifyIndex` that grows
  on every write, and nothing else. An overwrite or a delete is final.
- **A write can be made conditional.** `?cas=<index>` writes only while the key is still at that
  index; `?cas=0` writes only if the key does not exist. `PUT /v1/txn` applies up to 64
  operations whole or not at all. There is no rename.
- **An ACL token is scoped by resource.** A token that reads keys is commonly refused the agent,
  sessions, ACL and the Raft peers, and may write one key prefix and not another.

Keys are not shared between datacenters; every call takes an optional `?dc=`.

## Decision

- **Own port family, named for the capability.** `src-tauri/src/shared/ports/registry.rs` defines
  `RegistryReader` (key-value reads, the catalog, raw HTTP), a `RegistryWriter` that covers
  key-value only, and `RegistryConnection`, carried by `OpenConnection::Registry` (wire token
  `"consul"`). The Rust slice is `src-tauri/src/features/registry/`; its commands are prefixed
  `consul_`. The same split Typesense uses (ADR-0045).
- **Transport: `reqwest`, no Consul crate.** `src-tauri/src/engines/consul/` follows the NoSQL
  adapter layout: `mod.rs` (connector, connect-time probe), `http.rs` (the client; the one place
  the token is attached, as `X-Consul-Token`), `reader.rs`, `writer.rs`, `error.rs`. No new
  dependency entered the tree.
- **The connection asks only what Consul has.** `ConnectionParams::Consul` holds protocol, host,
  port, an optional datacenter and an optional CA certificate path; an SSH tunnel is supported
  (ADR-0008). There is no user, password, database or TLS mode. The token is optional and lives
  in the OS keychain (ADR-0004). Choosing https moves a default port from 8500 to 8501. An
  `http(s)` URL on those ports, or with Consul's paths or parameters, imports as Consul rather
  than Typesense.
- **Connecting does not need `agent:read`.** The probe reads `/v1/status/leader`, which needs no
  permission, and treats a refused `/v1/agent/self` as "version unknown". Test connection also
  reads the top folder's key names, so a token that connects but cannot read keys is reported
  there.
- **A refused read is `AppError::Unsupported`.** Each catalog view shows "this token cannot read
  …" in place rather than as an error toast.
- **Key-value is the home of the workspace.** `src/features/browse/consul/components/ConsulWorkspace.tsx`
  creates the Key-value tab first and never closes it; the sidebar is the key tree. The other
  views are singleton tabs opened from the sidebar.
- **The tree costs no value read.** `GET /v1/kv/?keys` returns every key name; the tree, the
  folder counts and name search are derived from that list (`kv.ts`). Opening a folder reads the
  values of the keys in that folder only, eight at a time. Value search is one recursive read,
  capped at 5,000 keys and 500 matches, and says when it was capped.
- **A folder is a list or columns.** The list is the default and shows values. Columns, one per
  folder level with the open key beside them, are drawn from the key names and read no value; the
  sidebar then holds the top level only, and the first column is the folder picked there. The
  parts are shared with MinIO (`src/features/browse/shared/components/ColumnBrowser.tsx`). There is
  no map: Consul gives no sizes with its key names, so one would have to read every value.
- **The editor is CodeMirror with the slice's own rules.** `components/CkvCode.tsx` is given a
  fold service and stream tokenizers built from `kvText.ts`: JSON and HCL fold on brackets, YAML
  on indentation. JSON is checked by `JSON.parse`, and on failure a small scanner finds the line,
  because WebKit's parse error carries no position.
- **A write is reviewed, and safe by default.** The editor shows the lines that will change
  (`kvDiff.ts`) and sends `?cas=<index>` unless the user turns that off. A refused write, or a
  re-read that finds a new index while an edit is unsaved, shows the other value and blocks the
  write until the user picks one. A new key uses `?cas=0`. Rename is one transaction: write the
  new key only if it is free, delete the old one only if it is unchanged.
- **ByteTable keeps what it replaces, in the change history.** Consul's writes are recorded like
  every other engine's edits (ADR-0016): `src-tauri/src/features/change_history/consul.rs`.
  The registry slice makes the write and reports each key it touched with the value before; one
  action (a write, a folder delete, a rename, an import) is one entry, listed under the key's
  folder with the datacenter as its schema. The workspace has the same status-bar chip and
  Change history tab as the other engines. Compare's "an earlier value of this key" reads the
  same entries (`history_consul_earlier`).
- **Undo is one check-and-set transaction.** Each key is written back only while it is still at
  the index the review read, so the rows go back together or not at all, and a write that lands
  between the review and the undo changes nothing. An entry of more than 64 keys takes several
  transactions and is then row by row. A write typed in the HTTP API console is listed but not
  undoable, like a write typed in any other engine's shell.
- **Secrets stay hidden.** A key whose path has a `secret/` or `secrets/` folder, or whose name
  ends in `password`, `passwd`, `token`, `api_key`, `private_key` or `secret`, is masked until
  revealed. The backend blanks such values in list reads, leaves them out of export and search,
  and never writes them to the local record. The rule lives in the Rust domain and is mirrored
  in `kv.ts`.
- **Read-only has two sources.** A read-only workspace (ADR-0006) is refused by the commands.
  For a token, the UI asks `/v1/internal/acl/authorize` about the open key or folder and shows
  key-value read-only with the reason when the answer is no.
- **The rest is read-only.** Services, nodes, health, intentions, sessions and ACL are views.
  ACL tokens are mapped field by field so a secret id never reaches the renderer.
- **Values are bytes.** A value that is not UTF-8 is marked binary and shown, not edited; export
  passes its base64 through unchanged.
- **Converting is an edit, not a view.** The format picker only changes how the value is
  coloured and checked. "Convert to YAML" and "Convert to JSON" in the ⋮ menu rewrite the editor
  text, which then goes through the same review and Save as any edit. A conversion is refused
  when the other format cannot hold the value exactly (several YAML documents, `.inf`, an
  integer past 2^53), and the toast says when YAML comments or anchors were dropped. HCL is not
  converted.
- **The assistant sees names, never values.** `Language::Consul` (ADR-0048) gives the model the
  key-value paths as patterns, each id-like segment masked as `*`, and the service names. It
  writes one request for the HTTP API console, and "Use in terminal" puts it on the console's
  prompt line without running it. Turning on row values is refused for Consul, as for Redis.

## Alternatives considered

- **Reuse the key-value family Redis lives in (ADR-0041).** Rejected: Redis has typed values,
  TTLs and a command language Consul lacks; Consul has datacenters, check-and-set and
  transactions Redis lacks. Either side would be mostly `Unsupported`.
- **A change list of its own for Consul.** Built first and removed: a per-datacenter JSON log
  with its own dialog. It was always on, which suited "Consul keeps nothing", but it gave Consul
  a second place to undo from, a second retention rule, and no redo or review step. One history
  for every engine won.
- **Load every value to draw the tree.** Rejected: one recursive read of a large store is slow
  and pulls secrets into memory for no reason.
- **Language packages for JSON and YAML, and a merge view.** Not added: the fold and colour rules
  are small, HCL has no package, and Compare needs only a line alignment, which `kvDiff.ts`
  does. The editor stays on the packages the SQL editor already uses (ADR-0018). The one
  exception is converting a value between JSON and YAML (the ⋮ menu, `kvConvert.ts`), which
  uses the `yaml` package, loaded only when a conversion runs: a hand-written YAML parser
  would get the edge cases wrong, and a wrong conversion is a wrong value saved.
- **A prefix-and-suffix diff for "what will change".** Replaced with a line alignment, so two
  edits far apart do not list every line between them as changed.
- **Ask the token's permissions once, for the whole store.** Rejected: a policy can grant one
  prefix, so the answer for the top folder is wrong for most tokens that can write somewhere.

## Consequences

- **Positive:** a config key edits like a file, a conflicting write cannot silently win, and an
  overwrite or delete made from ByteTable can be undone although Consul cannot undo it. A
  key-only token gets a working workspace.
- **Negative / trade-offs:**
  - Consul stores no time of change, so the folder view has an Index column, not "changed 2h
    ago", and an earlier value is only one ByteTable replaced, on this machine.
  - Earlier values follow the change history's settings. With recording off for the connection,
    or once an entry has aged out, an overwrite or delete is final again, as it is in Consul.
  - `/v1/internal/acl/authorize` is the endpoint Consul's UI uses and is not a documented API.
    When it does not answer, the UI assumes the token may write and the write itself decides.
  - With check-and-set turned off, the recorded "before" value is read just before the write and
    can be stale if another client writes in between.
  - An https agent reached through an SSH tunnel is addressed by the tunnel's local address, as
    for Typesense.
- **Follow-ups:** Enterprise namespaces and admin partitions; client certificates; watching a
  key for live changes; editing several keys in one transaction; comparing whole folders;
  writes for services, intentions and ACL.
