// In-browser SQL backend for the demo, on sql.js. Serves two connections:
// ByteShop (SQLite, `test-fixtures/byteshop.db` in schema `main`) and Billing
// (presented as MySQL: an attached `billing` schema with MySQL type names,
// backtick quoting and a few MySQL functions — see `mysql.ts`).
//
// Mirrors the Rust adapter in `src-tauri/src/engines/sqlite/` closely enough
// that the renderer cannot tell the difference: identifier quoting, the M5
// filter compilation (bound params, LIKE with `ESCAPE '\'`), full-pk targeting
// for edits/deletes, and the values-inlined display statement for the edit
// toast. Writes land in the in-memory database and vanish on reload.

import type { Database, SqlValue } from "sql.js";

import type {
  AlterOp,
  CellValue,
  ColumnInfo,
  ColumnMeta,
  ColumnStats,
  ColumnStatsRequest,
  Condition,
  DbObjectDefinition,
  DbObjectInfo,
  DbObjectKind,
  DeleteRowsRequest,
  DeleteRowsResult,
  FetchRowsRequest,
  FilterSpec,
  ImportResult,
  ForeignKeyInfo,
  InboundFkInfo,
  IndexInfo,
  PkPredicate,
  QueryOptions,
  QueryResult,
  RowLookup,
  RowLookupRequest,
  RowsPage,
  SchemaInfo,
  StatementOutcome,
  TableInfo,
  TableMeta,
  UpdateCellRequest,
  UpdateResult,
} from "../../shared/api/engine";
import { desktopOnly, fail, HANDLE, type HandlerTable, type InvokeArgs } from "./types";

const DEFAULT_ROW_LIMIT = 500;
const MAX_PAGE_ROWS = 10_000;

// ---------------------------------------------------------------------------
// Connections. Each open handle maps to one sql.js database and the single
// user schema it exposes. Loaders are injected so the browser build can fetch
// the wasm + fixture by URL while tests build them from disk.
// ---------------------------------------------------------------------------

export type Dialect = "sqlite" | "mysql";

/** A canned stored routine (MySQL function/procedure) for the Objects panel. */
export interface CannedRoutine {
  name: string;
  kind: "function" | "procedure";
  returns: string | null;
  args: { mode: string | null; name: string; dataType: string }[];
  ddl: string;
}

export interface SqlConn {
  db: Database;
  /** The user schema: `main` for SQLite, the database name for MySQL. */
  schema: string;
  dialect: Dialect;
  version: string;
  routines: CannedRoutine[];
  /** Answers dialect statements SQLite can't parse (MySQL `SHOW …`), else null. */
  shim?: (db: Database, sql: string) => QueryResult | null;
}

type Loader = () => Promise<Database>;

let loader: Loader | null = null;
let opening: Promise<SqlConn> | null = null;
const conns = new Map<string, SqlConn>();

export function setSqliteLoader(next: Loader): void {
  loader = next;
}

/** Register an open SQL connection under a handle (used by the MySQL demo). */
export function registerSqlConn(handleId: string, c: SqlConn): void {
  conns.set(handleId, c);
}

export function getSqlConn(handleId: string): SqlConn | undefined {
  return conns.get(handleId);
}

/** Open (or reuse) the ByteShop SQLite database. Called by `connection_open`. */
export async function openSqlite(): Promise<Database> {
  const existing = conns.get(HANDLE.sqlite);
  if (existing) return existing.db;
  if (!loader) fail("io", "The demo database loader is not configured.");
  opening ??= loader().then((db) => {
    const v = db.exec("select sqlite_version()")[0]?.values[0]?.[0];
    const c: SqlConn = {
      db,
      schema: "main",
      dialect: "sqlite",
      version: typeof v === "string" ? `SQLite ${v}` : "SQLite 3",
      routines: [],
    };
    conns.set(HANDLE.sqlite, c);
    return c;
  });
  try {
    return (await opening).db;
  } finally {
    opening = null;
  }
}

export function sqliteVersion(): string {
  return conns.get(HANDLE.sqlite)?.version ?? "SQLite 3";
}

// Scratch databases: an empty `:memory:` database per open, which is what the
// data-file viewer loads a CSV into. Unlike ByteShop's fixed handle, each one is
// its own, and closing it frees it.
const SCRATCH_PREFIX = "demo-scratch-";
let scratchFactory: Loader | null = null;
let scratchSeq = 0;

export function setScratchFactory(next: Loader): void {
  scratchFactory = next;
}

export async function openScratch(): Promise<{ handleId: string; version: string }> {
  if (!scratchFactory) fail("io", "The demo database loader is not configured.");
  const db = await scratchFactory();
  const handleId = SCRATCH_PREFIX + ++scratchSeq;
  const version = `SQLite ${String(db.exec("select sqlite_version()")[0]?.values[0]?.[0] ?? 3)}`;
  conns.set(handleId, { db, schema: "main", dialect: "sqlite", version, routines: [] });
  return { handleId, version };
}

/** Free a scratch database. The demo's own connections outlive their workspace. */
export function closeScratch(handleId: string): void {
  if (!handleId.startsWith(SCRATCH_PREFIX)) return;
  conns.get(handleId)?.db.close();
  conns.delete(handleId);
}

/** Drop the in-memory databases; the next open reloads the pristine fixture. */
export function resetSqlite(): void {
  conns.get(HANDLE.sqlite)?.db.close();
  conns.delete(HANDLE.sqlite);
  for (const handleId of [...conns.keys()]) closeScratch(handleId);
}

// The connection the current handler is serving. Every handler is synchronous
// and starts with `conn(handleId)`, so this is set for exactly the duration of
// one handler call — it lets the helpers below quote and qualify for the right
// dialect and schema without threading a parameter through all of them.
let cur: SqlConn;

/**
 * The statements a staged structure batch implies, in the connection's
 * dialect: what the "Review SQL" list shows. A simplified port of the Rust
 * renderers (one statement per change; no SQLite table rebuilds).
 */
function alterStatements(table: unknown, ops: AlterOp[]): string[] {
  const mysql = cur?.dialect === "mysql";
  const ident = quoteIdent;
  const t = ident(String(table));
  const def = (d: string | null) => (d === null ? "NULL" : d);
  return ops.map((o) => {
    switch (o.op) {
      case "addColumn":
        return `ALTER TABLE ${t} ADD COLUMN ${ident(o.name)} ${o.dataType}${o.nullable ? "" : " NOT NULL"}${o.default !== null ? ` DEFAULT ${o.default}` : ""};`;
      case "renameColumn":
        return `ALTER TABLE ${t} RENAME COLUMN ${ident(o.from)} TO ${ident(o.to)};`;
      case "changeType":
        return mysql
          ? `ALTER TABLE ${t} MODIFY COLUMN ${ident(o.column)} ${o.newType};`
          : `ALTER TABLE ${t} ALTER COLUMN ${ident(o.column)} TYPE ${o.newType};`;
      case "setNullable":
        return mysql
          ? `ALTER TABLE ${t} MODIFY COLUMN ${ident(o.column)} ${o.nullable ? "NULL" : "NOT NULL"};`
          : `ALTER TABLE ${t} ALTER COLUMN ${ident(o.column)} ${o.nullable ? "DROP" : "SET"} NOT NULL;`;
      case "setDefault":
        return o.default === null
          ? `ALTER TABLE ${t} ALTER COLUMN ${ident(o.column)} DROP DEFAULT;`
          : `ALTER TABLE ${t} ALTER COLUMN ${ident(o.column)} SET DEFAULT ${def(o.default)};`;
      case "setComment":
        return `ALTER TABLE ${t} MODIFY COLUMN ${ident(o.column)} COMMENT '${(o.comment ?? "").replace(/'/g, "''")}';`;
      case "dropColumn":
        return `ALTER TABLE ${t} DROP COLUMN ${ident(o.name)};`;
      case "addIndex":
        return `CREATE ${o.unique ? "UNIQUE " : ""}INDEX ${ident(o.name)} ON ${t} (${o.columns.map(ident).join(", ")});`;
      case "dropIndex":
        return mysql ? `DROP INDEX ${ident(o.name)} ON ${t};` : `DROP INDEX ${ident(o.name)};`;
      case "addForeignKey":
        return `ALTER TABLE ${t} ADD CONSTRAINT ${ident(o.name)} FOREIGN KEY (${o.columns.map(ident).join(", ")}) REFERENCES ${ident(o.refTable)} (${o.refColumns.map(ident).join(", ")})${o.onDelete ? ` ON DELETE ${o.onDelete}` : ""};`;
      case "dropForeignKey":
        return mysql
          ? `ALTER TABLE ${t} DROP FOREIGN KEY ${ident(o.name)};`
          : `ALTER TABLE ${t} DROP CONSTRAINT ${ident(o.name)};`;
    }
  });
}

function conn(handleId: unknown): Database {
  const c = typeof handleId === "string" ? conns.get(handleId) : undefined;
  if (!c) fail("notFound", "Connection is not open.");
  cur = c;
  return c.db;
}

// ---------------------------------------------------------------------------
// SQL helpers (mirrors `engines/sqlite/sql.rs`).
// ---------------------------------------------------------------------------

export function quoteIdent(name: string): string {
  if (cur?.dialect === "mysql") return `\`${name.replace(/`/g, "``")}\``;
  return `"${name.replace(/"/g, '""')}"`;
}

/** The current connection's schema, quoted — prefixes pragmas and sqlite_master. */
function qs(): string {
  return quoteIdent(cur.schema);
}

function qualified(schema: string, table: string): string {
  return `${quoteIdent(schema)}.${quoteIdent(table)}`;
}

function sqlLiteral(value: CellValue): string {
  if (value === null) return "NULL";
  if (typeof value === "boolean") return value ? "1" : "0";
  if (typeof value === "number") return String(value);
  return `'${value.replace(/'/g, "''")}'`;
}

function toSql(value: CellValue): SqlValue {
  if (typeof value === "boolean") return value ? 1 : 0;
  return value;
}

function toCell(value: SqlValue): CellValue {
  if (value instanceof Uint8Array) {
    return "0x" + Array.from(value, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  return value;
}

function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (ch) => "\\" + ch);
}

function ensureSchema(schema: string): void {
  if (schema !== cur.schema) fail("notFound", `Schema '${schema}' does not exist.`);
}

function tableNames(d: Database): string[] {
  const res = d.exec(
    `select name from ${qs()}.sqlite_master where type = 'table' and name not like 'sqlite_%' order by name`,
  );
  return (res[0]?.values ?? []).map((r) => String(r[0]));
}

function ensureTable(d: Database, schema: string, table: string): void {
  ensureSchema(schema);
  if (!tableNames(d).includes(table)) {
    fail("notFound", `Table '${table}' does not exist in schema '${schema}'.`);
  }
}

interface PragmaColumn {
  name: string;
  type: string;
  notnull: boolean;
  dflt: string | null;
  pk: number;
}

function pragmaColumns(d: Database, table: string): PragmaColumn[] {
  const res = d.exec(`pragma ${qs()}.table_info(${quoteIdent(table)})`)[0];
  return (res?.values ?? []).map((r) => ({
    name: String(r[1]),
    type: String(r[2] ?? ""),
    notnull: r[3] === 1,
    dflt: r[4] === null ? null : String(r[4]),
    pk: Number(r[5]),
  }));
}

function validateColumn(d: Database, table: string, column: string): PragmaColumn {
  const col = pragmaColumns(d, table).find((c) => c.name === column);
  if (!col) fail("invalid", `Column '${column}' does not exist on table '${table}'.`);
  return col;
}

/** Run a statement and collect every row. */
function all(d: Database, sql: string, params: SqlValue[] = []): SqlValue[][] {
  const stmt = d.prepare(sql);
  try {
    stmt.bind(params);
    const rows: SqlValue[][] = [];
    while (stmt.step()) rows.push(stmt.get());
    return rows;
  } finally {
    stmt.free();
  }
}

function dbError(err: unknown): never {
  fail("database", err instanceof Error ? err.message : String(err));
}

// ---------------------------------------------------------------------------
// Filters (M5) — compile to bound-parameter WHERE, like `where_clause`.
// ---------------------------------------------------------------------------

interface Where {
  sql: string;
  params: SqlValue[];
}

function scalar(c: Condition): CellValue {
  if (c.value === null || Array.isArray(c.value)) {
    fail("invalid", `Filter on '${c.column}' needs a single value.`);
  }
  return c.value;
}

function compileCondition(d: Database, table: string, c: Condition, params: SqlValue[]): string {
  validateColumn(d, table, c.column);
  const col = quoteIdent(c.column);
  const cmp: Partial<Record<Condition["op"], string>> = {
    eq: "=",
    ne: "<>",
    gt: ">",
    gte: ">=",
    lt: "<",
    lte: "<=",
  };
  const op = cmp[c.op];
  if (op) {
    params.push(toSql(scalar(c)));
    return `${col} ${op} ?`;
  }
  switch (c.op) {
    case "contains":
    case "notContains":
    case "beginsWith":
    case "endsWith": {
      const text = escapeLike(String(scalar(c)));
      const pattern =
        c.op === "beginsWith" ? `${text}%` : c.op === "endsWith" ? `%${text}` : `%${text}%`;
      params.push(pattern);
      const keyword = c.op === "notContains" ? "NOT LIKE" : "LIKE";
      return `${col} ${keyword} ? ESCAPE '\\'`;
    }
    case "inList": {
      const list = Array.isArray(c.value) ? c.value : [scalar(c)];
      if (list.length === 0) return "0";
      for (const v of list) params.push(toSql(v));
      return `${col} IN (${list.map(() => "?").join(", ")})`;
    }
    case "isNull":
      return `${col} IS NULL`;
    case "isNotNull":
      return `${col} IS NOT NULL`;
    default:
      return fail("invalid", `Unsupported filter operator '${c.op}'.`);
  }
}

function whereClause(d: Database, table: string, filter: FilterSpec | null | undefined): Where {
  if (!filter) return { sql: "", params: [] };
  if (filter.mode === "raw") {
    const body = filter.sql.trim();
    return { sql: body ? ` WHERE ${body}` : "", params: [] };
  }
  if (filter.items.length === 0) return { sql: "", params: [] };
  const params: SqlValue[] = [];
  const parts = filter.items.map((c) => compileCondition(d, table, c, params));
  const joiner = filter.combinator === "or" ? " OR " : " AND ";
  return { sql: ` WHERE ${parts.map((p) => `(${p})`).join(joiner)}`, params };
}

function pkWhere(d: Database, table: string, pk: PkPredicate[]): Where {
  const pkCols = pragmaColumns(d, table)
    .filter((c) => c.pk > 0)
    .map((c) => c.name);
  if (pkCols.length === 0) {
    fail("invalid", `Table '${table}' has no primary key, so its rows can't be edited safely.`);
  }
  const given = new Set(pk.map((p) => p.column));
  if (pkCols.some((c) => !given.has(c)) || pk.some((p) => !pkCols.includes(p.column))) {
    fail(
      "invalid",
      `The edit must identify the row by its full primary key (${pkCols.join(", ")}).`,
    );
  }
  return {
    sql: pk.map((p) => `${quoteIdent(p.column)} = ?`).join(" AND "),
    params: pk.map((p) => toSql(p.value)),
  };
}

// ---------------------------------------------------------------------------
// Introspection.
// ---------------------------------------------------------------------------

function schemas(d: Database): SchemaInfo[] {
  return [{ name: cur.schema, tableCount: tableNames(d).length, isSystem: false }];
}

function tables(d: Database, schema: string): TableInfo[] {
  ensureSchema(schema);
  return tableNames(d).map((name) => {
    const count = all(d, `select count(*) from ${qualified(cur.schema, name)}`)[0]?.[0];
    const rows = typeof count === "number" ? count : null;
    if (cur.dialect !== "mysql") return { name, approxRowCount: rows };
    // MySQL's catalog reports storage facts; give plausible InnoDB numbers.
    const dataBytes = 16_384 * Math.max(1, Math.ceil(((rows ?? 0) * 96) / 16_384));
    const indexBytes = 16_384 * Math.max(1, foreignKeys(d, name).length);
    return {
      name,
      approxRowCount: rows,
      dataBytes,
      indexBytes,
      totalBytes: dataBytes + indexBytes,
      engine: "InnoDB",
      collation: "utf8mb4_0900_ai_ci",
    };
  });
}

function foreignKeys(d: Database, table: string): ForeignKeyInfo[] {
  const rows = d.exec(`pragma ${qs()}.foreign_key_list(${quoteIdent(table)})`)[0]?.values ?? [];
  const byId = new Map<number, ForeignKeyInfo>();
  for (const r of rows) {
    const id = Number(r[0]);
    const entry = byId.get(id) ?? {
      name: null,
      columns: [],
      refTable: String(r[2]),
      refColumns: [],
      onUpdate: r[5] === null ? null : String(r[5]),
      onDelete: r[6] === null ? null : String(r[6]),
    };
    entry.columns.push(String(r[3]));
    entry.refColumns.push(r[4] === null ? "" : String(r[4]));
    byId.set(id, entry);
  }
  return [...byId.values()];
}

function tableMeta(d: Database, schema: string, table: string): TableMeta {
  ensureTable(d, schema, table);
  const cols = pragmaColumns(d, table);
  const fks = foreignKeys(d, table);
  const pkCount = cols.filter((c) => c.pk > 0).length;

  const columns: ColumnInfo[] = cols.map((c) => {
    const fk = fks.find((f) => f.columns.length === 1 && f.columns[0] === c.name);
    return {
      name: c.name,
      dataType: displayType(c.type),
      nullable: !c.notnull && c.pk === 0,
      pk: c.pk > 0,
      default: c.dflt,
      fk: fk ? { table: fk.refTable, column: fk.refColumns[0] ?? "" } : null,
      comment: null,
      autoIncrement: pkCount === 1 && c.pk > 0 && c.type.toUpperCase() === "INTEGER",
    };
  });

  const indexes: IndexInfo[] = (
    d.exec(`pragma ${qs()}.index_list(${quoteIdent(table)})`)[0]?.values ?? []
  ).map((r) => {
    const name = String(r[1]);
    const idxCols = (d.exec(`pragma ${qs()}.index_info(${quoteIdent(name)})`)[0]?.values ?? []).map(
      (ic) => String(ic[2]),
    );
    return {
      name,
      columns: idxCols,
      unique: r[2] === 1,
      primary: r[3] === "pk",
      origin: String(r[3]),
    };
  });
  // A rowid-alias primary key has no index row; the structure view still
  // expects the implicit pk index (Rust adds it the same way).
  if (pkCount > 0 && !indexes.some((i) => i.primary)) {
    indexes.unshift({
      name: cur.dialect === "mysql" ? "PRIMARY" : `${table}_pkey`,
      columns: cols
        .filter((c) => c.pk > 0)
        .sort((a, b) => a.pk - b.pk)
        .map((c) => c.name),
      unique: true,
      primary: true,
      origin: "pk",
    });
  }

  const referencedBy: InboundFkInfo[] = [];
  for (const other of tableNames(d)) {
    for (const fk of foreignKeys(d, other)) {
      if (fk.refTable !== table) continue;
      referencedBy.push({
        table: other,
        columns: fk.columns,
        refColumns: fk.refColumns,
        onDelete: fk.onDelete,
      });
    }
  }

  const ddl = all(d, `select sql from ${qs()}.sqlite_master where type = 'table' and name = ?`, [
    table,
  ])[0]?.[0];
  return {
    columns,
    comment: null,
    indexes,
    foreignKeys: fks,
    referencedBy,
    ddl:
      cur.dialect === "mysql"
        ? mysqlDdl(table, columns, indexes, fks)
        : typeof ddl === "string"
          ? ddl
          : null,
  };
}

/**
 * The declared type as the engine would report it. The MySQL demo's id columns
 * are SQLite `INTEGER PRIMARY KEY` (so they auto-assign); MySQL calls that `int`.
 */
function displayType(type: string): string {
  return cur.dialect === "mysql" && type.toUpperCase() === "INTEGER" ? "int" : type;
}

/** `SHOW CREATE TABLE`-style DDL for the MySQL demo's Structure view. */
function mysqlDdl(
  table: string,
  columns: ColumnInfo[],
  indexes: IndexInfo[],
  fks: ForeignKeyInfo[],
): string {
  const lines = columns.map((c) => {
    let line = `  ${quoteIdent(c.name)} ${c.dataType}`;
    if (!c.nullable) line += " NOT NULL";
    if (c.autoIncrement) line += " AUTO_INCREMENT";
    else if (c.default != null) line += ` DEFAULT ${c.default}`;
    return line;
  });
  for (const i of indexes) {
    const cols = i.columns.map(quoteIdent).join(",");
    if (i.primary) lines.push(`  PRIMARY KEY (${cols})`);
    else lines.push(`  ${i.unique ? "UNIQUE KEY" : "KEY"} ${quoteIdent(i.name)} (${cols})`);
  }
  fks.forEach((f, n) => {
    const name = quoteIdent(`${table}_ibfk_${n + 1}`);
    const cols = f.columns.map(quoteIdent).join(",");
    const refs = f.refColumns.map(quoteIdent).join(",");
    let line = `  CONSTRAINT ${name} FOREIGN KEY (${cols}) REFERENCES ${quoteIdent(f.refTable)} (${refs})`;
    if (f.onDelete && f.onDelete !== "NO ACTION") line += ` ON DELETE ${f.onDelete}`;
    lines.push(line);
  });
  return (
    `CREATE TABLE ${quoteIdent(table)} (\n${lines.join(",\n")}\n) ` +
    "ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci"
  );
}

function columnMetaFor(d: Database, table: string, names: string[]): ColumnMeta[] {
  const types = new Map(pragmaColumns(d, table).map((c) => [c.name, displayType(c.type)]));
  return names.map((name) => ({ name, typeHint: types.get(name) ?? "" }));
}

/** Best-effort type hint for ad-hoc query columns (sql.js has no decl_type). */
function isJsonText(v: SqlValue): boolean {
  if (typeof v !== "string" || !/^\s*[[{]/.test(v)) return false;
  try {
    return typeof JSON.parse(v) === "object";
  } catch {
    return false;
  }
}

function inferHints(names: string[], rows: SqlValue[][]): ColumnMeta[] {
  return names.map((name, i) => {
    const values = rows.map((r) => r[i]).filter((v) => v !== null && v !== undefined);
    let typeHint = "";
    // Name the inferred type the way the connection's engine would.
    const types =
      cur?.dialect === "mysql"
        ? { int: "BIGINT", real: "DOUBLE", text: "VARCHAR", blob: "BLOB" }
        : { int: "INTEGER", real: "REAL", text: "TEXT", blob: "BLOB" };
    if (values.length > 0 && values.every((v) => typeof v === "number")) {
      typeHint = values.every((v) => Number.isInteger(v)) ? types.int : types.real;
    } else if (cur?.dialect === "mysql" && values.length > 0 && values.every(isJsonText)) {
      // MySQL reports a json column's type; every value an object/array is
      // the closest the result alone can tell (the grid then offers its viewer).
      typeHint = "JSON";
    } else if (values.some((v) => typeof v === "string")) {
      typeHint = types.text;
    } else if (values.some((v) => v instanceof Uint8Array)) {
      typeHint = types.blob;
    }
    return { name, typeHint };
  });
}

// ---------------------------------------------------------------------------
// Reads.
// ---------------------------------------------------------------------------

function rowsFetch(d: Database, req: FetchRowsRequest): RowsPage {
  const started = performance.now();
  ensureTable(d, req.schema, req.table);
  const where = whereClause(d, req.table, req.filter);
  let order = "";
  if (req.sort) {
    validateColumn(d, req.table, req.sort.column);
    order = ` ORDER BY ${quoteIdent(req.sort.column)} ${req.sort.direction === "desc" ? "DESC" : "ASC"}`;
  }
  const limit = Math.max(0, Math.min(req.limit, MAX_PAGE_ROWS));
  const offset = Math.max(0, req.offset);
  const from = qualified(req.schema, req.table);
  let rows: SqlValue[][];
  let names: string[];
  try {
    const stmt = d.prepare(`SELECT * FROM ${from}${where.sql}${order} LIMIT ? OFFSET ?`);
    try {
      stmt.bind([...where.params, limit, offset]);
      names = stmt.getColumnNames();
      rows = [];
      while (stmt.step()) rows.push(stmt.get());
    } finally {
      stmt.free();
    }
  } catch (err) {
    if (err && typeof err === "object" && "kind" in err) throw err;
    dbError(err);
  }
  let totalRows: number | null = null;
  if (!req.skipCount) {
    const count = all(d, `SELECT COUNT(*) FROM ${from}${where.sql}`, where.params)[0]?.[0];
    totalRows = typeof count === "number" ? count : null;
  }
  return {
    columns: columnMetaFor(d, req.table, names),
    rows: rows.map((r) => r.map(toCell)),
    offset,
    limit,
    totalRows,
    elapsedMs: Math.round(performance.now() - started),
  };
}

function rowLookup(d: Database, req: RowLookupRequest): RowLookup {
  ensureTable(d, req.schema, req.table);
  validateColumn(d, req.table, req.column);
  const from = qualified(req.schema, req.table);
  const names = pragmaColumns(d, req.table).map((c) => c.name);
  if (req.value === null)
    return { columns: columnMetaFor(d, req.table, names), row: null, matchCount: 0 };
  const where = `${quoteIdent(req.column)} = ?`;
  const value = toSql(req.value);
  const row = all(d, `SELECT * FROM ${from} WHERE ${where} LIMIT 1`, [value])[0];
  const count = all(d, `SELECT COUNT(*) FROM ${from} WHERE ${where}`, [value])[0]?.[0];
  return {
    columns: columnMetaFor(d, req.table, names),
    row: row ? row.map(toCell) : null,
    matchCount: typeof count === "number" ? count : 0,
  };
}

function columnStats(d: Database, req: ColumnStatsRequest): ColumnStats {
  ensureTable(d, req.schema, req.table);
  const col = validateColumn(d, req.table, req.column);
  const where = whereClause(d, req.table, req.filter);
  const c = quoteIdent(req.column);
  const from = qualified(req.schema, req.table);
  const [total, distinct, nulls, min, max] = all(
    d,
    `SELECT COUNT(*), COUNT(DISTINCT ${c}), SUM(${c} IS NULL), MIN(${c}), MAX(${c}) FROM ${from}${where.sql}`,
    where.params,
  )[0] ?? [0, 0, 0, null, null];
  const numeric = /INT|REAL|NUM|DEC|FLOA|DOUB/i.test(col.type);
  let avg: number | null = null;
  if (numeric) {
    const a = all(d, `SELECT AVG(${c}) FROM ${from}${where.sql}`, where.params)[0]?.[0];
    avg = typeof a === "number" ? a : null;
  }
  // Parenthesise the filter body so an OR filter can't swallow the NOT NULL.
  const body = where.sql.replace(/^ WHERE /, "");
  const notNull = body ? ` WHERE (${body}) AND ${c} IS NOT NULL` : ` WHERE ${c} IS NOT NULL`;
  const top = all(
    d,
    `SELECT ${c}, COUNT(*) AS n FROM ${from}${notNull} GROUP BY ${c} ORDER BY n DESC LIMIT 5`,
    where.params,
  ).map((r) => ({ value: toCell(r[0] ?? null), count: Number(r[1]) }));
  return {
    total: Number(total),
    distinct: Number(distinct),
    nulls: Number(nulls ?? 0),
    min: toCell(min ?? null),
    max: toCell(max ?? null),
    avg,
    numeric,
    top,
  };
}

export function runQuery(d: Database, sql: string, options?: QueryOptions): QueryResult {
  const shimmed = cur?.shim?.(d, sql);
  if (shimmed) return shimmed;
  const started = performance.now();
  const rowLimit = options?.rowLimit ?? DEFAULT_ROW_LIMIT;
  let stmt;
  try {
    stmt = d.prepare(sql);
  } catch (err) {
    dbError(err);
  }
  try {
    const names = stmt.getColumnNames();
    const rows: SqlValue[][] = [];
    let truncated = false;
    while (stmt.step()) {
      if (rows.length >= rowLimit) {
        truncated = true;
        break;
      }
      rows.push(stmt.get());
    }
    return {
      columns: inferHints(names, rows),
      rows: rows.map((r) => r.map(toCell)),
      rowCount: rows.length,
      truncated,
      elapsedMs: Math.round(performance.now() - started),
    };
  } catch (err) {
    dbError(err);
  } finally {
    stmt.free();
  }
}

/** Run a script the way the editor's multi-statement run does: one outcome each. */
function runBatch(d: Database, statements: string[], options?: QueryOptions): StatementOutcome[] {
  return statements.map((sql) => {
    try {
      return { sql, result: runQuery(d, sql, options), error: null };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { sql, result: null, error: message };
    }
  });
}

// ---------------------------------------------------------------------------
// Writes.
// ---------------------------------------------------------------------------

function rowUpdate(d: Database, req: UpdateCellRequest): UpdateResult {
  ensureTable(d, req.schema, req.table);
  validateColumn(d, req.table, req.column);
  const where = pkWhere(d, req.table, req.pk);
  const target = qualified(req.schema, req.table);
  try {
    d.run(`UPDATE ${target} SET ${quoteIdent(req.column)} = ? WHERE ${where.sql}`, [
      toSql(req.value),
      ...where.params,
    ]);
  } catch (err) {
    dbError(err);
  }
  const affected = d.getRowsModified();
  if (affected === 0) {
    fail("notFound", "No row matched — it may have been changed or deleted. Refresh and retry.");
  }
  const set = `${quoteIdent(req.column)} = ${sqlLiteral(req.value)}`;
  const display = req.pk
    .map((p) => `${quoteIdent(p.column)} = ${sqlLiteral(p.value)}`)
    .join(" AND ");
  return { affected, statement: `UPDATE ${target} SET ${set} WHERE ${display}` };
}

function rowsDelete(d: Database, req: DeleteRowsRequest): DeleteRowsResult {
  ensureTable(d, req.schema, req.table);
  const target = qualified(req.schema, req.table);
  let deleted = 0;
  d.run("BEGIN");
  try {
    for (const pk of req.rows) {
      const where = pkWhere(d, req.table, pk);
      d.run(`DELETE FROM ${target} WHERE ${where.sql}`, where.params);
      deleted += d.getRowsModified();
    }
    d.run("COMMIT");
  } catch (err) {
    d.run("ROLLBACK");
    if (err && typeof err === "object" && "kind" in err) throw err;
    dbError(err);
  }
  return { deleted };
}

/**
 * Run a multi-statement script atomically (`execute_script_text`): the grid's
 * save bar commits staged edits this way. Like the Rust adapter, everything
 * runs in one transaction and a failure rolls the whole script back.
 */
function executeScript(d: Database, schema: string, sql: string): ImportResult {
  ensureSchema(schema);
  let statements = 0;
  d.run("BEGIN");
  try {
    for (const stmt of d.iterateStatements(sql)) {
      try {
        while (stmt.step()) {
          /* drain any rows */
        }
      } finally {
        stmt.free();
      }
      statements++;
    }
    d.run("COMMIT");
  } catch (err) {
    d.run("ROLLBACK");
    dbError(err);
  }
  return { statements };
}

// ---------------------------------------------------------------------------
// Schema objects (SQLite: views + triggers).
// ---------------------------------------------------------------------------

function emptyObject(name: string, kind: DbObjectKind): DbObjectInfo {
  return {
    name,
    kind,
    detail: null,
    owner: null,
    modified: null,
    returns: null,
    language: null,
    volatility: null,
    argCount: null,
    table: null,
    timing: null,
    events: [],
    enabled: null,
    approxRows: null,
    size: null,
    dependsOn: [],
  };
}

function listObjects(d: Database, schema: string, kind: DbObjectKind): DbObjectInfo[] {
  ensureSchema(schema);
  if (kind === "function" || kind === "procedure") {
    return cur.routines
      .filter((r) => r.kind === kind)
      .map((r) => ({
        ...emptyObject(r.name, kind),
        owner: "app@%",
        returns: r.returns,
        language: "SQL",
        argCount: r.args.length,
      }));
  }
  if (kind !== "view" && kind !== "trigger") return [];
  return all(d, `select name, tbl_name from ${qs()}.sqlite_master where type = ? order by name`, [
    kind,
  ]).map((r) => {
    const info = emptyObject(String(r[0]), kind);
    if (kind === "trigger") {
      info.detail = String(r[1]);
      info.table = String(r[1]);
    }
    return info;
  });
}

function objectDefinition(d: Database, kind: DbObjectKind, name: string): DbObjectDefinition {
  const routine = cur.routines.find((r) => r.kind === kind && r.name === name);
  if (routine) {
    return {
      name,
      kind,
      ddl: routine.ddl,
      comment: null,
      returns: routine.returns,
      language: "SQL",
      volatility: null,
      args: routine.args,
      table: null,
      timing: null,
      events: [],
      level: null,
      enabled: null,
      populated: null,
      approxRows: null,
      size: null,
      dependsOn: [],
    };
  }
  const row = all(
    d,
    `select sql, tbl_name from ${qs()}.sqlite_master where type = ? and name = ?`,
    [kind, name],
  )[0];
  if (!row) fail("notFound", `${kind} '${name}' does not exist.`);
  return {
    name,
    kind,
    ddl: String(row[0] ?? ""),
    comment: null,
    returns: null,
    language: null,
    volatility: null,
    args: [],
    table: kind === "trigger" ? String(row[1]) : null,
    timing: null,
    events: [],
    level: null,
    enabled: null,
    populated: null,
    approxRows: null,
    size: null,
    dependsOn: [],
  };
}

// ---------------------------------------------------------------------------
// Command table. Every handler is keyed by the Tauri command name and takes the
// exact invoke args the renderer sends (see `src/shared/api/engine.ts`).
// ---------------------------------------------------------------------------

export const sqliteHandlers: HandlerTable = {
  connection_schemas: (a: InvokeArgs) => schemas(conn(a.handleId)),
  connection_tables: (a) => tables(conn(a.handleId), a.schema),
  table_meta: (a) => tableMeta(conn(a.handleId), a.schema, a.table),
  rows_fetch: (a) => rowsFetch(conn(a.handleId), a.req),
  row_lookup: (a) => rowLookup(conn(a.handleId), a.req),
  column_stats: (a) => columnStats(conn(a.handleId), a.req),
  query_run: (a) => runQuery(conn(a.handleId), a.sql, a.options),
  query_run_batch: (a) => runBatch(conn(a.handleId), a.statements, a.options),
  row_update: (a) => rowUpdate(conn(a.handleId), a.req),
  rows_delete: (a) => rowsDelete(conn(a.handleId), a.req),
  execute_script_text: (a) => executeScript(conn(a.handleId), a.schema, a.sql),
  list_objects: (a) => listObjects(conn(a.handleId), a.schema, a.kind),
  object_definition: (a) => objectDefinition(conn(a.handleId), a.kind, a.name),
  truncate_table: () => desktopOnly("Truncating tables"),
  drop_table: () => desktopOnly("Dropping tables"),
  alter_preview: (a) => {
    conn(a.handleId);
    return { statements: alterStatements(a.table, a.ops as AlterOp[]), applied: false };
  },
  alter_apply: () => desktopOnly("Changing table structure"),
};
