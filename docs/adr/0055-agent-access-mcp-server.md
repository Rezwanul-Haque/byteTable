# ADR-0055 — Agent access: a local MCP server with a small tool set, writes off by default

- **Status:** Accepted — all four build steps are implemented. The feature ships as an alpha.
- **Date:** 2026-12-20, extended 2026-12-31 to engines that are not SQL (read-only)
- **Area:** Architecture
- **Related:** ADR-0002, ADR-0004, ADR-0006, ADR-0016, ADR-0017, ADR-0020, ADR-0028, ADR-0039, ADR-0048,
  ADR-0049, ADR-0054

## Context

AI agents that run outside ByteTable (Claude Code, Cursor, Claude Desktop and any other MCP client)
are increasingly where people ask questions about their data. Today the only way to let one reach
a database is to hand it a connection string, which gives it the credentials and everything the
database user may do.

ByteTable already holds what a safer path needs:

- Saved connections whose secrets stay in the OS keychain (ADR-0004), including SSH tunnels and TLS.
- A conservative "is this certainly a read?" classifier, `sql_is_read_only` in
  `src-tauri/src/shared/readonly.rs`, written for read-only workspaces (ADR-0006).
- Masking rules for emails, phone numbers and tokens (ADR-0017).
- A change history that records row writes and can undo them (ADR-0016).
- Schema introspection with a cache (ADR-0028) and plan reading (ADR-0020).

The forces that shape the design:

- **Text in a table can contain instructions aimed at an agent.** An agent that has read a
  poisoned row may ask for a write the user never intended, so the agent's own word can never
  authorise a change.
- **Credentials must not leave the app.** An agent names a connection; ByteTable connects.
- **MCP clients let users auto-allow a tool by name.** The tool list is therefore part of the
  safety design, not only an API shape.
- **The feature is new and its risks are not fully known.** It ships as an alpha, like the AI
  assistant (ADR-0048), with the dangerous half switched off.

## Decision

ByteTable runs a local MCP server. Agent access is **alpha**: the Settings tab and the activity
tab carry the same alpha badge the assistant uses (`AiAlphaTag` in
`src/features/assistant/components/AiBits.tsx`).

### Rules no later change may weaken

1. **Off until turned on.** Agent access is off by default. Every connection starts at Off, and
   stays there when agent access is turned on.
2. **No credentials leave ByteTable.** No tool result contains a host, port, user name, password,
   key or tunnel address.
3. **Rows are capped and masked before they are sent.** Masking for agents uses the ADR-0017 rules
   and applies even when masking is off on the user's screen.
4. **Reads and writes are separate tools.** `run_query` accepts one `SELECT` and nothing else;
   `find_documents` and `read_key` have no way to express a write.
5. **Writes are off by default, behind their own setting.** While `mcpWrites` is off the write tool
   is not offered at all.
6. **A change never runs without the user's approval, given in ByteTable, one change at a time.**
   There is no "always allow".
7. **Production is read-only for agents**, whatever is stored and whatever `mcpWrites` says.
8. **Every call is logged, including refused ones**, with what the agent received.

### Tools

Six tools, five of them offered by default:

| Tool | Input | Returns | Level needed |
| --- | --- | --- | --- |
| `list_connections` | none | name, engine, environment and level of each connection that is not Off | Schema only |
| `search` | connection, optional schema, optional query | matching tables and views with their columns, types, keys and indexes | Schema only |
| `run_query` | connection, schema, one `SELECT`, optional `explain` flag | columns, rows (capped, masked), `truncated`, `masked_columns`; with `explain`, the plan and no rows | Read-only |
| `find_documents` | connection, collection, optional database, filter, text, sort, fields, limit | documents (capped, masked at any depth), `truncated`, `total_matching`, `masked_fields` | Read-only |
| `read_key` | connection, key, optional database number | type, time to live and value (capped, masked) | Read-only |
| `propose_change` | connection, schema (required), one `INSERT` / `UPDATE` / `DELETE`, a reason | waits; then `approved` with the row count, or `denied` | Read and write, and `mcpWrites` on |

- **`search` replaces separate "list tables" and "describe table" tools.** It matches the query,
  case-insensitively, against table, view and column names, and returns each match with its full
  column list. An empty query returns names only. Results are capped (50 tables) with a `truncated`
  flag, so a schema with hundreds of tables costs one call, not one call per table. It reads
  **names and types only**: never rows, never default values, never comments.
- **`search` is not value search.** The app's search for a value across every table (ADR-0039)
  scans row data in every table and is not offered to agents.
- **`run_query` with `explain: true`** returns the plan without running the query, in place of a
  separate explain tool.
- **`propose_change` is registered only while `mcpWrites` is on.** With it off, an agent's tool
  list has five entries and nothing that can change data. DDL and multi-statement changes are not
  accepted in any configuration.
- Each tool description states its limits (one `SELECT`, capped, masked, approval needed) so the
  agent plans for them.

### Engines

| Engine | Read with | Changes |
| --- | --- | --- |
| SQLite, MySQL, PostgreSQL, SQL Server, ClickHouse | `run_query` | `propose_change` |
| Cassandra (CQL), DynamoDB (PartiQL) | `run_query` | no |
| MongoDB, Elasticsearch, Typesense | `find_documents` | no |
| Redis | `read_key` | no |
| Consul, MinIO, Amazon S3, Cloudflare R2 | not supported yet | no |

- **An agent is told when an engine is not supported.** Every tool answers with the engine's name
  and "not supported yet, do not retry", and `list_connections` names these engines up front. A
  read tool used on the wrong engine is refused with the name of the right one.
- **Why those four are out.** Consul's keys often hold passwords that no masking rule would
  recognise, and the contents of a stored file cannot be masked.
- **Changes stay SQL only.** The approval preview and the undo behind it are built on SQL
  statements.
- **Cassandra.** The shared CQL runner reads a result unpaged, so the row cap is written into the
  statement's `LIMIT` (`domain/cql.rs`). Comments and `$$` strings are refused, because a `LIMIT`
  hidden in one would look like a bound. The guard refuses `ALLOW FILTERING` and an aggregate with
  no `WHERE`. System keyspaces are refused.
- **DynamoDB.** One page is read, which also bounds what a scan costs. The reply says when more
  pages exist.
- **MongoDB.** `$where`, `$function` and `$accumulator` are refused at any depth, and so are the
  `admin`, `config` and `local` databases. The guard refuses a filter or sort with no index on a
  very large collection; it does not read a plan, because MongoDB's explain runs the query. The
  timeout is sent as `maxTimeMS`. There is no aggregation pipeline.
- **Elasticsearch.** Only an exact name that `search` lists is accepted: no patterns, no system
  indexes, no other cluster. Scripts are refused.
- **Redis.** `search` lists keys, and needs Read-only instead of Schema only, because a key name
  can hold data (`session:9f2c…`). Key names are masked too. A value of more than 10,000 entries
  or 1 MB is refused before it is read.
- **Masking documents** (`mask_doc`) works at any depth, sees camelCase names, hides a sensitive
  field whole when it holds an object or a list, and masks inside text that is itself JSON. A
  Redis value is also judged by its key's name.

### Permission levels, per connection

| Level | The agent can | Tools |
| --- | --- | --- |
| **Off** (default) | not see the connection | none |
| **Schema only** | read table and column names, no rows | `list_connections`, `search` |
| **Read-only** | also run a `SELECT` and read a plan | + `run_query` |
| **Read and write** | also propose a change, which waits for approval | + `propose_change` |

- With agent access off, every connection behaves as Off.
- With `mcpWrites` off, "Read and write" cannot be chosen, and a connection stored at that level
  behaves as Read-only.
- A connection whose environment is production cannot be set to "Read and write". Stored that way
  (an old file, a changed tag), it behaves as Read-only.
- The same holds for a connection saved as a read-only workspace (ADR-0006): the user already said
  nothing may change there.
- Raising a connection to "Read and write" asks for a confirmation that names the connection and
  its environment, so a production database with the wrong tag is noticed.
- An engine that is not SQL cannot be set to "Read and write"; stored that way, it behaves as
  Read-only. An engine agents cannot use behaves as Off and says why.
- Levels are stored per connection id in their own file, `agent_access.json`, not in the global
  settings and not inside the connection entry. Keeping them out of the entry means a duplicated
  connection, an imported bundle and an edit from the connection form all leave the level alone or
  at Off, with no field to strip or preserve. An unreadable file shares nothing.

### The gateway: checks, in this order

Every call goes through one function. A refusal is returned to the agent as a tool error carrying
the same sentence the user sees, and nothing is sent to the database for a refused call.

1. Agent access off → "Agent access is turned off in Settings."
2. Connection is Off → "This connection is not shared with agents."
3. Level below what the tool needs → `This connection allows "<level>". <tool> needs "<level>".`
4. `propose_change` while `mcpWrites` is off → "Changes by agents are turned off in Settings."
   (Defence in depth: the tool is not registered in this state.)
5. `propose_change` on production → refused, with "which is never available on production."
   `propose_change` on a connection saved as read-only → refused, saying so.
6. `run_query` with anything other than one `SELECT` → "run_query only accepts a SELECT."
7. `propose_change` with anything other than one `INSERT`, `UPDATE` or `DELETE` → refused. So is
   one that names no schema: a change must say where it runs.
8. Heavy-query guard on (reads only): read the plan first and refuse a full scan of a very large
   table, using the engine's own row estimate, with the reason sent to the agent. "Very large" is
   1,000,000 rows (`HEAVY_TABLE_ROWS`). One shape is let through: a plain `SELECT … LIMIT n` with
   no sort, grouping or de-duplication above the scan, which stops after `n` rows and is the first
   thing any agent runs. Engines that give no structured plan (SQL Server, ClickHouse) are not
   guarded; the timeout still applies.
9. Run it. A read stops at the row cap, is masked and sent. A change becomes a pending request
   and waits for the user.

Classification (steps 6 and 7) is stricter than a leading-keyword test: more than one statement
is rejected, and anything not provably a single `SELECT` is not a read. That includes
`SELECT … INTO`, a data-modifying CTE such as `WITH x AS (DELETE … RETURNING *) SELECT * FROM x`,
and procedure calls. `sql_is_read_only` already refuses these; `is_single_select` adds that the
statement must open with `SELECT` or `WITH`. Agent reads also run so that the database itself
refuses a write, on every environment, where the engine has a way to say so: a `READ ONLY`
transaction on PostgreSQL and MySQL, `PRAGMA query_only` on SQLite. SQL Server and ClickHouse have
no equivalent reachable through the shared connection port, so there the classifier is the only
guard. The handle the gateway opens is also a read-only workspace (ADR-0006).

### What is sent for a read

- At most `mcpRowCap` rows. The gateway reads one row past the cap to detect truncation and sets
  `truncated`. The query is cancelled on the server at `mcpTimeout`.
- With `mcpMask` on, a column is masked when its name or values match the user's masking rules.
  Columns the user revealed on screen are still masked for agents. The response lists
  `masked_columns` so the agent knows those values are not real.
- The activity log keeps the first five rows **as sent**, never the unmasked values.

### A proposed change

Lifecycle: `pending` → `approved`, `denied` or `failed` (approved, but the database refused it). A
pending request has no time limit on the ByteTable side; the agent's client may give up first.

**The server never runs a change. The app does, and only after a click.** The two are separate
processes, and that split carries the safety of the whole feature:

- The server (`Gateway::propose_change`) runs the checks, files a request and waits.
- The app (`Approver` in `application/approval.rs`) shows the request, and on Approve runs the
  statement itself and writes the answer back.

An approval is therefore a click handled in the app's own memory. An answer file only *carries*
the outcome to the waiting server. A forged answer makes a server report success for a change
that never ran; it cannot make anything run.

**How the two talk.** One directory, `agent_pending/`, one file per request and one writer per
file, so neither process rewrites the other's data:

| File | Written by | Means |
| --- | --- | --- |
| `<id>.request.json` | the server, once | the request. Its modified time is refreshed while the server still waits. |
| `<id>.answer.json` | the app, once | approved (with the row count), denied, or failed (with the message) |
| `app.alive` | the app, every few seconds | an app that can show the dialog is running |

- A request whose file has gone 12 seconds without a refresh has no server waiting on it. The app
  drops it, and refuses to run it.
- The app's sign of life comes from a thread, not from the window, so an app hidden to the tray
  still counts as running. Without it `propose_change` is refused with "Open ByteTable to approve
  changes."
- While it waits, the server re-runs the checks on every poll. Turning `mcpWrites` off, lowering
  the level or retagging the connection as production ends the wait with the matching refusal.
- The wait also ends when the client cancels the call (`notifications/cancelled`) or closes the
  stream. The server reads stdin on its own thread for this, and answers a `ping` during the wait.

**A request file is untrusted.** Anything on the machine can write one. Before the app shows or
runs a request it looks the connection up in its own registry and re-runs checks 1 to 7 from its
own stores. The dialog's connection name, engine and environment come from the registry, never
from the request. The id is the file name and must be letters, digits and hyphens.

- **Preview.** The statement is never run to preview it. An `UPDATE` or `DELETE` is rewritten
  into the `SELECT` that finds the rows it would change, the same dry run the query debugger
  builds (ADR-0021), with each `UPDATE` column's new value beside the row as `→ column`. The
  dialog shows the full count and the first 50 rows. An `INSERT` has no rows to show before it
  runs, and the dialog says so. Where a statement cannot be read, the dialog says that instead.
  Effects of triggers and cascades are not shown.
- **Approve and run.** The rows are counted again. If the count differs from what the dialog
  showed at the click, nothing runs and the dialog shows the new rows with a warning. Otherwise
  the statement goes to the change-history recorder (ADR-0016), which runs it in one transaction
  and keeps the before and after of each row under the source `agent` ("AI agent, approved by
  you"). The agent receives the row count. The change can be undone from change history.
- **Recording is not optional for these.** An agent's change is recorded even when the user has
  switched recording off for their own edits: being able to undo it is part of the safety design.
  The dialog says the change will be saved in change history.
- **Deny.** Nothing runs; the agent is told the change did not run and not to retry it.
- **Closing the dialog** leaves the request pending. The status chip brings it back.
- **The dialog** shows the client's self-reported name, the connection with its environment tag,
  the statement, the row count, each row's before and after, and the agent's reason in a quote
  labelled as written by the agent. It warns when the statement has no `WHERE` (reusing `riskOf`
  from `src/features/workspaces/riskyStatement.ts`), when the data changed since the last look,
  and when nothing matches (Approve disabled). Neither button is the default: focus starts on
  the heading, so Enter does nothing until a button has focus. Several pending requests are
  answered one at a time, oldest first.
- **Who logs what.** The app writes the activity entry for approved, denied and failed, because
  it is the process that knows the outcome; a change that ran is logged even if its server died.
  The server logs refusals and waits that ended early.
- The connection used to preview and run a change is the app's own, opened for the purpose and
  closed when the request is answered. It never borrows a workspace tab's session or transaction.

### Settings

| Key | Default | Values |
| --- | --- | --- |
| `mcpOn` | false | on / off |
| `mcpWrites` | false | on / off |
| `mcpMask` | true | on / off |
| `mcpRowCap` | 500 | 100, 500, 2000 |
| `mcpTimeout` | 10 | 5, 10, 30 seconds |
| `mcpGuard` | true | on / off |

These join the existing settings struct (`src-tauri/src/features/settings/domain/mod.rs`,
`src/features/settings/api.ts`; ADR-0049).

### Where it lives

- **Server.** `bytetable mcp` starts an MCP server on stdio without opening a window, reading the
  same connection store, keychain entries and settings as the app. With `mcpOn` false it exits
  with one line saying where to turn it on, so no tool is offered while agent access is off.
- **Slice.** `src-tauri/src/features/agent_access/` owns levels, the gateway and the log, in the
  usual domain / application / ports / infrastructure / commands layout (ADR-0002), plus `server`
  for the stdio transport. The protocol surface is four requests (`initialize`, `ping`,
  `tools/list`, `tools/call`), so it is written out rather than taken from an SDK.
- **Shared state is files, not a socket.** The app and the server are separate processes. They
  share, in the config directory: `settings.json`, `agent_access.json` (levels),
  `agent_activity.jsonl` (the log, one entry per line, appended) and the `agent_pending/`
  directory described above. The gateway re-reads settings and
  levels on every call, so a change made in the app applies to the agent's next call with no
  restart, and there is no port to protect. The app's activity tab polls the log.
- **Masking is ported to Rust** (`domain/mask.rs`) from `src/features/masking/mask.ts`, because the
  server has no window. The two must be kept in step.
- **Renderer.** `src/features/agent_access/`:
  - a Settings tab: the main switch, the writes switch, a "connect an agent" snippet per client
    with Copy, the per-connection level list, the limits, and a table of the tools;
  - a status-bar chip: "agents off", "agents · <level>", or an amber "N change(s) waiting";
  - agent activity per connection, as a tab in SQL workspaces and as a dialog everywhere else
    (the other workspaces, and a button beside each connection in Settings): every call newest
    first, with a detail pane showing what the agent sent and what it got back. A
    connection shows its own calls only. A call that names none (`list_connections`) is in the
    full list, opened from Settings, which covers every connection;
  - the approval dialog, mounted once for the whole app (`AgentApprovals`), so a request is seen
    whether or not its connection is open in a tab, and never twice;
  - a View menu item and two command palette entries (ADR-0054).
- **Log retention** follows the change history limits (days and entries, ADR-0016). The log stays
  on this machine. Clearing it never removes a pending request.

### Build order

1. Levels, settings and the gateway check order, with unit tests for every refusal. **Done.**
2. The stdio server with `list_connections`, `search` and `run_query`: cap, timeout, masking,
   read-only transaction, heavy-query guard. **Done.**
3. The Settings tab, status chip and activity tab. **Done.**
4. `propose_change`, the preview, the approval dialog and the change history source, all behind
   `mcpWrites`. **Done.**

Steps 1 to 3 are a complete read-only alpha on their own, and remain what a user gets with the
defaults: `propose_change` is listed only while `mcpWrites` is on.

## Alternatives considered

- **Two tools, `search` and `execute`.** This is the shape Cloudflare uses for its API server,
  where one tool per endpoint would not fit in an agent's context. ByteTable's surface is four
  tools, so there is nothing to compress. A single `execute` would also make the statement
  classifier the only thing between a read and a write, and a client's "always allow `execute`"
  would cover writes. Rejected for `execute`; `search` is adopted.
- **Separate `list_tables`, `describe_table` and `explain_query` tools.** More precise, but an
  agent exploring a large schema spends one call per table. Folded into `search` and an `explain`
  flag.
- **Give the agent a read-only database user.** Needs the user to create one per database, still
  hands over credentials, and offers no masking, cap, log or approval.
- **An HTTP or remote server.** Out of scope. A stdio server started by the client has no port to
  protect and no network exposure.
- **Per-connection write permission only, with no global switch.** Workable once the feature is
  proven, but for an alpha one setting that removes the write tool entirely is easier to reason
  about and to support.
- **An "always allow this agent" option for changes.** Rejected by rule 6: the agent may be acting
  on text it read from the database.

## Consequences

- **Positive:** An agent can explore a schema and read data through connections the user already
  trusts, without ever holding a credential. What it receives is capped, masked and logged. With
  the defaults, no agent can change anything, and nothing is exposed until the user turns it on
  and shares a connection.
- **Negative / trade-offs:**
  - `search` returns names only, so an agent cannot ask "where does this value occur" in one call.
  - Masking is rule-based: a sensitive column whose name and values match no rule is sent as is.
  - The read-only transaction is not available on every engine, so on those the classifier is the
    only guard for reads.
  - Agents cannot change data outside the SQL engines, and cannot use Consul or object storage.
  - On MongoDB, `search` finds field names by sampling documents, so "Schema only" reads documents
    there, though it sends only the names of their fields.
  - JSON text inside a SQL column is not masked inside, as it is for documents.
  - `propose_change` needs the app running, and a pending request can outlive the agent's patience.
  - The preview is a `SELECT`, so it cannot show what a trigger or a cascade would do, and an
    `INSERT` cannot be previewed at all.
  - The second count happens just before the statement runs, not inside its transaction. A row
    that changes in between is caught by change history (it records what really changed), not by
    the dialog.
  - **The shared files are only as private as the user's account.** A program running as the user
    could edit `settings.json` or `agent_access.json` and so widen what agents may read, or file a
    request. It still cannot approve one: that takes a click in the app. Agents that can also run
    shell commands on the machine should be given that in mind.
  - A request arriving while the window is hidden to the tray waits unseen until the window is
    opened. There is no system notification yet.
- **Follow-ups / open questions:**
  - A system notification, or bringing the window forward, when a request arrives while the app is
    hidden.
  - The approval flow, like the search and timeout paths, is tested against SQLite only: the
    recorder and the dry run are covered per engine by their own slices, but not driven through
    an agent's request on a server.
  - The search and timeout paths are tested against SQLite only. PostgreSQL and MySQL read-only
    transactions and server-side timeouts are written but not yet exercised against a server.
  - Whether `mcpWrites` stays as a global switch after the alpha, or is dropped in favour of the
    per-connection level alone.
  - Out of scope for now: DDL through agents, multi-statement changes, per-table or per-column
    permissions, per-agent permissions, MCP resources and prompts.
