// Notebook cells on the NoSQL engines that speak a statement language:
// Cassandra (CQL) and DynamoDB (PartiQL). What kind of statement a cell holds
// — which decides whether Run all may run it — and how its result becomes the
// notebook's table.
//
// The rules are the SQL notebook's: Run all never changes data. On DynamoDB it
// also never SCANS: a SELECT that does not pin the table's partition key reads
// (and bills) every item, so it runs only from its own cell, after a warning.
//
// Classification is deliberately conservative: anything not recognised as a
// read is a write, so Run all skips it.

import type { CellValue } from "../../shared/api/engine";
import type { Engine } from "../../shared/types";
import type { CassCqlResult } from "../browse/cassandra/api";
import type { StatementResult, TableDescriptor } from "../browse/dynamo/api";
import { orderAttributes } from "../browse/dynamo/helpers";
import type { CellLang } from "./format";

/** The cell language a workspace runs. Every engine has one now; the null is
 *  kept so a future engine can opt out of notebooks. */
export function cellLangFor(engine: Engine): CellLang | null {
  switch (engine) {
    case "cassandra":
      return "cql";
    case "dynamodb":
      return "partiql";
    case "mongodb":
      return "mongodb";
    case "redis":
      return "redis";
    case "typesense":
      return "http";
    default:
      return "sql";
  }
}

/**
 * - `read`    runs anywhere, Run all included
 * - `write`   its own Run asks first; Run all skips it
 * - `scan`    DynamoDB: a whole-table read — its own Run warns first; Run all skips it
 * - `refused` never runs from a notebook (CQL `USE`: cells run in the notebook's keyspace)
 */
export type NoSqlKind = "read" | "write" | "scan" | "refused";

/** Comments and string literals out, so a keyword inside either cannot count. */
function bare(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(--|\/\/)[^\n]*/g, " ")
    .replace(/'(?:[^']|'')*'/g, "''")
    .trim();
}

const leader = (text: string) => (/^[A-Za-z]+/.exec(bare(text))?.[0] ?? "").toUpperCase();

/** A CQL statement's kind. */
export function classifyCql(text: string): NoSqlKind {
  const verb = leader(text);
  if (verb === "SELECT" || verb === "DESCRIBE" || verb === "DESC") return "read";
  if (verb === "USE") return "refused";
  return "write";
}

/** A table's partition key, and each of its indexes' — what a Query must pin —
 *  plus its sort key, which leads the result columns after the partition key. */
export interface PartiqlKeys {
  pk: string;
  sk?: string;
  /** Index name → that index's partition key. */
  indexes: Record<string, string>;
}

/** `FROM "Orders"."byStatus"` → table + index (quotes optional). */
function fromTarget(text: string): { table: string; index: string | null } | null {
  const m = /\bFROM\s+("([^"]+)"|([A-Za-z0-9_.-]+))(\s*\.\s*("([^"]+)"|([A-Za-z0-9_.-]+)))?/i.exec(
    text,
  );
  if (!m) return null;
  return { table: m[2] ?? m[3] ?? "", index: m[6] ?? m[7] ?? null };
}

/**
 * A PartiQL statement's kind. A SELECT is a `scan` unless its WHERE pins the
 * partition key (of the table, or of the index it reads) with `=` or `IN`, and
 * has no OR — the shapes DynamoDB turns into a Query. With no key schema for
 * the table (unknown, or not loaded yet) only a SELECT with no WHERE at all is
 * called a scan: the warning must not cry wolf on every statement.
 */
export function classifyPartiql(text: string, keys: Record<string, PartiqlKeys>): NoSqlKind {
  const verb = leader(text);
  if (verb !== "SELECT") return "write";
  const sql = bare(text);
  const where = /\bWHERE\b([\s\S]*)$/i.exec(sql)?.[1];
  if (!where || !where.trim()) return "scan";
  const target = fromTarget(sql);
  const known = target ? keys[target.table] : undefined;
  if (!target || !known) return "read";
  const pk = target.index ? known.indexes[target.index] : known.pk;
  if (!pk) return "read";
  if (/\bOR\b/i.test(where)) return "scan";
  const name = pk.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pinned = new RegExp('(^|[^\\w"])"?' + name + '"?\\s*(=|\\bIN\\b)', "i").test(where);
  return pinned ? "read" : "scan";
}

/** The statement's verb, for "Run INSERT". */
export const verbOf = (text: string) => leader(text) || "STATEMENT";

/** One value as a grid cell: scalars as they are, anything nested as JSON. */
export function toCellValue(v: unknown): CellValue {
  if (v === null || v === undefined) return null;
  if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") return v;
  return JSON.stringify(v);
}

/** A run's result in the notebook's shape. */
export interface CellTable {
  columns: string[];
  rows: CellValue[][];
  rowCount: number;
  truncated?: boolean;
}

/**
 * A CQL result as a table: rows as rows, `DESCRIBE` text as one cell, a
 * keyspace/table list as one column. Null for a statement that returns no rows
 * (a write's acknowledgement), whose message is `cqlMessage`.
 */
export function cqlTable(r: CassCqlResult): CellTable | null {
  switch (r.kind) {
    case "rows": {
      const columns = r.columns.map((c) => c.name);
      return {
        columns,
        rows: r.rows.map((row) => columns.map((c) => toCellValue(row[c]))),
        rowCount: r.returned,
      };
    }
    case "ddl":
      return { columns: ["ddl"], rows: [[r.text]], rowCount: 1 };
    case "list":
      return { columns: ["name"], rows: r.items.map((i) => [i]), rowCount: r.items.length };
    default:
      return null;
  }
}

/** The acknowledgement a row-less CQL statement returns, if any. */
export const cqlMessage = (r: CassCqlResult): string | null =>
  r.kind === "ok" ? r.message : r.kind === "use" ? r.keyspace : null;

/** Every table's keys, from the table list — what the scan check and the
 *  result's column order read. */
export function partiqlKeysOf(tables: readonly TableDescriptor[]): Record<string, PartiqlKeys> {
  const keys: Record<string, PartiqlKeys> = {};
  for (const tb of tables) {
    const indexes: Record<string, string> = {};
    for (const ix of [...tb.gsis, ...tb.lsis]) indexes[ix.name] = ix.pk;
    keys[tb.name] = {
      pk: tb.keySchema.pk,
      ...(tb.keySchema.sk ? { sk: tb.keySchema.sk } : {}),
      indexes,
    };
  }
  return keys;
}

/** The key schema of the table a PartiQL statement reads (its own keys even
 *  when it reads through an index), or null when the table is not known. */
export function partiqlKeySchemaFor(
  text: string,
  keys: Record<string, PartiqlKeys>,
): { pk: string; sk?: string } | null {
  const target = fromTarget(bare(text));
  const known = target ? keys[target.table] : undefined;
  return known ? { pk: known.pk, ...(known.sk ? { sk: known.sk } : {}) } : null;
}

/**
 * A PartiQL result as a table. Only the first page comes back, so a result
 * with a continuation token is marked truncated.
 *
 * Columns in the DynamoDB grid's order (`orderAttributes`): partition key,
 * sort key, then every other attribute A–Z — so a cell reads like the table's
 * own tab. With the keys unknown, everything is simply A–Z.
 */
export function partiqlTable(
  r: StatementResult,
  keySchema: { pk: string; sk?: string } | null = null,
): CellTable {
  // Items are schemaless: the backend's columns, plus any attribute it missed.
  const seen = [...r.columns];
  for (const item of r.items)
    for (const k of Object.keys(item)) if (!seen.includes(k)) seen.push(k);
  const columns = orderAttributes(seen, keySchema ?? { pk: "" });
  return {
    columns,
    rows: r.items.map((item) =>
      columns.map((c) => toCellValue((item as Record<string, unknown>)[c])),
    ),
    rowCount: r.items.length,
    truncated: !!r.nextToken,
  };
}
