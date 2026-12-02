// The query debugger (`debug_plan` / `debug_run_step` / `debug_cancel`) for
// the demo's SQL connections. A compact port of the Rust planner in
// `src-tauri/src/features/query_debug/domain.rs`, covering one plain SELECT:
// it cuts the statement at its clause boundaries into run-order steps (FROM,
// each JOIN, WHERE, GROUP BY, SELECT, DISTINCT, ORDER BY, LIMIT) and builds the
// same step / count / probe SQL, which then runs on the in-browser database.
// UPDATE / DELETE step as a dry run (debugWrite.ts). CTEs, set operations
// and TOP are desktop-only.

import type {
  CannotDebug,
  DebugPlan,
  DebugStep,
  PlanOutcome,
  StepOutcome,
} from "../../features/workspaces/debugServer";
import type { QueryResult } from "../../shared/api/engine";
import { planWrite } from "./debugWrite";
import { sqliteHandlers } from "./sqlite";
import type { HandlerTable } from "./types";

/** Rows each step shows (the backend's SAMPLE_ROWS). */
const SAMPLE_ROWS = 200;

export interface Tok {
  start: number;
  end: number;
  depth: number;
  /** Lower-cased for words, the character(s) for punctuation. */
  word?: string;
  punct?: string;
}

const WORD = /[A-Za-z0-9_$@.`"À-￿]/;

/** Split `sql` into words and punctuation, skipping comments and strings. */
export function lex(sql: string): Tok[] {
  const toks: Tok[] = [];
  let depth = 0;
  let i = 0;
  while (i < sql.length) {
    const c = sql[i]!;
    if (/\s/.test(c)) {
      i++;
    } else if (c === "-" && sql[i + 1] === "-") {
      while (i < sql.length && sql[i] !== "\n") i++;
    } else if (c === "#") {
      while (i < sql.length && sql[i] !== "\n") i++;
    } else if (c === "/" && sql[i + 1] === "*") {
      const close = sql.indexOf("*/", i + 2);
      i = close < 0 ? sql.length : close + 2;
    } else if (c === "'") {
      const start = i++;
      while (i < sql.length) {
        if (sql[i] === "'" && sql[i + 1] === "'") i += 2;
        else if (sql[i] === "'") break;
        else i++;
      }
      i++;
      toks.push({ start, end: Math.min(i, sql.length), depth, word: "'" });
    } else if (WORD.test(c)) {
      const start = i;
      while (i < sql.length) {
        const q = sql[i]!;
        if (q === "`" || q === '"') {
          const close = sql.indexOf(q, i + 1);
          i = close < 0 ? sql.length : close + 1;
        } else if (WORD.test(q)) i++;
        else break;
      }
      toks.push({ start, end: i, depth, word: sql.slice(start, i).toLowerCase() });
    } else {
      const two = sql.slice(i, i + 2);
      const op = [">=", "<=", "<>", "!="].includes(two) ? two : c;
      if (c === ")") depth = Math.max(0, depth - 1);
      toks.push({ start: i, end: i + op.length, depth, punct: op });
      if (c === "(") depth++;
      i += op.length;
    }
  }
  return toks;
}

export const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
const JOIN_WORDS = new Set(["left", "right", "full", "inner", "cross", "natural", "join"]);
const AGGREGATES = new Set(["count", "sum", "avg", "min", "max", "group_concat", "total"]);
const NOT_ALIAS = new Set([
  "on",
  "using",
  "where",
  "join",
  "left",
  "right",
  "full",
  "inner",
  "cross",
  "natural",
  "group",
  "order",
  "limit",
  "having",
  "window",
  "union",
  "intersect",
  "except",
]);

type Mark = "from" | "join" | "where" | "group" | "having" | "order" | "limit";
interface Seg {
  mark: Mark;
  first: number;
  last: number;
}

export function cannot(c: CannotDebug): PlanOutcome {
  return { kind: "cannot", cannot: c };
}

export function plan(sql: string): PlanOutcome {
  const all = lex(sql);
  let toks = all;
  // One statement, trailing semicolons allowed.
  while (toks.length && toks[toks.length - 1]!.punct === ";") toks = toks.slice(0, -1);
  if (toks.length === 0) return cannot({ reason: "empty" });
  if (toks.some((t) => t.depth === 0 && t.punct === ";")) return cannot({ reason: "multiple" });
  const top = (k: number) => (toks[k]?.depth === 0 ? toks[k]!.word : undefined);
  // UPDATE / DELETE: stepped as a dry run of the SELECT that finds their rows.
  if (top(0) === "update" || top(0) === "delete") return planWrite(sql, toks);
  if (top(0) !== "select") return cannot({ reason: "notSelect" });
  const start = (k: number) => toks[k]!.start;
  const end = (k: number) => toks[k]!.end;

  // ---- clause marks ----
  const marks: [Mark, number][] = [];
  let fromSeen = false;
  let inJoinHeader = false;
  for (let k = 1; k < toks.length; k++) {
    const w = top(k);
    if (!w) continue;
    if (["union", "intersect", "except"].includes(w)) {
      return cannot({ reason: "parse", message: "Set operations step in the desktop app." });
    }
    if (!fromSeen) {
      if (w === "from") {
        marks.push(["from", k]);
        fromSeen = true;
      }
      continue;
    }
    if (JOIN_WORDS.has(w)) {
      if (!inJoinHeader) marks.push(["join", k]);
      inJoinHeader = w !== "join";
      continue;
    }
    if (w === "outer") continue;
    inJoinHeader = false;
    if (w === "where") marks.push(["where", k]);
    else if (w === "group" && top(k + 1) === "by") marks.push(["group", k]);
    else if (w === "having") marks.push(["having", k]);
    else if (w === "order" && top(k + 1) === "by") marks.push(["order", k]);
    else if (w === "limit") marks.push(["limit", k]);
  }
  if (!fromSeen) return cannot({ reason: "noFrom" });
  const segs: Seg[] = marks.map(([mark, at], n) => ({
    mark,
    first: at,
    last: (marks[n + 1]?.[1] ?? toks.length) - 1,
  }));
  const seg = (m: Mark) => segs.find((s) => s.mark === m);
  const from = seg("from")!;
  const joins = segs.filter((s) => s.mark === "join");
  const where = seg("where");
  const group = seg("group");
  const having = seg("having");
  const order = seg("order");
  const limit = seg("limit");
  const bodyOf = (s: Seg, kwTokens: number) =>
    s.first + kwTokens <= s.last ? oneLine(sql.slice(start(s.first + kwTokens), end(s.last))) : "";

  // ---- the select list ----
  const listFirst = 1;
  const listLast = from.first - 1;
  const selStart = start(0);
  const selEnd = end(listLast);
  const distinctAt = top(listFirst) === "distinct" ? listFirst : null;
  const selectNoTop = sql.slice(selStart, selEnd);
  const selectPlain =
    distinctAt === null
      ? selectNoTop
      : oneLine(sql.slice(selStart, start(distinctAt)) + " " + sql.slice(end(distinctAt), selEnd));
  let aggregate = false;
  for (let k = listFirst; k <= listLast; k++) {
    if (AGGREGATES.has(toks[k]?.word ?? "") && toks[k + 1]?.punct === "(") aggregate = true;
  }

  // ---- steps ----
  const fromAt = start(from.first);
  const slice = (upto: number) => sql.slice(fromAt, upto);
  const wrap = (body: string) => `SELECT COUNT(*) FROM (\n${body}\n) bt_step`;
  const rowCount = (upto: number) => `SELECT COUNT(*)\n${slice(upto)}`;
  const step = (
    key: string,
    clause: string,
    kw: string,
    text: string,
    range: [number, number],
    body: string,
  ): DebugStep => ({ key, clause, kw, text, range, sql: body, countSql: [], notes: [] });
  const steps: DebugStep[] = [];
  const sources: string[] = [];

  // Relation + optional alias starting at `rel`, not past `limitTok`.
  const relation = (rel: number, limitTok: number): [number, number | null] => {
    let last = rel;
    let alias: number | null = null;
    if (top(rel + 1) === "as" && rel + 2 <= limitTok) {
      alias = rel + 2;
      last = rel + 2;
    } else if (rel + 1 <= limitTok && top(rel + 1) && !NOT_ALIAS.has(top(rel + 1)!)) {
      alias = rel + 1;
      last = rel + 1;
    }
    return [last, alias];
  };
  const lastPart = (name: string) => name.split(".").pop()!.replace(/[`"]/g, "");
  const qualifier = (name: string) =>
    name.includes(".") ? name.slice(0, name.lastIndexOf(".")).replace(/[`"]/g, "") : "";

  // 1 · FROM
  const rel = from.first + 1;
  const baseName = rel <= from.last ? sql.slice(start(rel), end(rel)) : "";
  {
    const st = step(
      "from",
      "from",
      "FROM",
      bodyOf(from, 1),
      [start(from.first), end(from.last)],
      `SELECT *\n${slice(end(from.last))}`,
    );
    st.table = baseName;
    st.countSql = [rowCount(end(from.last))];
    steps.push(st);
    if (baseName) sources.push(lastPart(baseName));
  }

  // 2 · each JOIN
  let srcEnd = end(from.last);
  joins.forEach((j, n) => {
    const incomingEnd = srcEnd;
    srcEnd = end(j.last);
    let kwLast = j.first;
    for (let k = j.first; k <= j.last; k++)
      if (top(k) === "join") {
        kwLast = k;
        break;
      }
    const kw = oneLine(sql.slice(start(j.first), end(kwLast))).toUpperCase();
    const jrel = kwLast + 1;
    let onAt: number | undefined;
    for (let k = jrel; k <= j.last; k++)
      if (top(k) === "on" || top(k) === "using") {
        onAt = k;
        break;
      }
    const [jrelLast, jalias] = relation(jrel, onAt === undefined ? j.last : onAt - 1);
    const table = jrel <= j.last ? sql.slice(start(jrel), end(jrel)) : undefined;
    const st = step(
      `join${n}`,
      "from",
      kw,
      bodyOf(j, kwLast + 1 - j.first),
      [start(j.first), end(j.last)],
      `SELECT *\n${slice(srcEnd)}`,
    );
    st.countSql = [rowCount(srcEnd)];
    st.table = table;
    if (table) sources.push(lastPart(table));

    // Diagnostics for an INNER / LEFT join on one equality.
    const kinds: string[] = [];
    for (let k = j.first; k < kwLast; k++) if (top(k)) kinds.push(top(k)!);
    const plain = kinds.every((w) => ["inner", "left", "outer"].includes(w));
    if (plain && onAt !== undefined && top(onAt) === "on" && onAt + 3 === j.last) {
      const [a, eq, b] = [onAt + 1, onAt + 2, onAt + 3];
      if (toks[a]!.word && toks[b]!.word && toks[eq]!.punct === "=") {
        const aliasText =
          jalias !== null ? sql.slice(start(jalias), end(jalias)) : lastPart(table ?? "");
        const me = aliasText.replace(/[`"]/g, "").toLowerCase();
        const text = (k: number) => sql.slice(start(k), end(k));
        const mine =
          qualifier(text(a)).toLowerCase() === me
            ? a
            : qualifier(text(b)).toLowerCase() === me
              ? b
              : null;
        if (mine !== null) {
          const theirs = mine === a ? b : a;
          const relText = sql.slice(start(jrel), end(jrelLast));
          const inner = (pick: string) =>
            `SELECT ${pick} FROM ${relText} WHERE ${text(mine)} = ${text(theirs)}`;
          const incoming = slice(incomingEnd);
          st.join = {
            left: kinds.includes("left"),
            on: oneLine(sql.slice(start(a), end(b))),
            alias: aliasText,
            noneSql: `SELECT COUNT(*)\n${incoming}\nWHERE NOT EXISTS (${inner("1")})`,
            manySql: `SELECT COUNT(*)\n${incoming}\nWHERE (${inner("COUNT(*)")}) > 1`,
          };
        }
      }
    }
    steps.push(st);
  });

  // 3 · WHERE
  if (where) {
    const beforeWhere = srcEnd;
    srcEnd = end(where.last);
    const st = step(
      "where",
      "where",
      "WHERE",
      bodyOf(where, 1),
      [start(where.first), end(where.last)],
      `SELECT *\n${slice(srcEnd)}`,
    );
    st.countSql = [rowCount(srcEnd)];
    // Split on top-level AND (not the AND of a BETWEEN); any OR → no split.
    const parts: [number, number][] = [];
    let partStart = where.first + 1;
    let betweens = 0;
    let hasOr = false;
    for (let k = where.first + 1; k <= where.last; k++) {
      const w = top(k);
      if (w === "or") hasOr = true;
      if (w === "between") betweens++;
      if (w === "and") {
        if (betweens > 0) betweens--;
        else {
          parts.push([partStart, k - 1]);
          partStart = k + 1;
        }
      }
    }
    parts.push([partStart, where.last]);
    if (hasOr) st.hasOr = true;
    else if (parts.length > 1) {
      st.conds = parts.map(([a, b]) => {
        const cond = sql.slice(start(a), end(b));
        return {
          text: oneLine(cond),
          sql: `SELECT COUNT(*)\n${slice(beforeWhere)}\nWHERE ${cond}`,
        };
      });
    }
    steps.push(st);
  }

  // The rows-then-groups core: FROM … WHERE … GROUP BY … HAVING.
  const coreLast = Math.max(group?.last ?? -1, having?.last ?? -1);
  const core = slice(coreLast >= 0 ? end(coreLast) : srcEnd);

  // 4 · GROUP BY (HAVING inside it)
  if (group) {
    const upto = Math.max(group.last, having?.last ?? -1);
    const body = `${selectNoTop}\n${slice(end(upto))}`;
    const st = step(
      "groupBy",
      "groupBy",
      "GROUP BY",
      bodyOf(group, 2),
      [start(group.first), end(group.last)],
      body,
    );
    st.countSql = [wrap(body), wrap(`SELECT 1 AS bt_one\n${slice(end(upto))}`)];
    if (having) st.notes.push({ kind: "having" });
    steps.push(st);
  }

  // 5 · SELECT, then DISTINCT
  {
    const body = `${selectPlain}\n${core}`;
    const st = step(
      "select",
      "select",
      "SELECT",
      oneLine(selectPlain.slice(7)),
      [selStart, selEnd],
      body,
    );
    st.countSql = [wrap(body)];
    if (!aggregate || group) st.countSql.push(wrap(`SELECT 1 AS bt_one\n${core}`));
    st.aggregate = aggregate && !group;
    st.grouped = !!group;
    if (having && !group) st.notes.push({ kind: "having" });
    steps.push(st);
  }
  if (distinctAt !== null) {
    const body = `${selectNoTop}\n${core}`;
    const st = step("distinct", "distinct", "DISTINCT", "DISTINCT", [selStart, selEnd], body);
    st.countSql = [wrap(body)];
    steps.push(st);
  }

  // 6 · ORDER BY (sorting never changes the count)
  const orderedCount = steps[steps.length - 1]!.countSql;
  if (order) {
    const st = step(
      "orderBy",
      "orderBy",
      "ORDER BY",
      bodyOf(order, 2),
      [start(order.first), end(order.last)],
      `${selectNoTop}\n${slice(end(order.last))}`,
    );
    st.countSql = orderedCount;
    steps.push(st);
  }

  // 7 · LIMIT
  if (limit) {
    const whole = `${selectNoTop}\n${slice(end(toks.length - 1))}`;
    const st = step(
      "limit",
      "limit",
      sql.slice(start(limit.first), end(limit.first)).toUpperCase(),
      bodyOf(limit, 1),
      [start(limit.first), end(limit.last)],
      whole,
    );
    st.countSql = [wrap(whole)];
    st.ordered = !!order;
    steps.push(st);
  }

  const result: DebugPlan = { steps, sources, canSample: false };
  return { kind: "ready", plan: result };
}

// ---------------------------------------------------------------------------
// Running steps on the demo database (through the SQL backend's query_run).
// ---------------------------------------------------------------------------

function query(handleId: unknown, sql: string, rowLimit: number): QueryResult {
  return sqliteHandlers.query_run!({ handleId, sql, options: { rowLimit } }) as QueryResult;
}

function countOf(handleId: unknown, sql: string): number | null {
  const v = query(handleId, sql, 1).rows[0]?.[0];
  return typeof v === "number" ? v : v == null ? null : Number(v);
}

function runStep(handleId: unknown, step: DebugStep): StepOutcome {
  const started = performance.now();
  let sample: QueryResult;
  try {
    sample = query(handleId, step.sql, SAMPLE_ROWS);
  } catch (err) {
    const message = (err as { message?: string })?.message ?? String(err);
    return { count: null, columns: [], rows: [], ms: 0, error: message };
  }
  let count: number | null = !sample.truncated && !step.alwaysCount ? sample.rowCount : null;
  let countSource: number | undefined;
  if (count === null) {
    for (const [k, sql] of step.countSql.entries()) {
      try {
        count = countOf(handleId, sql);
        countSource = k;
        break;
      } catch {
        /* try the next formulation */
      }
    }
  }
  const safe = (sql: string) => {
    try {
      return countOf(handleId, sql);
    } catch {
      return null;
    }
  };
  return {
    count,
    countSource,
    columns: sample.columns,
    rows: sample.rows,
    ms: Math.round(performance.now() - started),
    join: step.join ? { none: safe(step.join.noneSql), many: safe(step.join.manySql) } : undefined,
    conds: step.conds?.map((c) => safe(c.sql)),
  };
}

export const debugHandlers: HandlerTable = {
  debug_plan: (a) => plan(String(a.sql ?? "")),
  debug_run_step: (a) => runStep(a.handleId, a.step as DebugStep),
  // Steps run synchronously in the browser; nothing is ever in flight.
  debug_cancel: () => undefined,
};
