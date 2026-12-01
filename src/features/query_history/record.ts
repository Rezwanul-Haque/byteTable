// Recording runs into the workspace history from the NoSQL query surfaces —
// the docked shells (mongosh, cqlsh, redis-cli, PartiQL, the Typesense HTTP
// shell) and the engines' query tabs. Every surface records AFTER its run
// settles, with the outcome, so the drawer shows what happened, like SQL's.
//
// Not a hook: a run can finish after its component has unmounted (the user
// switched workspace), and the entry still belongs to the workspace it ran in.

import { useWorkspacesStore } from "../workspaces/state";
import type { HistoryEntry, HistorySource } from "../workspaces/types";

export interface RunRecord {
  text: string;
  source: Exclude<HistorySource, "sql">;
  target?: string;
  payload?: unknown;
  /** Absent on success. */
  error?: string;
  rowCount?: number;
}

/** Push one finished run onto `workspaceId`'s history. Blank text is ignored. */
export function recordRun(workspaceId: string, run: RunRecord): void {
  const text = run.text.trim();
  if (!text) return;
  const entry: HistoryEntry = {
    text,
    source: run.source,
    ok: run.error === undefined,
    ranAt: Date.now(),
    ...(run.target ? { target: run.target } : {}),
    ...(run.payload !== undefined ? { payload: run.payload } : {}),
    ...(run.error !== undefined ? { error: run.error } : {}),
    ...(run.rowCount !== undefined && run.error === undefined ? { rowCount: run.rowCount } : {}),
  };
  useWorkspacesStore.getState().pushHistory(workspaceId, entry);
}
