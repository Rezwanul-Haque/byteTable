// Pure logic for agent access (ADR-0055): what a level means on a given
// connection, what each call reads as in one line, and the text a user pastes
// into an MCP client.
//
// `effectiveLevel` mirrors `effective_level` in the Rust domain
// (`src-tauri/src/features/agent_access/domain/mod.rs`). The gateway is the one
// that enforces it; this copy exists so the UI shows the level a connection
// will actually behave at rather than the one stored for it. Keep them in step.

import type { StringKey } from "../../shared/i18n";
import type { Engine, Env } from "../../shared/types";
import type { ActivityEntry, Level, ToolName } from "./api";

export const LEVELS: readonly Level[] = ["off", "schema", "read", "write"];

export const rank = (level: Level): number => LEVELS.indexOf(level);

export const LEVEL_LABEL: Record<Level, StringKey> = {
  off: "agents.level.off",
  schema: "agents.level.schema",
  read: "agents.level.read",
  write: "agents.level.write",
};

export const LEVEL_HINT: Record<Level, StringKey> = {
  off: "agents.level.off.hint",
  schema: "agents.level.schema.hint",
  read: "agents.level.read.hint",
  write: "agents.level.write.hint",
};

/** The switches that cap a level. A slice of the app settings. */
export interface AgentSwitches {
  mcpOn: boolean;
  mcpWrites: boolean;
}

const SQL_ENGINES: ReadonlySet<Engine> = new Set<Engine>([
  "sqlite",
  "mysql",
  "postgres",
  "mssql",
  "clickhouse",
]);

/** Engines agents can read but not change. */
const READ_ONLY_ENGINES: ReadonlySet<Engine> = new Set<Engine>([
  "cassandra",
  "dynamodb",
  "mongodb",
  "elasticsearch",
  "typesense",
  "redis",
]);

/** Engines agents can propose changes on. Mirrors `can_change`. */
export const canChange = (engine: Engine): boolean => SQL_ENGINES.has(engine);

/** Engines agents can reach. Mirrors `supported`. */
export const supported = (engine: Engine): boolean =>
  canChange(engine) || READ_ONLY_ENGINES.has(engine);

/** The level a connection actually behaves at. */
export function effectiveLevel(
  stored: Level | undefined,
  env: Env,
  engine: Engine,
  switches: AgentSwitches,
  /** The connection is saved as a read-only workspace. */
  readOnly = false,
): Level {
  const level = stored ?? "off";
  if (!switches.mcpOn || !supported(engine)) return "off";
  if (
    level === "write" &&
    (!canChange(engine) || env === "production" || readOnly || !switches.mcpWrites)
  ) {
    return "read";
  }
  return level;
}

/** Why "Read and write" cannot be chosen for a connection, or null if it can. */
export function writeBlocked(
  env: Env,
  engine: Engine,
  switches: AgentSwitches,
  readOnly = false,
): StringKey | null {
  if (!canChange(engine)) return "agents.level.write.engine";
  if (env === "production") return "agents.level.write.notProd";
  if (readOnly) return "agents.level.write.readOnly";
  if (!switches.mcpWrites) return "agents.level.write.off";
  return null;
}

/** The lowest level each tool needs. Mirrors `Tool::needs`. */
export const TOOL_NEEDS: Record<ToolName, Level> = {
  list_connections: "schema",
  search: "schema",
  run_query: "read",
  find_documents: "read",
  read_key: "read",
  propose_change: "write",
};

export const TOOL_DOES: Record<ToolName, StringKey> = {
  list_connections: "agents.tool.list_connections",
  search: "agents.tool.search",
  run_query: "agents.tool.run_query",
  find_documents: "agents.tool.find_documents",
  read_key: "agents.tool.read_key",
  propose_change: "agents.tool.propose_change",
};

/** The tools shown in Settings, in the order an agent uses them. */
export const TOOLS: readonly ToolName[] = [
  "list_connections",
  "search",
  "run_query",
  "find_documents",
  "read_key",
  "propose_change",
];

/** The first table a statement names, for a one-line title. Best effort. */
export function tableIn(sql: string | undefined): string | null {
  const m = /\b(?:from|into|update)\s+([A-Za-z_"`[][\w.$"`[\]]*)/i.exec(sql ?? "");
  if (!m) return null;
  const last = m[1]!.split(".").pop() ?? m[1]!;
  return last.replace(/["`[\]]/g, "") || null;
}

/** The collection a logged `find_documents` call named. */
function collectionIn(request: string | undefined): string | null {
  try {
    const call = JSON.parse(request ?? "") as { collection?: unknown };
    return typeof call.collection === "string" && call.collection ? call.collection : null;
  } catch {
    return null;
  }
}

/** A title is a translation key plus the values it interpolates. */
export interface Title {
  key: StringKey;
  vars: Record<string, string | number>;
}

/** One line saying what a call was, as the list and the detail header show it. */
export function titleOf(entry: ActivityEntry): Title {
  const table = tableIn(entry.request);
  switch (entry.tool) {
    case "list_connections":
      return entry.outcome === "ok"
        ? { key: "agents.title.listed", vars: { count: entry.names?.length ?? 0 } }
        : { key: "agents.title.listRefused", vars: {} };
    case "search":
      if (entry.outcome !== "ok") return { key: "agents.title.searchRefused", vars: {} };
      return entry.request
        ? {
            key: "agents.title.searched",
            vars: { q: entry.request, count: entry.names?.length ?? 0 },
          }
        : { key: "agents.title.listedTables", vars: { count: entry.names?.length ?? 0 } };
    case "run_query":
      if (entry.outcome !== "ok") {
        return table
          ? { key: "agents.title.queryStopped", vars: { table } }
          : { key: "agents.title.queryStoppedBare", vars: {} };
      }
      if (entry.planOnly) {
        return table
          ? { key: "agents.title.plan", vars: { table } }
          : { key: "agents.title.planBare", vars: {} };
      }
      return table
        ? { key: "agents.title.read", vars: { count: entry.sent?.rowCount ?? 0, table } }
        : { key: "agents.title.readBare", vars: { count: entry.sent?.rowCount ?? 0 } };
    case "find_documents": {
      const from = collectionIn(entry.request);
      if (entry.outcome !== "ok") {
        return from
          ? { key: "agents.title.queryStopped", vars: { table: from } }
          : { key: "agents.title.queryStoppedBare", vars: {} };
      }
      const count = entry.sent?.rowCount ?? 0;
      return from
        ? { key: "agents.title.found", vars: { count, from } }
        : { key: "agents.title.readBare", vars: { count } };
    }
    case "read_key":
      return {
        key: entry.outcome === "ok" ? "agents.title.readKey" : "agents.title.keyStopped",
        vars: { key: entry.request ?? "" },
      };
    case "propose_change": {
      const count = entry.rows ?? 0;
      switch (entry.outcome) {
        case "approved":
          return table
            ? { key: "agents.title.changed", vars: { count, table } }
            : { key: "agents.title.changedBare", vars: { count } };
        case "denied":
          return table
            ? { key: "agents.title.changeDenied", vars: { table } }
            : { key: "agents.title.changeDeniedBare", vars: {} };
        case "failed":
          return table
            ? { key: "agents.title.changeFailed", vars: { table } }
            : { key: "agents.title.changeFailedBare", vars: {} };
        default:
          return table
            ? { key: "agents.title.changeRefused", vars: { table } }
            : { key: "agents.title.changeRefusedBare", vars: {} };
      }
    }
  }
}

/** The MCP clients Settings can write a snippet for. */
export type ClientId = "claude-code" | "cursor" | "claude-desktop" | "other";

export const CLIENTS: readonly ClientId[] = ["claude-code", "cursor", "claude-desktop", "other"];

/** Quote a path for a POSIX shell only when it needs it (a space in the path,
 *  as inside a macOS `.app` bundle's name, would split the command). */
const shellQuote = (path: string): string =>
  /^[\w@%+=:,./-]+$/.test(path) ? path : "'" + path.replace(/'/g, "'\\''") + "'";

/** The command or config a user pastes into a client. `path` is the ByteTable
 *  executable; the server is started as `<path> mcp`. */
export function clientSnippet(client: ClientId, path: string): string {
  const config = JSON.stringify(
    { mcpServers: { bytetable: { command: path, args: ["mcp"] } } },
    null,
    2,
  );
  switch (client) {
    case "claude-code":
      return "claude mcp add bytetable -- " + shellQuote(path) + " mcp";
    case "cursor":
    case "claude-desktop":
      return config;
    case "other":
      return shellQuote(path) + " mcp";
  }
}

/**
 * The calls made on one connection, or every call for `null`.
 *
 * A call that names no connection (`list_connections`, or one refused before a
 * connection was found) is in the full list only. Shown under each connection
 * it would read as an agent having used that one, shared or not.
 */
export function entriesFor(entries: readonly ActivityEntry[], connectionId: string | null) {
  if (connectionId === null) return [...entries];
  return entries.filter((e) => e.connectionId === connectionId);
}

/** Case-insensitive search over what a user would look for in the list. */
export function matches(entry: ActivityEntry, needle: string): boolean {
  const q = needle.trim().toLowerCase();
  if (!q) return true;
  return [entry.tool, entry.agent, entry.request, entry.reason, ...(entry.names ?? [])].some(
    (text) => text?.toLowerCase().includes(q),
  );
}

/** A cell as text, for the read-only tables of the activity tab and the
 *  approval dialog. */
export function cellText(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

/** The dry run names an UPDATE's new value `→ <column>`. */
export const isNewValueColumn = (name: string): boolean => name.startsWith("→ ");
