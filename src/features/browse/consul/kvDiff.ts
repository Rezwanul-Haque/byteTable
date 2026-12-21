// Pure comparison of two Consul values: the side-by-side rows for Compare, and
// the setting-by-setting compare for two JSON values. The line alignment both
// rest on is shared (`shared/lineDiff.ts`).

import { diffLines, type DiffRow } from "../../../shared/lineDiff";

export { diffLines, type DiffRow };

/** A run of unchanged lines, collapsed. */
export interface GapRow {
  t: "gap";
  n: number;
}

/** Hide long runs of equal lines, keeping `context` lines around each
 *  difference. */
export function collapseSame(rows: readonly DiffRow[], context = 2): (DiffRow | GapRow)[] {
  const keep = rows.map(() => false);
  rows.forEach((r, i) => {
    if (r.t === "same") return;
    for (let k = Math.max(0, i - context); k <= Math.min(rows.length - 1, i + context); k++) {
      keep[k] = true;
    }
  });
  const out: (DiffRow | GapRow)[] = [];
  let skipped = 0;
  rows.forEach((r, i) => {
    if (keep[i]) {
      if (skipped) {
        out.push({ t: "gap", n: skipped });
        skipped = 0;
      }
      out.push(r);
    } else skipped++;
  });
  if (skipped) out.push({ t: "gap", n: skipped });
  return out;
}

/** A JSON value as `{ "a.b[0]": "text of the leaf" }`. */
export function flatten(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (v: unknown, path: string) => {
    if (v && typeof v === "object") {
      const keys = Object.keys(v);
      if (!keys.length) out[path || "(top)"] = Array.isArray(v) ? "[]" : "{}";
      for (const k of keys) {
        const child = (v as Record<string, unknown>)[k];
        walk(child, Array.isArray(v) ? path + "[" + k + "]" : path ? path + "." + k : k);
      }
    } else out[path || "(top)"] = JSON.stringify(v);
  };
  walk(value, "");
  return out;
}

/** One setting that differs. `del`: only in this key. `add`: only in the other. */
export type FieldDiff =
  | { path: string; t: "chg"; a: string; b: string }
  | { path: string; t: "del"; a: string }
  | { path: string; t: "add"; b: string };

/** The settings that differ between two JSON values, whatever their key order
 *  or spacing. */
export function diffFields(a: unknown, b: unknown): FieldDiff[] {
  const x = flatten(a);
  const y = flatten(b);
  const out: FieldDiff[] = [];
  for (const k of Object.keys(x)) {
    if (!(k in y)) out.push({ path: k, t: "del", a: x[k]! });
    else if (x[k] !== y[k]) out.push({ path: k, t: "chg", a: x[k]!, b: y[k]! });
  }
  for (const k of Object.keys(y)) {
    if (!(k in x)) out.push({ path: k, t: "add", b: y[k]! });
  }
  return out.sort((p, q) => p.path.localeCompare(q.path));
}

/** How two values compare, for the verdict line. */
export type Verdict =
  | { kind: "same" }
  /** JSON equal, text not: only order or spacing differs. */
  | { kind: "sameSettings" }
  | { kind: "settings"; count: number; lines: number }
  | { kind: "lines"; count: number };

export interface Comparison {
  rows: DiffRow[];
  /** Rows that are not `same`. */
  lineDiffs: number;
  /** Both sides are JSON objects or arrays, so they can be compared by setting. */
  bothJson: boolean;
  fields: FieldDiff[];
  verdict: Verdict;
}

const asJsonContainer = (text: string): unknown => {
  try {
    const v: unknown = JSON.parse(text);
    return v && typeof v === "object" ? v : undefined;
  } catch {
    return undefined;
  }
};

export function compare(left: string, right: string): Comparison {
  const rows = diffLines(left, right);
  const lineDiffs = rows.filter((r) => r.t !== "same").length;
  const ja = asJsonContainer(left);
  const jb = asJsonContainer(right);
  const bothJson = ja !== undefined && jb !== undefined;
  const fields = bothJson ? diffFields(ja, jb) : [];
  let verdict: Verdict;
  if (bothJson) {
    if (fields.length) verdict = { kind: "settings", count: fields.length, lines: lineDiffs };
    else verdict = lineDiffs ? { kind: "sameSettings" } : { kind: "same" };
  } else verdict = lineDiffs ? { kind: "lines", count: lineDiffs } : { kind: "same" };
  return { rows, lineDiffs, bothJson, fields, verdict };
}
