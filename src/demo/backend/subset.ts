// Copy to local, in the browser: the real tab over the demo's own databases.
// Planning, detection and replacement work on the sample rows, so what the tab
// shows is what the desktop app would do with them. There is no second database
// to write to here: the destinations are names, and what was "written" is only
// remembered so a second copy finds it there.

import type { SqlValue } from "sql.js";

import type { TableInfo, TableMeta } from "../../shared/api/engine";
import { kindOf } from "../../features/masking/mask";
import type {
  Choices,
  CopyResult,
  Destination,
  Kind,
  PlanColumn,
  PlanView,
  Role,
  Rule,
  Selection,
  Server,
} from "../../features/subset/api";
import { getSqlConn, quoteIdent, sqliteHandlers } from "./sqlite";
import { fail, type HandlerTable, type InvokeArgs } from "./types";

type Row = Record<string, SqlValue>;
interface Fk {
  col: string;
  table: string;
  refCol: string;
}
interface Table {
  name: string;
  pk: string;
  meta: TableMeta;
  fks: Fk[];
  rows: Row[];
}

const MASK = {
  maskEmail: true,
  maskPhone: true,
  maskSecret: true,
  maskPerson: true,
  maskCustom: "",
};
const MAX = 50_000;

const LOCAL: Destination[] = [
  { id: "demo-local-mysql", name: "shop_local", env: "dev", engine: "mysql", schema: "shop_local" },
  { id: "demo-local-pg", name: "local-pg", env: "dev", engine: "postgres", schema: "public" },
  { id: "demo-local-file", name: "scratch.db", env: "dev", engine: "sqlite", schema: "main" },
];
let made: Destination[] = [];
/** What each destination holds: table → keys. */
let held = new Map<string, Map<string, Set<string>>>();
const stopped = new Set<string>();

export function resetSubset(): void {
  made = [];
  held = new Map();
  stopped.clear();
}

/** Every keyed table with its rows. The samples are small enough to hold. */
function load(a: InvokeArgs, where?: { table: string; cond: string }): Map<string, Table> {
  const c = getSqlConn(a.handleId);
  if (!c) fail("notFound", "Connection is not open.");
  const names = sqliteHandlers.connection_tables!(a) as TableInfo[];
  const out = new Map<string, Table>();
  for (const { name } of names) {
    const meta = sqliteHandlers.table_meta!({ ...a, table: name }) as TableMeta;
    const pk = meta.columns.find((x) => x.pk)?.name;
    if (!pk) continue;
    const from = `${quoteIdent(c.schema)}.${quoteIdent(name)}`;
    const cond = where?.table === name ? ` WHERE (\n${where.cond}\n)` : "";
    const r = c.db.exec(`SELECT * FROM ${from}${cond} ORDER BY ${quoteIdent(pk)} DESC`)[0];
    out.set(name, {
      name,
      pk,
      meta,
      fks: meta.foreignKeys
        .filter((f) => f.columns.length === 1)
        .map((f) => ({ col: f.columns[0]!, table: f.refTable, refCol: f.refColumns[0]! })),
      rows: (r?.values ?? []).map((v) =>
        Object.fromEntries(r!.columns.map((col, i) => [col, v[i] ?? null])),
      ),
    });
  }
  return out;
}

const text = (v: SqlValue): string =>
  v instanceof Uint8Array
    ? "0x" + [...v].map((b) => b.toString(16).padStart(2, "0")).join("")
    : String(v);

interface Planned {
  view: PlanView;
  rows: Map<string, Row[]>;
  tables: Map<string, Table>;
}

function plan(a: InvokeArgs): Planned {
  const sel = a.selection as Selection;
  const view: PlanView = {
    error: null,
    matched: 0,
    tables: [],
    offered: [],
    total: 0,
    approximate: false,
    unkeyed: [],
    columns: [],
  };
  const tables = load(a);
  const rows = new Map<string, Row[]>();
  const none = { view, rows, tables };
  const role = new Map<string, { role: Role; via: string }>();
  const seen = new Map<string, Set<string>>();
  const put = (t: Table, r: Row): boolean => {
    const keys = seen.get(t.name) ?? new Set<string>();
    seen.set(t.name, keys);
    if (!rows.has(t.name)) rows.set(t.name, []);
    const k = text(r[t.pk]!);
    if (keys.has(k)) return false;
    keys.add(k);
    rows.get(t.name)!.push(r);
    return true;
  };

  if (sel.whole) {
    const on = new Set([...tables.keys()].filter((n) => !sel.skip.includes(n)));
    const needed = new Map<string, string>();
    for (const n of on) {
      for (const f of tables.get(n)!.fks) {
        if (f.table === n || !tables.has(f.table)) continue;
        if (!needed.has(f.table)) needed.set(f.table, n + "." + f.col);
        // Sets are walked in insertion order, so what is added here is visited.
        on.add(f.table);
      }
    }
    for (const t of tables.values()) {
      if (on.has(t.name)) {
        rows.set(t.name, []);
        role.set(t.name, { role: "table", via: needed.get(t.name) ?? "" });
        t.rows.slice(0, sel.take ?? undefined).forEach((r) => put(t, r));
      }
    }
  } else {
    const root = tables.get(sel.root);
    if (!root) fail("notFound", `Not found: table '${sel.root}'`);
    let start = root.rows;
    if (sel.filter !== null) {
      // As the desktop app does: a word inside quotes is a value, not a statement.
      const bare = sel.filter.replace(/'(?:[^']|'')*'/g, "''");
      if (/\b(insert|update|delete|drop|alter|truncate|create)\b|;/i.test(bare)) {
        view.error = { code: "statement" };
        return none;
      }
      try {
        start = load(a, { table: root.name, cond: sel.filter }).get(root.name)!.rows;
      } catch (err) {
        view.error = { code: "condition", message: err instanceof Error ? err.message : "" };
        return none;
      }
    }
    view.matched = start.length;
    start = start.slice(0, sel.take ?? undefined);
    role.set(root.name, { role: "root", via: "" });
    rows.set(root.name, []);
    start.forEach((r) => put(root, r));
    for (const t of tables.values()) {
      const f = t.fks.find((x) => x.table === root.name);
      if (!f || t === root) continue;
      const targets = new Set(start.map((r) => text(r[f.refCol]!)));
      const hits = t.rows.filter((r) => r[f.col] !== null && targets.has(text(r[f.col]!)));
      const on = !sel.skip.includes(t.name);
      view.offered.push({ table: t.name, via: f.col, count: hits.length, on });
      if (on && hits.length) {
        role.set(t.name, { role: "child", via: f.col });
        hits.forEach((r) => put(t, r));
      }
    }
  }

  // Needed rows, all the way up.
  for (let grew = true; grew; ) {
    grew = false;
    for (const [name, list] of [...rows]) {
      for (const f of tables.get(name)!.fks) {
        const parent = tables.get(f.table);
        if (!parent) continue;
        const index = new Map(parent.rows.map((r) => [text(r[f.refCol]!), r]));
        for (const r of [...list]) {
          const hit = r[f.col] === null ? undefined : index.get(text(r[f.col]!));
          if (hit && put(parent, hit)) {
            grew = true;
            if (!role.has(parent.name)) {
              role.set(parent.name, { role: "parent", via: name + "." + f.col });
            }
          }
        }
      }
    }
  }

  const order: string[] = [];
  const visit = (n: string, path: Set<string>) => {
    if (order.includes(n) || path.has(n)) return;
    path.add(n);
    for (const f of tables.get(n)!.fks) if (rows.has(f.table)) visit(f.table, path);
    order.push(n);
  };
  for (const n of rows.keys()) visit(n, new Set());

  view.tables = order.map((n) => ({ table: n, ...role.get(n)!, count: rows.get(n)!.length }));
  view.total = view.tables.reduce((n, t) => n + t.count, 0);
  if (sel.whole) {
    view.offered = [...tables.values()]
      .filter((t) => !role.get(t.name)?.via)
      .map((t) => ({
        table: t.name,
        via: "",
        count: rows.get(t.name)?.length ?? Math.min(t.rows.length, sel.take ?? t.rows.length),
        on: rows.has(t.name),
      }));
  }
  if (view.total > MAX) {
    view.error = { code: "tooBig", total: view.total, partial: false, max: MAX };
    return none;
  }
  view.columns = order.flatMap((n) => columns(tables.get(n)!, rows.get(n)!, tables));
  return { view, rows, tables };
}

function columns(t: Table, rows: Row[], all: Map<string, Table>): PlanColumn[] {
  const keys = new Set([t.pk, ...t.fks.map((f) => f.col)]);
  for (const o of all.values()) {
    for (const f of o.fks) if (f.table === t.name) keys.add(f.refCol);
  }
  return t.meta.columns
    .filter((c) => !keys.has(c.name))
    .map((c) => {
      const typed = /bool|tinyint\(1\)|date|time/i.test(c.dataType);
      let kind: Kind | null = typed ? null : kindOf(null, c.name, MASK);
      for (const r of typed ? [] : rows.slice(0, 30)) kind ??= kindOf(r[c.name], "", MASK);
      const first = rows.map((r) => r[c.name] ?? null).find((v) => v !== null && v !== "");
      return {
        table: t.name,
        col: c.name,
        type: c.dataType,
        kind,
        required: !c.nullable,
        fakeable: true,
        defaultRule: kind ? "fake" : "keep",
        sample: first === undefined ? null : text(first!),
        fake: first === undefined ? null : fake(first!, kind),
      };
    });
}

const FIRST = ["Alex", "Sam", "Robin", "Jamie", "Noor", "Kai", "Mika", "Dana", "Remy", "Tove"];
const LAST = ["Rivera", "Okoye", "Lind", "Marsh", "Tanaka", "Novak", "Haddad", "Mwangi", "Vance"];

/** A stable stand-in. The desktop app uses a keyed hash; this only has to give
 *  the same answer for the same value. */
function fake(v: SqlValue, kind: Kind | null): string | null {
  if (v === null || v === "") return v;
  let h = 2166136261;
  let g = 5381;
  for (const ch of text(v)) {
    h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
    g = Math.imul(g, 33) ^ ch.charCodeAt(0);
  }
  h >>>= 0;
  g >>>= 0;
  const code = (h.toString(36) + g.toString(36)).padStart(10, "0").slice(-10);
  if (kind === "email") return `user_${code}@example.test`;
  if (kind === "phone") {
    const d = String(h % 1_000_000).padStart(6, "0");
    return `+00 555 ${d.slice(0, 3)} ${d.slice(3)}`;
  }
  if (kind === "person") return `${FIRST[h % FIRST.length]} ${LAST[g % LAST.length]}`;
  return "redacted_" + code;
}

const all = (): Destination[] => [...LOCAL, ...made];

function destination(id: string): Destination {
  return all().find((d) => d.id === id) ?? fail("notFound", "That destination is not there.");
}

async function copy(a: InvokeArgs): Promise<CopyResult> {
  const dest = destination(a.destinationId);
  const { view, rows, tables } = plan(a);
  if (view.error) fail("invalid", "Choose the rows in step 1 first.");
  const choices = a.choices as Choices;
  const ruleOf = (c: PlanColumn): Rule => choices.rules[c.table + "." + c.col] ?? c.defaultRule;
  const before = held.get(dest.id) ?? new Map<string, Set<string>>();
  const after = new Map([...before].map(([n, k]) => [n, new Set(k)]));
  const result: CopyResult = {
    cancelled: false,
    tables: [],
    total: 0,
    masked: view.columns.filter((c) => ruleOf(c) !== "keep").length,
    broken: 0,
    entry: null,
  };
  for (const { table } of view.tables) {
    a.onProgress.onmessage({ stage: "writing", table, written: 0, skipped: 0 });
    await new Promise((r) => setTimeout(r, 320));
    // All or nothing: what was there before is only replaced at the end.
    if (stopped.delete(a.runId)) return { ...result, cancelled: true, tables: [], total: 0 };
    const t = tables.get(table)!;
    const there = choices.mode === "replace" ? new Set<string>() : (after.get(table) ?? new Set());
    const fresh = rows.get(table)!.filter((r) => !there.has(text(r[t.pk]!)));
    fresh.forEach((r) => there.add(text(r[t.pk]!)));
    after.set(table, there);
    const names = t.meta.columns.map((c) => c.name);
    const changed = new Map(
      view.columns
        .filter((c) => c.table === table && ruleOf(c) !== "keep")
        .map((c) => [c.col, c] as const),
    );
    const written = fresh.length;
    const skipped = rows.get(table)!.length - written;
    a.onProgress.onmessage({ stage: "done", table, written, skipped });
    result.total += written;
    result.tables.push({
      table,
      written,
      skipped,
      columns: names,
      replaced: [...changed.keys()],
      rows: fresh.slice(0, 5).map((r) =>
        names.map((n) => {
          const v = r[n] ?? null;
          const c = changed.get(n);
          if (c) return ruleOf(c) === "blank" ? null : fake(v, c.kind);
          return v === null ? null : text(v);
        }),
      ),
    });
  }
  held.set(dest.id, after);
  return result;
}

export const subsetHandlers: HandlerTable = {
  subset_tables: (a) => [...load(a).values()].map((t) => ({ name: t.name, rows: t.rows.length })),
  subset_plan: (a) => plan(a).view,
  subset_destinations: (a) => {
    const engine = getSqlConn(a.handleId)?.dialect;
    return all().sort((x, y) => Number(y.engine === engine) - Number(x.engine === engine));
  },
  subset_servers: () =>
    LOCAL.filter((d) => d.engine !== "sqlite").map(
      ({ id, name, env, engine }): Server => ({ id, name, env, engine }),
    ),
  subset_new_database: (a) => {
    const name = String(a.name).trim();
    if (all().some((d) => d.name === name)) {
      fail("database", `Can't create database '${name}'; database exists`);
    }
    const engine = a.serverId ? destination(a.serverId).engine : "sqlite";
    const schema = engine === "mysql" ? name : engine === "sqlite" ? "main" : "public";
    const d: Destination = { id: "demo-made-" + name, name, env: "dev", engine, schema };
    made.push(d);
    return d;
  },
  subset_destination: (a) => {
    const there = held.get(destination(a.destinationId).id);
    return {
      tables: (a.tables as string[]).map((table) => ({
        table,
        exists: there?.has(table) ?? false,
        rows: there?.get(table)?.size ?? 0,
      })),
      missing: [],
      blockers: [],
    };
  },
  subset_copy: copy,
  subset_cancel: (a) => {
    stopped.add(a.runId);
  },
};
