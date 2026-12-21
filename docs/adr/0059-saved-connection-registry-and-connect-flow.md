# ADR-0059 — Saved connections in one JSON registry, with test, open and close as separate commands

- **Status:** Accepted (retroactive — documented 2026-12-21 from the shipped implementation)
- **Date:** 2026-06-13 (`6b4851a feat(connections): real SQLite connections — engine ports, slice, adapter`)
- **Area:** Connections
- **Related:** ADR-0003, ADR-0004, ADR-0006, ADR-0008, ADR-0009, `docs/M1-workspace-rail-connect-screen.md`, `docs/M2-sqlite-connections.md`

## Context

A database client lives or dies by its list of saved connections: users build it up over months
and expect it to survive crashes, upgrades and downgrades. The list has to work for every engine,
hold no secrets (ADR-0004), and tolerate being read by a build that does not know one of its
engines, since feature branches and releases share the same file on a developer's machine.
Separately, a connection must be testable before it is saved, and an open connection must be
addressable by every other slice.

## Decision

- **One file.** `JsonFileConnectionRepository`
  (`src-tauri/src/features/connections/infrastructure/mod.rs`) keeps the registry as
  pretty-printed JSON at `<app_config_dir>/connections.json`, behind the `ConnectionRepository`
  port so tests use any path.
- **Its failure rules are deliberate**, and written on the type:
  - a missing file is an empty list, not an error;
  - a structurally corrupt file is an **error that names the file**, and is never overwritten,
    because silently resetting it would be data loss;
  - a single unreadable entry (an engine this build does not know) is **skipped**, left untouched
    in the file, and returned by `connection_list_unsupported` so the connect screen can show it
    struck out with a delete action;
  - saves write a sibling temp file and rename it over the target;
  - a mutex serialises each read-modify-write, and a poisoned lock becomes an `AppError` rather
    than a panic.
- **Commands** (`connections/commands.rs`): `connection_list`, `connection_list_unsupported`,
  `connection_save`, `connection_duplicate`, `connection_delete`, `connection_test`,
  `connection_open`, `connection_set_read_only`, `connection_close`.
- **Test before save.** `connection_test` uses the secrets typed into the form and does not
  write the keychain. When editing a saved entry it falls back to that entry's stored secret, so
  a blank password field means "keep what is stored".
- **Open by id or by parameters.** `connection_open` takes exactly one of a saved id or ad-hoc
  parameters (opening a SQLite file directly). It returns a handle that `ConnectionManager`
  owns; every other slice addresses the connection by that handle (ADR-0003). Read-only can only
  be tightened at open, never loosened (ADR-0006).
- **One connect budget.** Test and open share `connect_timeout`, read from the settings mirror
  on disk, falling back to the default when the file is missing or the value is zero.
- **Renderer.** `src/features/connections/` holds the typed wrappers (`api.ts`), the store
  (`state.ts`) and `NewConnectionModal`, whose field set varies per engine. Its engine picker
  (`EnginePager`) is two rows of five tiles in pages, in the form's own engine order, with each
  page labelled by the kinds of store on it (`enginePages.ts`), so the form never grows past two
  rows of tiles as engines are added. The picker is as tall as the page showing, so a last page
  of five or fewer engines is one row, with no empty row holding the form down. It opens on the chosen engine's page and follows
  the engine when editing or Import URL changes it. The list itself is
  `ConnectScreen` in `src/features/workspaces/components/`, shown when no workspace is open.

## Alternatives considered

- **An embedded database for the registry.** Not recorded. Inferred: the list is small, read
  whole, and a JSON file can be inspected and repaired by hand, which the corrupt-file rule
  relies on.
- **Reset the registry when it fails to parse.** Rejected in the repository's doc comment: saved
  connections "are user data — silently wiping them on a parse error would be data loss".
- **Fail the whole load on one unknown entry.** Rejected in the same comment: it would strand
  the registry "behind one row the current build can't parse".
- **Save, then test.** Rejected by the shape of `connection_test`: a failed test must leave
  neither a registry entry nor a keychain item behind.

## Consequences

- **Positive:** The list survives crashes mid-write and moves between builds without manual
  editing. Nothing secret is in the file. A connection can be proven before it exists.
- **Negative / trade-offs:** The file is rewritten whole on every change. A corrupt file blocks
  the list until the user repairs or deletes it; there is no in-app repair. The registry does
  not sync between machines; moving it is what the encrypted bundle is for (ADR-0009).
- **Follow-ups:** No backup copy of the registry is kept, and the corrupt-file error offers no
  recovery action beyond naming the path.
