// The notebook's backend for the demo's SQL connections: run one cell on the
// in-browser database and say which statements read, write or control a
// transaction. Mirrors `src-tauri/src/features/notebooks/domain.rs`. Opening
// and saving notebook files stays desktop-only.

import type { QueryResult } from "../../shared/api/engine";
import { sqliteHandlers } from "./sqlite";
import type { HandlerTable } from "./types";

export type StatementKind = "read" | "write" | "transaction";

const TRANSACTION_LEADERS = new Set([
  "begin",
  "start",
  "commit",
  "rollback",
  "end",
  "abort",
  "savepoint",
  "release",
]);

const READ_LEADERS = new Set(["select", "with", "values", "explain", "show", "describe", "desc"]);

/** The statement's first word after leading comments, lower-cased. */
function leader(sql: string): string {
  let rest = sql.trimStart();
  for (;;) {
    if (rest.startsWith("--")) {
      const nl = rest.indexOf("\n");
      rest = nl < 0 ? "" : rest.slice(nl + 1).trimStart();
    } else if (rest.startsWith("/*")) {
      const end = rest.indexOf("*/");
      rest = end < 0 ? "" : rest.slice(end + 2).trimStart();
    } else break;
  }
  return (/^[A-Za-z_]+/.exec(rest)?.[0] ?? "").toLowerCase();
}

/** Every `;`-separated part reads (a trailing write in a batch makes it a write). */
function readOnly(sql: string): boolean {
  const parts = sql.split(";").filter((p) => leader(p) !== "");
  return (
    parts.length > 0 &&
    parts.every((p) => {
      const w = leader(p);
      return READ_LEADERS.has(w) || (w === "pragma" && !/=/.test(p));
    })
  );
}

export function classify(sql: string): StatementKind {
  if (TRANSACTION_LEADERS.has(leader(sql))) return "transaction";
  return readOnly(sql) ? "read" : "write";
}

export const notebookHandlers: HandlerTable = {
  notebook_classify: (a) => (Array.isArray(a.statements) ? a.statements : []).map(classify),
  notebook_query_run: (a) => ({
    result: sqliteHandlers.query_run!({
      handleId: a.handleId,
      sql: a.sql,
      options: { rowLimit: 10_000 },
    }) as QueryResult,
  }),
  // A cell runs synchronously in the page, so there is never one to stop.
  notebook_query_cancel: () => undefined,
};
