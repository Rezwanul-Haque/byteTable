// The Explain panel's backend (`explain_capabilities` / `explain_plan` /
// `explain_raw` / `explain_measure`) for the demo's SQL connections, which all
// run on in-browser SQLite. Mirrors the Rust SQLite path in
// `src-tauri/src/features/explain/domain/{mod,sqlite}.rs`: a real
// `EXPLAIN QUERY PLAN`, its flat rows rebuilt into a tree, and a measurement
// that runs the statement and counts what its base table read and kept.

import type {
  ExplainCapabilities,
  NodeKind,
  RawPlan,
  ServerPlan,
  ServerPlanNode,
} from "../../features/workspaces/explainServer";
import type { QueryResult } from "../../shared/api/engine";
import { plan as debugPlan } from "./debug";
import { sqliteHandlers } from "./sqlite";
import type { HandlerTable } from "./types";

const ROW_LIMIT = 1000;

function query(handleId: unknown, sql: string, rowLimit = ROW_LIMIT): QueryResult {
  return sqliteHandlers.query_run!({ handleId, sql, options: { rowLimit } }) as QueryResult;
}

/** The statement without its trailing semicolon; null when empty. */
function body(sql: string): string | null {
  const b = sql
    .trim()
    .replace(/;+\s*$/, "")
    .trim();
  return b ? b : null;
}

function kindOf(text: string): NodeKind {
  const t = text.toLowerCase();
  if (t.includes("limit")) return "limit";
  if (["sort", "filesort", "order by"].some((n) => t.includes(n))) return "sort";
  if (["unique", "distinct", "duplicates"].some((n) => t.includes(n))) return "unique";
  if (["aggregate", "group"].some((n) => t.includes(n))) return "agg";
  if (["join", "nested loop"].some((n) => t.includes(n))) return "join";
  if (["scan", "seek", "search", "lookup", "index", "table"].some((n) => t.includes(n)))
    return "scan";
  return "other";
}

interface Row {
  id: number;
  parent: number;
  detail: string;
}

/** `(id, parent, notused, detail)` rows → nodes in tree order (sqlite.rs). */
function parsePlan(result: QueryResult): ServerPlan | null {
  const at = (name: string) => result.columns.findIndex((c) => c.name.toLowerCase() === name);
  const [idAt, parentAt, detailAt] = [at("id"), at("parent"), at("detail")];
  if (idAt < 0 || parentAt < 0 || detailAt < 0) return null;
  const rows: Row[] = result.rows.map((r) => ({
    id: Number(r[idAt] ?? 0),
    parent: Number(r[parentAt] ?? 0),
    detail: String(r[detailAt] ?? ""),
  }));
  const nodes: ServerPlanNode[] = [];
  const emit = (row: Row, depth: number) => {
    const words = row.detail.split(/\s+/);
    const scan = words[0] === "SCAN" || words[0] === "SEARCH" ? words[1] : undefined;
    const indexMatch = /USING (?:COVERING )?INDEX (\S+)/.exec(row.detail);
    const primaryKey = row.detail.includes("USING INTEGER PRIMARY KEY");
    const index = indexMatch?.[1] ?? (primaryKey ? "PRIMARY KEY" : null);
    let name = row.detail;
    let kind = kindOf(row.detail);
    if (scan) {
      const access = words[0] === "SEARCH" ? "Index Lookup" : "Seq Scan";
      const using = indexMatch ? ` using ${indexMatch[1]}` : primaryKey ? " using PRIMARY KEY" : "";
      name = `${access}${using} on ${scan}`;
      kind = "scan";
    } else if (row.detail.includes("CO-ROUTINE") || row.detail.includes("MATERIALIZE")) {
      kind = "other";
    }
    nodes.push({
      node: name,
      kind,
      rows: null,
      detail: scan ? row.detail : "",
      ms: null,
      depth,
      scanned: null,
      removed: null,
      method: null,
      rel: scan ?? null,
      alias: scan ?? null,
      index,
      cost: null,
      subplan: depth > 0,
      selfWork: null,
    });
    for (const child of rows.filter((r) => r.parent === row.id && r.id !== row.id)) {
      emit(child, depth + 1);
    }
  };
  for (const row of rows.filter((r) => r.parent === 0)) emit(row, 0);
  return nodes.length
    ? { nodes, source: "sqlite", totalMs: null, share: null, listing: "execution" }
    : null;
}

const CAPABILITIES: ExplainCapabilities = {
  plan: true,
  analyze: false,
  structured: true,
  note: "SQLite has no EXPLAIN ANALYZE — `EXPLAIN QUERY PLAN` reports the access path only.",
};

/** Run the statement; count rows its base table read and kept (WHERE). */
function measure(handleId: unknown, sql: string) {
  const started = performance.now();
  const result = query(handleId, sql);
  const ms = Math.round(performance.now() - started);
  let scanned: number | null = null;
  let kept: number | null = null;
  const p = debugPlan(sql);
  if (p.kind === "ready") {
    const count = (q?: string) => {
      if (!q) return null;
      try {
        const v = query(handleId, q, 1).rows[0]?.[0];
        return typeof v === "number" ? v : null;
      } catch {
        return null;
      }
    };
    scanned = count(p.plan.steps.find((s) => s.key === "from")?.countSql[0]);
    kept = count(p.plan.steps.find((s) => s.key === "where")?.countSql[0]);
    if (scanned !== null && kept === null) kept = scanned;
  }
  return { ms, rows: result.rowCount, truncated: result.truncated, scanned, kept };
}

export const explainHandlers: HandlerTable = {
  explain_capabilities: () => CAPABILITIES,
  explain_plan: (a) => {
    const b = body(String(a.sql ?? ""));
    return b ? parsePlan(query(a.handleId, `EXPLAIN QUERY PLAN ${b}`)) : null;
  },
  explain_raw: (a): RawPlan => {
    const b = body(String(a.sql ?? ""));
    const statement = `EXPLAIN QUERY PLAN ${b ?? ""}`;
    const r = query(a.handleId, statement);
    return { statement, columns: r.columns.map((c) => c.name), rows: r.rows, text: false };
  },
  explain_measure: (a) => measure(a.handleId, String(a.sql ?? "")),
};
