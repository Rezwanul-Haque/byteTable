// Change history (`history_*`) for the demo: an in-memory log, recording on for
// ByteShop only. On first use it is seeded from ByteShop's live rows with a few
// of today's changes — a grid price edit, an UPDATE whose third row something
// else has changed since (the "skipped" row), an added product, an already
// undone change (so Redo shows) and a structure change that can't be undone.
// Undo / redo compare each row with the database, then really run the inverse
// statements on the sql.js database in one transaction. Writes run from a SQL
// tab are recorded for simple single-table INSERT / UPDATE / DELETE.

import type {
  Change,
  CheckView,
  Entry,
  Limits,
  RowState,
  Source,
  Summary,
  Verdict,
} from "../../features/change_history/api";
import type { CellValue } from "../../shared/api/engine";
import type { Database } from "sql.js";
import { getSqlConn, quoteIdent, runQuery } from "./sqlite";
import { CONN_ID, desktopOnly, fail, HANDLE, type HandlerTable } from "./types";

const MINUTE = 60_000;
const SQL_CONNS = new Set<string>([CONN_ID.sqlite, CONN_ID.mysql]);

let entries: Entry[] = [];
let seededFor: Database | null = null;
let nextId = 1;
const recording: Record<string, boolean> = { [CONN_ID.sqlite]: true };

// ---------------------------------------------------------------------------
// Rows.
// ---------------------------------------------------------------------------

type Row = { columns: string[]; values: CellValue[] };

function select(db: Database, sql: string, params: (string | number | null)[] = []): Row[] {
  const res = db.exec(sql, params)[0];
  if (!res) return [];
  return res.values.map((v) => ({ columns: res.columns, values: v as CellValue[] }));
}

const rowById = (db: Database, table: string, id: CellValue): Row | null =>
  select(db, `SELECT * FROM ${quoteIdent(table)} WHERE "id" = ?`, [id as number])[0] ?? null;

const lit = (v: CellValue | undefined): string =>
  v === null || v === undefined
    ? "NULL"
    : typeof v === "number"
      ? String(v)
      : `'${String(v).replace(/'/g, "''")}'`;

const same = (a: CellValue | undefined, b: CellValue | undefined) =>
  JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

function change(
  table: string,
  kind: Change["kind"],
  columns: string[],
  before: CellValue[] | null,
  after: CellValue[] | null,
): Change {
  const key = [(before ?? after)?.[columns.indexOf("id")] ?? null];
  const cols =
    kind === "update" && before && after
      ? columns.filter((_, i) => !same(before[i], after[i]))
      : [];
  return { schema: "main", table, pk: ["id"], key, kind, columns, before, after, cols };
}

function entry(
  connectionId: string,
  at: number,
  source: Source,
  sql: string,
  changes: Change[],
  extra: Partial<Entry> = {},
): Entry {
  return {
    id: `demo-h${nextId++}`,
    connectionId,
    at,
    source,
    schemaName: "main",
    sql,
    verb: (sql.trim().split(/\s+/)[0] ?? "").toUpperCase(),
    changes,
    rows: changes.length,
    tables: [...new Set(changes.map((c) => c.table))],
    sideEffects: false,
    undone: [],
    history: [],
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// Seed: today's changes on ByteShop, built from (and applied to) its rows.
// ---------------------------------------------------------------------------

function seed(): void {
  const db = getSqlConn(HANDLE.sqlite)?.db;
  if (!db || db === seededFor) return;
  seededFor = db;
  entries = entries.filter((e) => e.connectionId !== CONN_ID.sqlite);
  const now = Date.now();
  const conn = CONN_ID.sqlite;
  const seeded: Entry[] = [];

  // 1. Grid: two product prices raised. The rows now hold the new prices.
  const prods = select(db, "SELECT * FROM products ORDER BY id LIMIT 2 OFFSET 2");
  if (prods.length) {
    const pi = prods[0]!.columns.indexOf("price");
    const changes = prods.map((r) => {
      const after = [...r.values];
      after[pi] = Math.round(Number(r.values[pi]) * 1.1 * 100) / 100;
      db.run(`UPDATE products SET price = ? WHERE id = ?`, [
        after[pi] as number,
        r.values[0] as number,
      ]);
      return change("products", "update", r.columns, r.values, after);
    });
    const sql = changes
      .map((c) => `UPDATE products SET price = ${lit(c.after![pi]!)} WHERE id = ${lit(c.key[0]!)};`)
      .join("\n");
    seeded.push(entry(conn, now - 12 * MINUTE, "grid", sql, changes));
  }

  // 2. A statement marked three orders shipped; since then, something else
  // moved the last one on to 'delivered' — undo leaves that row alone.
  const orders = select(db, "SELECT * FROM orders WHERE status = 'pending' ORDER BY id LIMIT 3");
  if (orders.length === 3) {
    const si = orders[0]!.columns.indexOf("status");
    const ids = orders.map((r) => r.values[0]);
    const changes = orders.map((r) => {
      const after = [...r.values];
      after[si] = "shipped";
      return change("orders", "update", r.columns, r.values, after);
    });
    db.run(`UPDATE orders SET status = 'shipped' WHERE id IN (${ids.map(lit).join(", ")})`);
    db.run(`UPDATE orders SET status = 'delivered' WHERE id = ?`, [ids[2] as number]);
    seeded.push(
      entry(
        conn,
        now - 38 * MINUTE,
        "statement",
        `UPDATE orders SET status = 'shipped'\nWHERE id IN (${ids.map(lit).join(", ")});`,
        changes,
      ),
    );
  }

  // 3. Grid: a product added.
  db.run("INSERT INTO products (sku, name, price) VALUES ('BT-DEMO-01', 'Desk mat (XL)', 24.9)");
  const added = rowById(db, "products", select(db, "SELECT last_insert_rowid()")[0]!.values[0]!);
  if (added) {
    seeded.push(
      entry(
        conn,
        now - 80 * MINUTE,
        "grid",
        "INSERT INTO products (sku, name, price) VALUES ('BT-DEMO-01', 'Desk mat (XL)', 24.9);",
        [change("products", "insert", added.columns, null, added.values)],
      ),
    );
  }

  // 4. A user deactivated, then undone — so this one offers Redo.
  const user = select(db, "SELECT * FROM users ORDER BY id LIMIT 1 OFFSET 6")[0];
  if (user) {
    const ai = user.columns.indexOf("active");
    const after = [...user.values];
    after[ai] = user.values[ai] ? 0 : 1;
    const e = entry(
      conn,
      now - 165 * MINUTE,
      "statement",
      `UPDATE users SET active = ${lit(after[ai]!)} WHERE id = ${lit(user.values[0]!)};`,
      [change("users", "update", user.columns, user.values, after)],
    );
    e.undone = [0];
    e.history = [{ what: "undo", at: now - 150 * MINUTE, rows: 1, skipped: 0 }];
    seeded.push(e);
  }

  // 5. A structure change: listed, but it can't be undone.
  seeded.push(
    entry(
      conn,
      now - 190 * MINUTE,
      "statement",
      "ALTER TABLE orders ADD COLUMN gift_note TEXT;",
      [],
      {
        cant: "structure",
        rows: null,
        tables: ["orders"],
      },
    ),
  );

  entries = [...seeded, ...entries];
}

// ---------------------------------------------------------------------------
// Check / apply.
// ---------------------------------------------------------------------------

function find(id: unknown): Entry {
  seed();
  const e = entries.find((x) => x.id === id);
  if (!e) fail("notFound", "That change is no longer in the history.");
  return e;
}

function dbFor(handleId: unknown): Database {
  const db = typeof handleId === "string" ? getSqlConn(handleId)?.db : undefined;
  if (!db) fail("notFound", "Connection is not open.");
  return db;
}

function verdictFor(db: Database, c: Change, i: number, redo: boolean, done: boolean): Verdict {
  if (done) return { i, state: "done" };
  const cur = rowById(db, c.table, c.key[0] ?? null);
  const want = redo ? c.before : c.after; // what the row should hold now
  const back = redo ? c.after : c.before; // what it goes to
  const matches = (target: CellValue[] | null, cols: string[]) =>
    !!cur &&
    !!target &&
    cols.every((col) => same(cur.values[cur.columns.indexOf(col)], target[c.columns.indexOf(col)]));
  const drift = (target: CellValue[]) =>
    c.columns
      .filter((col) => !same(cur?.values[cur.columns.indexOf(col)], target[c.columns.indexOf(col)]))
      .map((col) => ({
        col,
        now: cur?.values[cur.columns.indexOf(col)] ?? null,
        was: target[c.columns.indexOf(col)] ?? null,
      }));
  if (c.kind === "update") {
    if (!cur) return { i, state: "conflict", why: "rowGone" };
    if (matches(want, c.cols)) return { i, state: "ok" };
    if (matches(back, c.cols)) return { i, state: "noop", why: "alreadyEarlier" };
    return { i, state: "conflict", why: "changedAgain", now: drift(want!) };
  }
  // Rows that exist now: an insert's, when undoing; a delete's, when redoing.
  const present = (c.kind === "insert") !== redo;
  if (present) {
    if (!cur) return { i, state: "noop", why: "alreadyGone" };
    return matches(want, c.columns)
      ? { i, state: "ok" }
      : { i, state: "conflict", why: "changedAfterAdded", now: drift(want!) };
  }
  return cur ? { i, state: "conflict", why: "keyExistsAgain" } : { i, state: "ok" };
}

function statementFor(c: Change, redo: boolean): string {
  const t = quoteIdent(c.table);
  const where = `WHERE "id" = ${lit(c.key[0] ?? null)}`;
  const to = (redo ? c.after : c.before)!;
  if (c.kind === "update") {
    const set = c.cols.map((col) => `${quoteIdent(col)} = ${lit(to[c.columns.indexOf(col)]!)}`);
    return `UPDATE ${t} SET ${set.join(", ")} ${where};`;
  }
  if ((c.kind === "insert") !== redo) return `DELETE FROM ${t} ${where};`;
  return `INSERT INTO ${t} (${c.columns.map(quoteIdent).join(", ")}) VALUES (${to.map(lit).join(", ")});`;
}

function check(handleId: unknown, id: unknown): CheckView {
  const e = find(id);
  const db = dbFor(handleId);
  const redo = e.changes.length > 0 && e.undone.length === e.changes.length;
  const verdicts = e.changes.map((c, i) =>
    verdictFor(db, c, i, redo, !redo && e.undone.includes(i)),
  );
  const statements = verdicts
    .filter((v) => v.state === "ok")
    .map((v) => statementFor(e.changes[v.i]!, redo));
  const sql = statements.length ? ["BEGIN;", ...statements, "COMMIT;"].join("\n") : "";
  return { redo, verdicts, statements, sql, atomic: true };
}

function apply(handleId: unknown, id: unknown, reviewed: RowState[]) {
  const e = find(id);
  const db = dbFor(handleId);
  const view = check(handleId, id);
  if (view.verdicts.some((v, i) => v.state !== reviewed[i])) {
    return { applied: 0, skipped: 0, changed: true };
  }
  const ok = view.verdicts.filter((v) => v.state === "ok").map((v) => v.i);
  const skipped = view.verdicts.filter((v) => v.state === "conflict").length;
  db.run("BEGIN");
  try {
    for (const s of view.statements) db.run(s);
    db.run("COMMIT");
  } catch (err) {
    db.run("ROLLBACK");
    throw err;
  }
  e.undone = view.redo ? e.undone.filter((i) => !ok.includes(i)) : [...e.undone, ...ok];
  e.history.push({ what: view.redo ? "redo" : "undo", at: Date.now(), rows: ok.length, skipped });
  return { applied: ok.length, skipped, changed: false };
}

// ---------------------------------------------------------------------------
// Recording writes from a SQL tab (simple single-table INSERT/UPDATE/DELETE).
// ---------------------------------------------------------------------------

const WRITE = /^\s*(insert|update|delete|replace|create|drop|alter|truncate)\b/i;
const UPDATE_RE =
  /^\s*update\s+[`"[]?(\w+)[`"\]]?\s+set\s+[\s\S]*?(?:\swhere\s+([\s\S]+?))?;?\s*$/i;
const DELETE_RE = /^\s*delete\s+from\s+[`"[]?(\w+)[`"\]]?(?:\s+where\s+([\s\S]+?))?;?\s*$/i;
const INSERT_RE = /^\s*insert\s+into\s+[`"[]?(\w+)[`"\]]?/i;

function recordOne(db: Database, conn: string, sql: string, source: Source, limits: Limits) {
  const now = Date.now();
  const upd = UPDATE_RE.exec(sql);
  const del = DELETE_RE.exec(sql);
  const ins = INSERT_RE.exec(sql);
  const table = (upd ?? del ?? ins)?.[1];
  const hasId =
    table &&
    select(db, `PRAGMA table_info(${quoteIdent(table)})`).some((r) => r.values[1] === "id");
  if ((upd || del) && table && hasId) {
    const where = (upd ?? del)![2] ?? "1 = 1";
    const before = select(db, `SELECT * FROM ${quoteIdent(table)} WHERE ${where}`);
    const result = runQuery(db, sql);
    if (before.length > limits.maxRows) {
      return {
        result,
        entry: entry(conn, now, source, sql, [], {
          cant: "large",
          rows: before.length,
          limit: limits.maxRows,
          tables: [table],
        }),
      };
    }
    const changes = before.map((b) => {
      const id = b.values[b.columns.indexOf("id")] ?? null;
      const after = upd ? (rowById(db, table, id)?.values ?? null) : null;
      return change(table, upd ? "update" : "delete", b.columns, b.values, after);
    });
    const real = changes.filter((c) => c.kind === "delete" || c.cols.length);
    return { result, entry: real.length ? entry(conn, now, source, sql, real) : null };
  }
  if (ins && table && hasId) {
    const result = runQuery(db, sql);
    const n = db.getRowsModified();
    const last = Number(select(db, "SELECT last_insert_rowid()")[0]?.values[0] ?? 0);
    const rows = select(db, `SELECT * FROM ${quoteIdent(table)} WHERE rowid > ? AND rowid <= ?`, [
      last - n,
      last,
    ]);
    const changes = rows.map((r) => change(table, "insert", r.columns, null, r.values));
    return { result, entry: changes.length ? entry(conn, now, source, sql, changes) : null };
  }
  const result = runQuery(db, sql);
  if (!WRITE.test(sql)) return { result, entry: null };
  const verb = /^\s*(create|drop|alter|truncate)/i.test(sql) ? "structure" : "unsupported";
  return {
    result,
    entry: entry(conn, now, source, sql, [], {
      cant: verb,
      rows: null,
      tables: table ? [table] : [],
    }),
  };
}

function record(a: Record<string, unknown>) {
  seed();
  const db = dbFor(a.handleId);
  const conn = String(a.connectionId);
  const limits = a.limits as Limits;
  const recorded: string[] = [];
  const outcomes = (a.statements as string[]).map((sql) => {
    try {
      const { result, entry: e } = recordOne(db, conn, sql, a.source as Source, limits);
      if (e) {
        entries.unshift(e);
        recorded.push(e.id);
      }
      return { sql, result, error: null };
    } catch (err) {
      return { sql, result: null, error: err instanceof Error ? err.message : String(err) };
    }
  });
  return { outcomes, entries: recorded };
}

// ---------------------------------------------------------------------------
// List / limits.
// ---------------------------------------------------------------------------

function summary(e: Entry): Summary {
  const n = (k: Change["kind"]) => e.changes.filter((c) => c.kind === k).length;
  return {
    id: e.id,
    at: e.at,
    source: e.source,
    schemaName: e.schemaName,
    sql: e.sql,
    verb: e.verb,
    rows: e.rows,
    cant: e.cant,
    limit: e.limit,
    tables: e.tables,
    inserted: n("insert"),
    updated: n("update"),
    deleted: n("delete"),
    changes: e.changes.length,
    undone: e.undone.length,
  };
}

function list(a: Record<string, unknown>): Summary[] {
  seed();
  const key = a.key ? JSON.stringify(a.key) : null;
  return entries
    .filter((e) => e.connectionId === a.connectionId)
    .filter((e) => !a.table || e.tables.includes(String(a.table)))
    .filter((e) => !key || e.changes.some((c) => JSON.stringify(c.key) === key))
    .sort((x, y) => y.at - x.at)
    .map(summary);
}

function prune(limits: Limits): void {
  const cutoff = Date.now() - limits.keepDays * 24 * 60 * MINUTE;
  entries = entries
    .filter((e) => e.at >= cutoff)
    .sort((x, y) => y.at - x.at)
    .slice(0, limits.keepEntries);
}

export const historyHandlers: HandlerTable = {
  history_recording: (a) => recording[String(a.connectionId)] ?? false,
  history_set_recording: (a) => {
    if (!SQL_CONNS.has(String(a.connectionId))) desktopOnly("Recording this engine's changes");
    recording[String(a.connectionId)] = !!a.on;
  },
  history_list: list,
  history_get: (a) => {
    seed();
    return entries.find((e) => e.id === a.id) ?? null;
  },
  history_check: (a) => check(a.handleId, a.id),
  history_apply: (a) => apply(a.handleId, a.id, a.reviewed as RowState[]),
  history_record: record,
  history_note: () => null,
  history_clear: (a) => {
    entries = a.connectionId ? entries.filter((e) => e.connectionId !== a.connectionId) : [];
  },
  history_prune: (a) => prune(a.limits as Limits),
  history_totals: () => {
    seed();
    return {
      entries: entries.length,
      connections: new Set(entries.map((e) => e.connectionId)).size,
      bytes: JSON.stringify(entries).length,
    };
  },
  history_truncate: () => desktopOnly("Truncating tables"),
};

/**
 * Put back a seeded entry a visitor already undid (its rows return to their
 * changed values, its undo record is dropped), so a Show me that undoes it can
 * play again in the same visit. Only rows this demo undid are touched.
 */
export function replayable(sqlPrefix: string): void {
  seed();
  const db = getSqlConn(HANDLE.sqlite)?.db;
  const e = entries.find((x) => x.sql.startsWith(sqlPrefix));
  if (!db || !e || !e.undone.length) return;
  for (const i of e.undone) db.run(statementFor(e.changes[i]!, true));
  e.undone = [];
  e.history = e.history.filter((h) => h.what !== "undo" && h.what !== "redo");
}

/** Forget the log (tests). */
export function resetHistory(): void {
  entries = [];
  seededFor = null;
}
