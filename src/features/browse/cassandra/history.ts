// Run-history entries from the Cassandra CQL tab: the keyspace a statement ran
// in, which the drawer shows and loading it back switches to.

import type { HistoryEntry } from "../../workspaces/types";
import type { CassCqlResult } from "./api";

export interface CqlPayload {
  keyspace: string;
}

/** The keyspace a `cql-tab` (or cqlsh) entry ran in, or null if it has none. */
export function cqlKeyspaceOf(entry: HistoryEntry): string | null {
  const p = entry.payload as Partial<CqlPayload> | undefined;
  return p && typeof p.keyspace === "string" && p.keyspace ? p.keyspace : null;
}

/** Rows a CQL result returned — only reads have a count. */
export function cqlRowCount(result: CassCqlResult): number | undefined {
  return result.kind === "rows" ? result.returned : undefined;
}
