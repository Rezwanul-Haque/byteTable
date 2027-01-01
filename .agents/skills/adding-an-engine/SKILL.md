---
name: adding-an-engine
description: Use when adding a new database engine or data source to ByteTable (a new entry in the connect screen), or when extending an engine across the Rust core, the renderer, the browser demo, the fixtures and the docs. Also use when CI fails after a new `Engine` variant with non-exhaustive match errors or a missing `Record<Engine, …>` entry.
---

# Adding an engine

An engine is one vertical cut through the whole repo. It is done when a connection can be
saved, tested and opened in the desktop app, the browser demo opens it too, and `make lint`
and `make test` pass. Copy the nearest existing engine. Do not invent a new shape.

**Follow the existing pattern even where you would have designed it differently.** If a
pattern truly cannot fit, stop and ask the user before deviating.

## 1. Pick the family first

| The engine is…                             | Do this                                                                                                                             | Copy                    |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- | ----------------------- |
| Relational (speaks SQL, has tables)        | Implement `EngineConnection`. It reuses `OpenConnection::Sql` and the SQL workspace. No new family, slice or workspace.             | `engines/clickhouse`    |
| Anything else that fits an existing family | Implement that family's traits and reuse its slice and workspace.                                                                   | the family's one engine |
| A different shape                          | New port family + new `OpenConnection` arm + new slice + new workspace. Never bend it into another family with `Unsupported` stubs. | `typesense`, `consul`   |

Name the **family, port module and Rust slice for the capability** (`search`, `registry`,
`keyvalue`). Name the **wire token, the commands and the renderer folder for the engine**
(`"consul"`, `consul_*`, `src/features/browse/consul/`).

## 2. Rust core, in this order

Let the compiler find the match arms: add the enum variants, run `cargo check`, fix every
`non-exhaustive patterns` error with an explicit arm. Never add a `_ =>` wildcard.

1. `src-tauri/src/shared/ports/sql/params.rs` — `Engine` variant, `display_name`,
   `ConnectionParams` variant (no secrets in it), `engine()`, `ssh()`, `uses_password()`, and
   an arm in the hand-written `Deserialize` with defaults for every optional field.
2. New family only: `src-tauri/src/shared/ports/<family>.rs` (camelCase DTOs, reader and writer
   traits, a `…Connection` trait, tests), `ports/mod.rs` (module, `OpenConnection` arm, `kind`,
   `engine_info`, a constructor, `into_<family>`, `ConnectionKind` with the engine's wire
   token), `shared/mod.rs` re-export.
3. `src-tauri/src/engines/<engine>/` — `mod.rs` (connector, connect-time probe) + `reader.rs`
   - `writer.rs` + `error.rs`, plus `http.rs` for an HTTP engine (`reqwest`, no new crate
     without asking). Secrets are held and attached in one place and never put on a DTO or in an
     error. Map a refused read to `AppError::Unsupported`. Add it to `engines/mod.rs`.
4. `src-tauri/src/engines/ssh.rs` — the tunnel target arm.
5. `src-tauri/src/features/connections/application/mod.rs` — every `get_<family>` mismatch
   arm, a new `get_<family>` accessor, process and privilege readers, `close_all`,
   `close_connection`, the open-result arm, `connect_target`.
6. `src-tauri/src/features/connection_bundle/domain/mod.rs` — `detail_line` and
   `endpoint_fingerprint`. `src-tauri/src/features/assistant/engines.rs` — the display name;
   for a new family also a `Conn` arm, its snapshot and its `rows` (or a refusal), with a
   `Language` in `domain/prompt.rs`, so the workspace gets the assistant.
7. New family only: `src-tauri/src/features/<family>/` with `mod.rs`, `application`,
   `commands.rs` (thin, `async`, camelCase args), and `domain` / `ports.rs` /
   `infrastructure` only when the slice owns rules or a store. Every command that writes
   calls `manager.ensure_writable` first. Register in `features/mod.rs`.
8. `src-tauri/src/lib.rs` — register the connector, `app.manage` any slice state, list every
   command in `invoke_handler`.
9. Writes are undoable through the shared change history, never a store of the engine's own:
   `src-tauri/src/features/change_history/<engine>.rs` (record, `check_entry`, `apply_entry`),
   its commands, and the two dispatch chains in `change_history/application.rs`.
10. `src-tauri/tests/<engine>_integration.rs` — live tests gated on `BYTETABLE_TEST_<ENGINE>_URL`
    that skip with an `eprintln!` when it is unset.

## 3. Renderer

Add the engine to `Engine` in `src/shared/types.ts`, run `npm run typecheck`, and fix every
error. Then, because several lists are not type-checked, do all of these:

- `src/shared/ui/engineMeta.ts`, `src/shared/ui/EngineMark.tsx` (a drawn glyph),
  `src/features/workspaces/components/Rail.tsx`, `src/dev/Gallery.tsx`,
  `src/features/report_issue/api.ts`.
- Total records: `src/shared/api/engine.ts`, `src/features/db_objects/kinds.ts`,
  `src/features/export/components/CreateTableModal.tsx`, `src/features/assistant/logic.ts`.
- `src/features/connections/api.ts` — the params variant, `ConnectionKind`,
  `connectionDetail`, `connectionUser`, the tunnel helpers.
- `src/features/connections/enginePages.ts` — the engine's kind of store in `ENGINE_FAMILY` (a
  total record), which names the picker page it lands on. Its place in the picker is its place
  in `ENGINES`; add it at the end.
- `src/features/connections/components/NewConnectionModal.tsx` — `ENGINES`, `DEFAULT_PORTS`,
  form state, `formStateFromConnection`, the params builder, the field set. Ask only for what
  the engine has.
- `src/features/connections/urlImport.ts` (+ its test) and `ImportUrlSheet.tsx` when the engine
  has a URL form.
- Change history: `src/features/change_history/api.ts`, `documentWrites.ts` (an `…IfOn`
  wrapper) and `RECORDING_ENGINES` in `recording.ts`; the workspace shows `HistoryStatusChip`
  in its status bar and hosts the Change history tab with `useHostedTabs`.
- `src/features/console/state.ts` (`shellLabel`) and `console/components/TerminalPanel.tsx`
  when it has a shell or console.
- Assistant: the engine's `Language` in `src/features/assistant/logic.ts` (its `BARE_START`
  and a `validateFor` arm; `startersFor` and `AiPanel.tsx` when it has no columns), and in
  `src/demo/backend/assistant.ts` when the demo has the engine. The workspace mounts
  `AiAskTool` in its tab bar, `AiWorkspaceHost` over its content and `AiStatusChip` in its
  status bar, as every non-SQL workspace does.
- New family only: `src/features/browse/<engine>/` — `api.ts` (typed `invoke` wrappers
  mirroring the Rust DTOs), `workspaceTabs.ts` (per-workspace Zustand state), pure logic at
  the slice root with co-located `*.test.ts`, `hooks/`, `components/` with one CSS file; and
  the route in `src/App.tsx`.
- `src/shared/i18n/strings/en.ts` **and** `zh-Hans.ts`: the same keys, the same placeholders.
  Add the engine to the connect screen's engine list in both (search for the last engine's name).
  A plural in `en` is a plural in `zh-Hans`; no `{var}` inside a plural arm.

## 4. Demo, fixtures, docs

- `src/demo/backend/<engine>.ts` (+ test): an in-memory fake of every command the workspace
  calls, returning fresh objects. Wire `types.ts` (`HANDLE`, `CONN_ID`), `connections.ts`
  (saved connection, `open`, reset) and `router.ts` (handlers, the `MUTATING` pattern).
  The menu bar's "N engines" dropdown (`src/demo/shell/EnginesMenu.tsx`) counts and lists the
  engine by itself, from `ENGINE_META`. Its **Try it** does not: add the sample to `ENGINE_OF`
  there. Without a demo backend the entry leads to the download instead.
- `test-fixtures/docker-compose.yml` on an **offset port**, `test-fixtures/seed/seed-<engine>.sh`
  (safe to re-run), the `db-up` target in `Makefile`, `test-fixtures/README.md`.
- The public pages name every engine and say **how many there are**. They announce the engine to the
  world, so ask the user before changing them, and ask early: `src/shared/ui/engineMentions.test.ts`
  fails until each one lists the new engine and counts it. CSV files are in the count, as they
  are in the New connection picker.
  - `landing/index.html` (v1): the description, keywords, Open Graph and Twitter tags, the JSON-LD
    description and feature list, the hero line, the coloured engine pill, the "N engines, one app"
    card, "N engines supported", and the engine's own lines in the big feature list.
  - `src/demo/features/catalog.ts` (v2's copy of that feature list, word for word), its count in the
    comment at the top, and the count in `catalog.test.ts`. The comment in `recipes.ts` counts too.
  - `demo.html` (v2's static text).
  - `README.md`: the count and the list in the first lines, and a paragraph on the engine.
  - Then search for the old count in words ("eleven engines"), in case a new place has one.
- `README.md` and `AGENTS.md` engine lists, and a new `docs/adr/NNNN-<engine>-engine.md` from
  `docs/adr/template.md`, indexed in `docs/adr/README.md`. Docs never cite design or milestone
  files.

## 5. Done means

```sh
make lint && make test && pnpm build
BYTETABLE_TEST_<ENGINE>_URL=… cargo test --test <engine>_integration   # from src-tauri/
make demo   # open the new connection in a browser and use it
```

Say plainly what was not exercised (the desktop window, TLS, a tunnel).

## Mistakes this checklist exists to stop

| Mistake                                                     | Instead                                                             |
| ----------------------------------------------------------- | ------------------------------------------------------------------- |
| Stopping when `tsc` is clean                                | Unchecked lists (Gallery, report-issue, rail, demo) still lack it   |
| A `_ =>` arm to quiet the compiler                          | An explicit arm, so the next engine is flagged too                  |
| Returning raw server JSON to the renderer                   | Typed DTOs in the port, mapped field by field                       |
| Adding a crate or an npm package                            | Use what is in the tree; ask first                                  |
| Adding the engine and not the count                         | The number is on several pages; `engineMentions.test.ts` finds them |
| English strings only                                        | `zh-Hans` in the same change; `strings.test.ts` fails otherwise     |
| A demo fake that returns its own array                      | Return a copy; React drops an update with the same reference        |
| Pasting CSS from a design file with its `</style>` line     | It silently swallows the next rule; read what you paste             |
| A fixture on the engine's standard port                     | Offset it; developers run their own                                 |
| A history, undo list or settings screen of the engine's own | Use the shared one; the user expects it where every engine has it   |
| Testing only against a fake                                 | Run the live suite against the Docker fixture                       |
