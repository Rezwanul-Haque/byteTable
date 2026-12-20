// Which statements deserve a second look before they run.
//
// A typed statement that wipes a whole table (or more) in one go is the
// classic slip: a `DELETE` fired before its `WHERE` was written, a `TRUNCATE`
// in the wrong tab. This module answers "is this one of those?" for a single
// statement, so every surface that runs free-form text (the SQL editor, the
// terminal, the CQL tab, notebook cells) can ask before sending it.
//
// Lexical on purpose, like the read-only classifier: strings, comments and
// quoted identifiers are jumped with the shared `sqlLex` scanner, and a
// keyword only counts at the nesting depth of the statement it belongs to. So
// `UPDATE t SET x = (SELECT … WHERE …)` is still an UPDATE with no WHERE — the
// one inside the subquery filters the subquery, not the update.
//
// Not a safety boundary. It catches slips, not intent: `WHERE 1 = 1` passes,
// and so does a write buried in a procedural block. The read-only workspace
// guard (Rust, `shared/readonly.rs`) is what actually refuses writes.

import type { StringKey } from "../../shared/i18n";
import { skipNonCodeOrBracket } from "./sqlLex";

export type RiskKind =
  | "updateNoWhere"
  | "deleteNoWhere"
  | "truncate"
  | "dropTable"
  | "dropDatabase"
  | "dropSchema"
  | "dropKeyspace";

/** The one-line reason shown for each kind (dialog row, notebook strip). */
export const RISK_KIND_KEYS: Record<RiskKind, StringKey> = {
  updateNoWhere: "risk.kind.updateNoWhere",
  deleteNoWhere: "risk.kind.deleteNoWhere",
  truncate: "risk.kind.truncate",
  dropTable: "risk.kind.dropTable",
  dropDatabase: "risk.kind.dropDatabase",
  dropSchema: "risk.kind.dropSchema",
  dropKeyspace: "risk.kind.dropKeyspace",
};

/**
 * Whose rules apply. CQL differs in one way that matters: Cassandra itself
 * rejects an `UPDATE` / `DELETE` without a `WHERE`, so asking about one would
 * be a confirm in front of an error. Only its `TRUNCATE` and `DROP` are risky.
 */
export type RiskDialect = "sql" | "cql";

/** A statement the user should confirm, with where it sat in the run. */
export interface RiskyStatement {
  kind: RiskKind;
  sql: string;
  /** Index into the statement list that was checked. */
  index: number;
}

interface Tok {
  /** Upper-cased keyword / bare identifier. */
  word: string;
  /** Parenthesis nesting depth the word sits at. */
  depth: number;
  /** True when this is the first word after an opening parenthesis. */
  afterOpen: boolean;
}

const WORD_START = /[A-Za-z_]/;
const WORD_CHAR = /[A-Za-z0-9_$]/;

/** The bare words of a statement with their nesting depth; strings, comments,
 *  quoted and bracketed identifiers are skipped, so `[where]` or `'where'`
 *  never reads as the keyword. */
function wordsOf(sql: string): Tok[] {
  const out: Tok[] = [];
  const n = sql.length;
  let i = 0;
  let depth = 0;
  let afterOpen = false;
  while (i < n) {
    const skip = skipNonCodeOrBracket(sql, i);
    if (skip !== null) {
      i = skip;
      afterOpen = false;
      continue;
    }
    const c = sql[i]!;
    if (c === "(") {
      depth++;
      afterOpen = true;
      i++;
      continue;
    }
    if (c === ")") {
      if (depth > 0) depth--;
      afterOpen = false;
      i++;
      continue;
    }
    if (WORD_START.test(c)) {
      let j = i + 1;
      while (j < n && WORD_CHAR.test(sql[j]!)) j++;
      // `@where` / `:where` / `1e5` are a variable, a parameter and a number,
      // not a keyword.
      const prev = i > 0 ? sql[i - 1]! : "";
      if (prev !== "@" && prev !== ":" && !WORD_CHAR.test(prev)) {
        out.push({ word: sql.slice(i, j).toUpperCase(), depth, afterOpen });
      }
      afterOpen = false;
      i = j;
      continue;
    }
    if (!/\s/.test(c)) afterOpen = false;
    i++;
  }
  return out;
}

/** Does the statement whose verb is `toks[at]` carry a `WHERE` of its own —
 *  one at the verb's depth, before that depth is left? */
function hasOwnWhere(toks: Tok[], at: number): boolean {
  const depth = toks[at]!.depth;
  for (let k = at + 1; k < toks.length; k++) {
    const t = toks[k]!;
    if (t.depth < depth) return false;
    if (t.depth === depth && t.word === "WHERE") return true;
  }
  return false;
}

/** The first words a statement proper can open with, once any `EXPLAIN …` or
 *  `WITH …` prefix is out of the way. */
const MAIN_VERBS = new Set([
  "SELECT",
  "INSERT",
  "UPDATE",
  "DELETE",
  "MERGE",
  "REPLACE",
  "VALUES",
  "TABLE",
  "TRUNCATE",
  "DROP",
]);

const DROP_KINDS: Record<string, RiskKind> = {
  TABLE: "dropTable",
  DATABASE: "dropDatabase",
  SCHEMA: "dropSchema",
  KEYSPACE: "dropKeyspace",
};

/** Index of the first depth-0 main verb at or after `from`, or -1. */
function mainVerbFrom(toks: Tok[], from: number): number {
  for (let k = from; k < toks.length; k++) {
    const t = toks[k]!;
    if (t.depth === 0 && MAIN_VERBS.has(t.word)) return k;
  }
  return -1;
}

/**
 * The risk a single statement carries, or `null` when it runs unprompted.
 *
 * Flagged:
 * - `UPDATE` / `DELETE` with no `WHERE` of its own (SQL only), including one
 *   reached through a CTE — as the main statement after `WITH …`, or as a
 *   data-modifying CTE body.
 * - `TRUNCATE`.
 * - `DROP TABLE / DATABASE / SCHEMA / KEYSPACE`. A `DROP TEMPORARY TABLE` is
 *   left alone: it can only remove session-scoped scratch data.
 *
 * `EXPLAIN <statement>` only plans, so it is not flagged — unless it says
 * `ANALYZE`, which executes the statement for real.
 */
export function riskOf(sql: string, dialect: RiskDialect = "sql"): RiskKind | null {
  const toks = wordsOf(sql);
  if (toks.length === 0) return null;
  const rowWrites = dialect === "sql";

  let at = 0;
  if (toks[0]!.word === "EXPLAIN") {
    const verb = mainVerbFrom(toks, 1);
    const withAt = toks.findIndex((t, k) => k > 0 && t.depth === 0 && t.word === "WITH");
    at = withAt !== -1 && (verb === -1 || withAt < verb) ? withAt : verb;
    if (at === -1) return null;
    if (!toks.slice(1, at).some((t) => t.word === "ANALYZE")) return null;
  }

  if (toks[at]!.word === "WITH") {
    // A data-modifying CTE body: `WITH gone AS (DELETE FROM t RETURNING *) …`.
    if (rowWrites) {
      for (let k = at + 1; k < toks.length; k++) {
        const t = toks[k]!;
        if (!t.afterOpen || t.depth === 0) continue;
        if ((t.word === "UPDATE" || t.word === "DELETE") && !hasOwnWhere(toks, k)) {
          return t.word === "UPDATE" ? "updateNoWhere" : "deleteNoWhere";
        }
      }
    }
    at = mainVerbFrom(toks, at + 1);
    if (at === -1) return null;
  }

  const head = toks[at]!;
  switch (head.word) {
    case "UPDATE":
      return rowWrites && !hasOwnWhere(toks, at) ? "updateNoWhere" : null;
    case "DELETE":
      return rowWrites && !hasOwnWhere(toks, at) ? "deleteNoWhere" : null;
    case "TRUNCATE":
      return "truncate";
    case "DROP": {
      const next = toks[at + 1]?.word;
      return (next && DROP_KINDS[next]) || null;
    }
    default:
      return null;
  }
}

/** The risky ones among `statements`, in run order. */
export function risksIn(statements: string[], dialect: RiskDialect = "sql"): RiskyStatement[] {
  const out: RiskyStatement[] = [];
  statements.forEach((sql, index) => {
    const kind = riskOf(sql, dialect);
    if (kind) out.push({ kind, sql, index });
  });
  return out;
}
