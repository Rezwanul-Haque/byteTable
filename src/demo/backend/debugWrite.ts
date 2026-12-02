// UPDATE and DELETE as a dry run, for the demo's query debugger. A port of
// `src-tauri/src/features/query_debug/domain/write.rs`.
//
// A write is never run. The statement is rewritten into the SELECT that finds
// the rows it would change — built from slices of the user's own text — and
// that SELECT is stepped as usual (FROM, each JOIN, WHERE, ORDER BY, LIMIT). A
// last `write` step says how many rows the write would change and shows them;
// for an UPDATE each SET column's new value appears beside the row as
// `→ column`. Only SELECTs ever run.

import type { DebugStep, PlanOutcome } from "../../features/workspaces/debugServer";
import { cannot, oneLine, plan, type Tok } from "./debug";

/** A SELECT assembled from slices of the original text and literals, keeping
 *  where each slice came from so step ranges map back onto the user's text. */
class Synth {
  text = "";
  private map: [number, number, number][] = [];
  constructor(private origLen: number) {}
  lit(s: string): void {
    this.text += s;
  }
  take(orig: string, a: number, b: number): void {
    this.map.push([this.text.length, a, b - a]);
    this.text += orig.slice(a, b);
  }
  /** An offset in `text` as one in the original (a literal maps forward). */
  toOrig(at: number): number {
    for (const [syn, orig, len] of this.map) {
      if (at <= syn + len) return at >= syn ? orig + (at - syn) : orig;
    }
    return this.origLen;
  }
}

/** Clause keywords that end a write's table list or SET list. */
const WRITE_MARKS = new Set(["set", "from", "using", "where", "order", "limit", "returning"]);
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
  "set",
  "from",
  "order",
  "limit",
  "returning",
]);

/** `"main"."t"` → `t`; `o.status` → `status`. */
const bareName = (name: string) =>
  name
    .split(".")
    .pop()!
    .replace(/[`"[\]]/g, "");

/** The last part of a dotted name, quotes kept: `"main"."t"` → `"t"`. */
function lastPart(name: string): string {
  let quote: string | null = null;
  let cut = 0;
  for (let i = 0; i < name.length; i++) {
    const c = name[i]!;
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "`") quote = c;
    else if (c === ".") cut = i + 1;
  }
  return name.slice(cut);
}

/** Plan an UPDATE or DELETE (token 0 is the verb). `toks` has no trailing `;`. */
export function planWrite(sql: string, toks: Tok[]): PlanOutcome {
  const end = toks.length;
  const top = (i: number) => (i < end && toks[i]?.depth === 0 ? toks[i]!.word : undefined);
  const start = (t: number) => toks[t]!.start;
  const stop = (t: number) => toks[t]!.end;
  const text = (a: number, b: number) => sql.slice(start(a), stop(b));
  const isUpdate = top(0) === "update";
  const bodyStart = 1;

  // ---- clause marks after the verb ----
  const marks: number[] = [];
  for (let i = bodyStart; i < end; i++) {
    const w = top(i);
    if (w && WRITE_MARKS.has(w) && (w !== "order" || top(i + 1) === "by")) marks.push(i);
  }
  /** A clause's tokens: from its keyword to before the next mark. */
  const after = (at: number): [number, number] => [at, (marks.find((i) => i > at) ?? end) - 1];
  const find = (kw: string, from: number) => marks.find((i) => top(i) === kw && i >= from);

  // ---- the target and the source ----
  const source: [number, number][] = [];
  let target: [number, number];
  let setSeg: [number, number] | undefined;
  let extraFrom: [number, number] | undefined;
  if (isUpdate) {
    const setAt = find("set", bodyStart);
    if (setAt === undefined || setAt === bodyStart) return cannot({ reason: "unreadableWrite" });
    target = [bodyStart, setAt - 1];
    setSeg = after(setAt);
    const fromAt = find("from", setAt);
    extraFrom = fromAt === undefined ? undefined : after(fromAt);
  } else if (top(bodyStart) === "from") {
    const tLast = after(bodyStart)[1];
    if (tLast <= bodyStart) return cannot({ reason: "unreadableWrite" });
    target = [bodyStart + 1, tLast];
    const extra = find("using", tLast) ?? find("from", tLast + 1);
    extraFrom = extra === undefined ? undefined : after(extra);
  } else {
    // DELETE a FROM t a JOIN x … (MySQL) or DELETE t WHERE …
    const fromAt = find("from", bodyStart);
    const tLast = fromAt === undefined ? after(bodyStart)[1] : fromAt - 1;
    if (tLast < bodyStart) return cannot({ reason: "unreadableWrite" });
    for (let i = bodyStart; i <= tLast; i++) {
      if (toks[i]!.depth === 0 && toks[i]!.punct === ",")
        return cannot({ reason: "multipleTargets" });
    }
    target = [bodyStart, tLast];
    extraFrom = fromAt === undefined ? undefined : after(fromAt);
  }

  // Where the rows come from, and how the target is named in the SELECT.
  const namedInFrom = !isUpdate && extraFrom !== undefined && top(bodyStart) !== "from";
  let q: string;
  let targetTable: string;
  if (namedInFrom) {
    const name = text(target[0], target[1]).replace(/\.\*$/, "");
    const [sf, sl] = extraFrom!;
    source.push([sf + 1, sl]);
    targetTable = resolveAlias(sql, toks, sf + 1, sl, name) ?? name;
    q = name;
  } else {
    source.push(target);
    if (extraFrom) source.push([extraFrom[0] + 1, extraFrom[1]]);
    // The first relation of the target list: its alias, else its last part.
    const alias = aliasOf(toks, target[0], target[1]);
    targetTable = text(target[0], target[0]);
    q = alias === null ? lastPart(targetTable) : text(alias, alias);
  }
  const joined =
    source.length > 1 ||
    source.some(([a, b]) => {
      for (let i = a; i <= b; i++) {
        if (toks[i]!.depth === 0 && (toks[i]!.punct === "," || top(i) === "join")) return true;
      }
      return false;
    });

  // ---- the select list ----
  // DELETE: the rows that would go. UPDATE: the rows, then each SET column's
  // new value as `→ column` (when every assignment reads `column = value`).
  let preview = false;
  let selectList = `${q}.*`;
  if (setSeg) {
    const [sAt, sLast] = setSeg;
    const parts: [number, number][] = [];
    let from = sAt + 1;
    for (let k = sAt + 1; k <= sLast + 1; k++) {
      const comma = k === sLast + 1 || (toks[k]!.depth === 0 && toks[k]!.punct === ",");
      if (!comma) continue;
      if (k > from) parts.push([from, k - 1]);
      from = k + 1;
    }
    const cols = parts.map(([a, b]) => {
      const assign = toks[a + 1]?.punct === "=";
      const colOk = toks[a]!.word !== undefined && toks[a]!.word !== "'";
      return assign && colOk && a + 2 <= b
        ? `${text(a + 2, b)} AS "→ ${bareName(text(a, a))}"`
        : null;
    });
    if (cols.length > 0 && cols.every((c) => c !== null)) {
      preview = true;
      selectList = `${selectList}, ${cols.join(", ")}`;
    }
  }

  // ---- the SELECT, from the user's own slices ----
  const build = (list: string): Synth => {
    const synth = new Synth(sql.length);
    synth.lit(`SELECT ${list}\nFROM `);
    source.forEach(([a, b], k) => {
      if (k > 0) synth.lit(", ");
      synth.take(sql, start(a), stop(b));
    });
    // WHERE, ORDER BY and LIMIT as written; RETURNING is about the write.
    const tailFrom =
      find("where", bodyStart) ?? find("order", bodyStart) ?? find("limit", bodyStart);
    if (tailFrom !== undefined) {
      let k = tailFrom;
      while (k < end) {
        const last = after(k)[1];
        if (["where", "order", "limit"].includes(top(k) ?? "")) {
          synth.lit("\n");
          synth.take(sql, start(k), stop(last));
        }
        k = last + 1;
      }
    }
    return synth;
  };
  const synth = build(selectList);

  const sub = plan(synth.text);
  if (sub.kind !== "ready") return sub;
  const steps = sub.plan.steps;
  for (const st of steps) st.range = [synth.toOrig(st.range[0]), synth.toOrig(st.range[1])];

  // The SELECT step means nothing for a write; the dry-run step replaces it as
  // the last word, with the whole SELECT as its query.
  const last = steps[steps.length - 1];
  if (!last) return cannot({ reason: "unreadableWrite" });
  const kept = steps.filter((s) => s.key !== "select" && s.key !== "distinct");

  const countSql: string[] = [];
  if (joined) {
    // One target row can match several source rows but is written once:
    // count distinct target rows.
    const d = new Synth(sql.length);
    d.lit(`SELECT DISTINCT ${q}.*\nFROM `);
    source.forEach(([a, b], k) => {
      if (k > 0) d.lit(", ");
      d.take(sql, start(a), stop(b));
    });
    const w = find("where", bodyStart);
    if (w !== undefined) {
      d.lit("\n");
      d.take(sql, start(w), stop(after(w)[1]));
    }
    const dp = plan(d.text);
    const ds = dp.kind === "ready" ? dp.plan.steps.find((s) => s.key === "distinct") : undefined;
    if (ds) countSql.push(`SELECT COUNT(*) FROM (\n${ds.sql}\n) bt_step`);
  }
  countSql.push(...last.countSql);

  const [range, kw, stepText]: [[number, number], string, string] = setSeg
    ? [[start(setSeg[0]), stop(setSeg[1])], "UPDATE", oneLine(text(setSeg[0] + 1, setSeg[1]))]
    : [[start(0), stop(target[1])], "DELETE", oneLine(text(target[0], target[1]))];
  const write: DebugStep = {
    key: "write",
    clause: "write",
    kw,
    text: stepText,
    table: targetTable,
    range,
    sql: last.sql,
    countSql,
    alwaysCount: joined,
    notes: [{ kind: "dryRun" }],
  };
  kept.push(write);
  return {
    kind: "ready",
    plan: {
      ...sub.plan,
      steps: kept,
      write: {
        kind: isUpdate ? "update" : "delete",
        table: bareName(targetTable),
        joined,
        preview,
      },
    },
  };
}

/** The alias token of the relation at `rel` (within `[rel, last]`), if any. */
function aliasOf(toks: Tok[], rel: number, last: number): number | null {
  const w = (i: number) => (toks[i]?.depth === 0 ? toks[i]!.word : undefined);
  if (w(rel + 1) === "as" && rel + 2 <= last) return rel + 2;
  const next = w(rel + 1);
  if (rel + 1 <= last && next && next !== "'" && !NOT_ALIAS.has(next)) return rel + 1;
  return null;
}

/** The table an alias stands for in a FROM list (`… FROM orders o …` → orders). */
function resolveAlias(
  sql: string,
  toks: Tok[],
  a: number,
  b: number,
  alias: string,
): string | null {
  const want = alias.toLowerCase();
  const starts = [a];
  for (let i = a; i < b; i++) {
    const t = toks[i]!;
    if (t.depth === 0 && (t.punct === "," || t.word === "join")) starts.push(i + 1);
  }
  for (const rel of starts) {
    if (rel > b || toks[rel]!.word === undefined) continue;
    const name = sql.slice(toks[rel]!.start, toks[rel]!.end);
    const al = aliasOf(toks, rel, b);
    const hit =
      al !== null
        ? sql.slice(toks[al]!.start, toks[al]!.end).toLowerCase() === want
        : name.toLowerCase() === want || bareName(name).toLowerCase() === want;
    if (hit) return name;
  }
  return null;
}
