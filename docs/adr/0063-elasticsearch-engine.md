# ADR-0063 — Elasticsearch engine: index-store port family over HTTP, the SQL data view's toolbar over documents, guarded edits

- **Status:** Accepted
- **Date:** 2026-12-31
- **Area:** Engines
- **Related:** ADR-0002, ADR-0003, ADR-0004, ADR-0045, ADR-0048, ADR-0056

## Context

Elasticsearch keeps JSON documents in indices, puts names (aliases, data streams) in front of
them, and spreads each index over shards on a cluster's nodes. People open it to do three things:
find documents, correct one, and see why the cluster is not green. The search family made for
Typesense (ADR-0045) has none of the aliases that write, data streams, replicas or Query DSL.

## Decision

- **A port family of its own**, `src-tauri/src/shared/ports/index_store.rs`, with the slice
  `features/index_store` and the adapter `engines/elasticsearch` over `reqwest`. The wire kind is
  `"elasticsearch"` and the commands are `es_*`.
- **The data view is the SQL one.** Same toolbar, filter panel, Columns list, footer and save bar.
  The grid is `SqlResultGrid` with a `table` option that gives it what only the browse grid had
  (row numbers from the page's start, a key column, locked cells, a right-click menu), and the row
  inspector is `RowInspector` itself. Deleting several documents is one change-history entry.
- **The filter builder writes Query DSL** (`browse/elasticsearch/filter.ts`). `matches` goes in
  `must` and sets the score; everything else goes in `filter` or `must_not`. "contains" and "begins
  with" are offered only for text and keyword fields, because Elasticsearch refuses `wildcard` and
  `prefix` on any other type. A clause on a field inside a nested list is wrapped in a `nested`
  query, without which it matches nothing.
- **An edit is sent as the fields that changed, and merged in Rust.** JavaScript rounds integers
  past 2^53, so a document merged in the webview could lose digits in a field nobody touched. The
  JSON editor exchanges text for the same reason.
- **Every edit carries `if_seq_no` and `if_primary_term`** from when the user read the document, so
  a change made meanwhile is refused. A new document uses `_create`, so it never replaces one.
  Each document is saved on its own; a refused one stays staged with the reason.
- **Writes ask for a refresh**, so the view's next search finds them.
- **Errors keep Elasticsearch's words**, as `<type>: <reason>`. A `security_exception` is
  `Unsupported`, and the workspace turns that action off for the session, showing the privilege
  named. A write block is also a 403 and is not treated that way.
- **Names and statistics are read apart.** `_resolve/index` answers for a key that may only search;
  `_cat/indices` needs `monitor`. Without the second, the list is there and the counts are blank.
- **System indices are not deleted or closed**, and a delete takes one exact name. Both are
  enforced in the slice, not only in the screens.
- **Undo goes through the change history** (`change_history/elasticsearch.rs`), document by
  document, each write guarded by the sequence number just read. A document deleted from a data
  stream is listed but cannot be put back: a backing index takes no new documents by name.
- **A tunnelled https connection is checked against the real host name**, by resolving that name to
  the tunnel's local end rather than putting `127.0.0.1` in the URL.

## Alternatives considered

- **Reusing the search family.** Rejected: most of it would answer "unsupported", in both
  directions.
- **The official Rust client.** Rejected: it adds a dependency for calls that are a path and a
  JSON body, and the console needs raw requests either way.
- **Counting documents with a search per index** instead of `_cat/indices`. Rejected for its cost
  on a large cluster.

## Consequences

- **Positive:** what is known from the SQL view carries over, and a shared document is safe to edit.
- **Negative / trade-offs:**
  - `_cat/indices` counts each object of a nested list as a document, so the lists can show more
    than the data view, which counts documents. The column's tooltip says so.
  - "any field" does not look inside nested lists; `query_string` cannot.
  - `GET /` needs the `monitor` cluster privilege, so a key without it cannot connect.
  - Paging stops at 10,000 hits.
- **Versions:** the live suite passes on 8.15 (https, private CA, API keys) and 7.17 (security
  off). The differences that matter are 8.x's https and sign-in by default; the data stream,
  resolve and template APIs used here are the same in both.
- **Follow-ups:** OpenSearch (recognised and refused), a guided reindex, `search_after` paging.
