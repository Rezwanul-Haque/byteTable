// Pure helpers for the workspace run history (`WorkspaceUiState.history`):
// the dedup key, the legacy-entry upgrade, and the payload size guard. The
// store actions that use them live in `state.ts`.

import type { HistoryEntry, HistorySource } from "./types";

/**
 * A payload whose JSON is longer than this is dropped from the entry (the
 * entry keeps its `text`). The history is persisted with the session, and one
 * pasted bulk pipeline should not make that file balloon; the entry still
 * loads back as text, just without its structured restore.
 */
export const HISTORY_PAYLOAD_MAX_CHARS = 64 * 1024;

/** The source an entry counts as: absent means SQL (pre-NoSQL sessions). */
export function sourceOf(entry: HistoryEntry): HistorySource {
  return entry.source ?? "sql";
}

/** Two entries are the same run when they ran the same text from the same place. */
export function historyKey(entry: HistoryEntry): string {
  return sourceOf(entry) + "\u0000" + entry.text;
}

/**
 * Upgrade an entry read back from a saved session. Entries written before
 * NoSQL history named the statement `sql`; it is `text` now. Anything already
 * in the current shape is returned as-is (same object).
 */
export function normalizeHistoryEntry(entry: HistoryEntry): HistoryEntry {
  if (typeof entry.text === "string") return entry;
  const legacy: HistoryEntry & { sql?: unknown } = { ...entry };
  const sql = legacy.sql;
  delete legacy.sql;
  return { ...legacy, text: typeof sql === "string" ? sql : "" };
}

/** Drop a payload too big to persist (see {@link HISTORY_PAYLOAD_MAX_CHARS}). */
export function withBoundedPayload(entry: HistoryEntry): HistoryEntry {
  if (entry.payload === undefined) return entry;
  let size: number;
  try {
    size = JSON.stringify(entry.payload)?.length ?? 0;
  } catch {
    size = Infinity; // not serializable: it could not be persisted anyway
  }
  if (size <= HISTORY_PAYLOAD_MAX_CHARS) return entry;
  const rest = { ...entry };
  delete rest.payload;
  return rest;
}
