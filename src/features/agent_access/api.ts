// Typed `invoke` wrappers for agent access (ADR-0055): the per-connection
// levels, the activity log, and the path an MCP client is told to launch.
//
// The app never serves an agent itself — a separate `bytetable mcp` process
// does, started by the agent's client. These commands read and write the
// files the two share, which is why the activity log and the waiting changes
// are polled rather than pushed: another process writes them. The one thing
// the app does itself is run a change the user approved.

import { invoke } from "@tauri-apps/api/core";

import type { CellValue } from "../../shared/api/engine";
import type { Engine, Env } from "../../shared/types";

/** What an agent may do on one connection. Mirrors `Level` in the Rust domain. */
export type Level = "off" | "schema" | "read" | "write";

/** The tools the MCP server can offer. */
export type ToolName =
  | "list_connections"
  | "search"
  | "run_query"
  | "find_documents"
  | "read_key"
  | "propose_change";

/** `approved` and `denied` are how a proposed change ends. */
export type Outcome = "ok" | "refused" | "failed" | "approved" | "denied";

/** What a read sent back, as the log keeps it: the first rows **as sent**. */
export interface SentRows {
  columns: string[];
  rowCount: number;
  truncated: boolean;
  maskedColumns: string[];
  sample: CellValue[][];
}

/** One call an agent made, whatever became of it. */
export interface ActivityEntry {
  id: string;
  /** Unix epoch milliseconds. */
  at: number;
  /** Absent for `list_connections`, which names no connection. */
  connectionId?: string;
  /** The MCP client's own name for itself. Self-reported. */
  agent: string;
  tool: ToolName;
  outcome: Outcome;
  /** The statement, or the search text. */
  request?: string;
  schema?: string;
  /** Why it was refused or failed. */
  reason?: string;
  sent?: SentRows;
  /** Names a schema call returned. */
  names?: string[];
  /** `run_query` asked for the plan only: nothing was run. */
  planOnly?: boolean;
  /** `propose_change`: why the agent said the change was needed. */
  why?: string;
  /** `propose_change`: rows an approved change touched. */
  rows?: number;
  elapsedMs: number;
}

/** A change an agent proposed, waiting for the user's answer. */
export interface PendingChange {
  id: string;
  /** Unix epoch milliseconds. */
  at: number;
  /** The MCP client's own name for itself. Self-reported. */
  agent: string;
  connectionId: string;
  schema?: string;
  sql: string;
  /** Written by the agent. */
  reason: string;
  /** The connection's facts, read from the app's own registry. */
  connectionName: string;
  env: Env;
  engine: Engine;
}

/** What a change would do, worked out without running it. */
export interface ChangePreview {
  kind: string;
  table: string | null;
  /** `null` when it cannot be known before the change runs. */
  count: number | null;
  columns: string[];
  /** The first rows as they are now; an UPDATE's new values follow in
   *  columns named `→ <column>`. */
  rows: CellValue[][];
  /** Why there are no rows to show. */
  unavailable: string | null;
}

export type Approval =
  | { kind: "done"; rows: number; entry: string | null }
  | { kind: "changed"; preview: ChangePreview }
  | { kind: "failed"; message: string };

/** The stored level of every connection that has one; absent means Off. */
export function agentLevels(): Promise<Record<string, Level>> {
  return invoke<Record<string, Level>>("agent_levels");
}

/** Store a level. Rejects what the gateway would never honour. */
export function agentLevelSet(connectionId: string, level: Level): Promise<void> {
  return invoke<void>("agent_level_set", { connectionId, level });
}

/** The activity log, newest first. */
export function agentActivity(): Promise<ActivityEntry[]> {
  return invoke<ActivityEntry[]>("agent_activity");
}

/** Forget one connection's activity, or all of it for `null`. */
export function agentActivityClear(connectionId: string | null): Promise<void> {
  return invoke<void>("agent_activity_clear", { connectionId });
}

/** Absolute path of the ByteTable executable an MCP client should run. */
export function agentServerPath(): Promise<string> {
  return invoke<string>("agent_server_path");
}

/** The changes agents proposed that wait for an answer, oldest first. */
export function agentPending(): Promise<PendingChange[]> {
  return invoke<PendingChange[]>("agent_pending");
}

/** What a waiting change would do. Runs nothing but SELECTs. */
export function agentPendingPreview(id: string): Promise<ChangePreview> {
  return invoke<ChangePreview>("agent_pending_preview", { id });
}

/**
 * Run a change the user approved. `seen` is the row count the dialog showed
 * at the click: if the change would now touch a different number of rows,
 * nothing runs and the fresh preview comes back as `changed`.
 */
export function agentPendingApprove(id: string, seen: number | null): Promise<Approval> {
  return invoke<Approval>("agent_pending_approve", { id, seen });
}

/** Deny a waiting change. Nothing runs. */
export function agentPendingDeny(id: string): Promise<void> {
  return invoke<void>("agent_pending_deny", { id });
}
