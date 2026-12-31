// The filter builder: one condition per row, as in the SQL data view, turned
// into Query DSL. Pure.
//
// `matches` goes in `bool.must`, so it sets the score. Everything else goes in
// `bool.filter` or `bool.must_not`, which narrow the result without changing it.
//
// Two rules follow from what Elasticsearch accepts:
// - `wildcard` and `prefix` only work on strings, so "contains" and "begins
//   with" are offered for text and keyword fields and not for numbers or dates.
// - A field inside a nested list is only found by a `nested` query, so its
//   clause is wrapped in one.

import { t, type StringKey } from "../../../shared/i18n";
import type { FieldInfo, Json, JsonObject } from "./api";
import { isDate, isNumeric, isStringy, isText } from "./fields";

export type Op =
  | "eq"
  | "neq"
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "matches"
  | "contains"
  | "ncontains"
  | "begins"
  | "in"
  | "last"
  | "exists"
  | "nexists";

/** The "any field" choice: full-text search over everything. */
export const ANY = "*";

export interface Cond {
  id: string;
  enabled: boolean;
  /** A field's path, or {@link ANY}. */
  col: string;
  op: Op;
  value: string;
  /** Written by a click on the time chart. */
  zoom?: boolean;
}

const OPS: { id: Op; label: string | StringKey; fits: (f: FieldInfo) => boolean }[] = [
  { id: "eq", label: "=", fits: () => true },
  { id: "neq", label: "≠", fits: () => true },
  { id: "gt", label: ">", fits: (f) => isNumeric(f.type) || isDate(f.type) },
  { id: "gte", label: "≥", fits: (f) => isNumeric(f.type) || isDate(f.type) },
  { id: "lt", label: "<", fits: (f) => isNumeric(f.type) || isDate(f.type) },
  { id: "lte", label: "≤", fits: (f) => isNumeric(f.type) || isDate(f.type) },
  { id: "matches", label: "elastic.op.matches", fits: (f) => isText(f.type) },
  { id: "contains", label: "flt.contains", fits: (f) => isStringy(f.type) },
  { id: "ncontains", label: "flt.notContains", fits: (f) => isStringy(f.type) },
  { id: "begins", label: "flt.beginsWith", fits: (f) => isStringy(f.type) },
  { id: "in", label: "flt.inList", fits: () => true },
  { id: "last", label: "elastic.op.last", fits: (f) => isDate(f.type) },
  { id: "exists", label: "elastic.op.exists", fits: () => true },
  { id: "nexists", label: "elastic.op.nexists", fits: () => true },
];

export const opLabel = (op: Op): string => {
  const label = OPS.find((o) => o.id === op)!.label;
  return label.includes(".") ? t(label as StringKey) : label;
};

export const opNeedsValue = (op: Op) => op !== "exists" && op !== "nexists";

const fieldAt = (fields: readonly FieldInfo[], path: string) => fields.find((f) => f.path === path);

/** The operators a field offers. */
export function opsFor(col: string, fields: readonly FieldInfo[]): Op[] {
  if (col === ANY) return ["matches"];
  const f = fieldAt(fields, col);
  return OPS.filter((o) => (f ? o.fits(f) : o.id === "eq")).map((o) => o.id);
}

export const newCond = (over: Partial<Cond> = {}): Cond => ({
  id: crypto.randomUUID(),
  enabled: true,
  col: ANY,
  op: "matches",
  value: "",
  ...over,
});

/** Point a condition at another field, keeping its operator if that fits. */
export function withCol(c: Cond, col: string, fields: readonly FieldInfo[]): Cond {
  const ops = opsFor(col, fields);
  return { ...c, col, op: ops.includes(c.op) ? c.op : ops[0]!, zoom: false };
}

const LAST = /^(?:now-)?\d+[smhdw]$/;

/** Whether a condition counts: ticked, with a value its operator can use. */
export const condReady = (c: Cond): boolean =>
  c.enabled &&
  (!opNeedsValue(c.op) || c.value.trim() !== "") &&
  (c.op !== "last" || LAST.test(c.value.trim()));

/** A value typed by its field. A whole number too large for JavaScript stays
 *  text, which Elasticsearch reads exactly. */
function typed(raw: string, f: FieldInfo | undefined): Json {
  const v = raw.trim();
  if (f?.type === "boolean" && /^(true|false)$/i.test(v)) return v.toLowerCase() === "true";
  if (f && isNumeric(f.type) && v !== "" && !Number.isNaN(Number(v))) {
    const n = Number(v);
    return /^-?\d+$/.test(v) && !Number.isSafeInteger(n) ? v : n;
  }
  return v;
}

/** `*` and `?` in what the user typed are looked for as themselves. */
const literal = (v: string) => v.replace(/[\\*?]/g, "\\$&");

type Place = "must" | "filter" | "must_not";

/** One condition as a clause, and where in the bool query it goes. */
export function condClause(
  c: Cond,
  fields: readonly FieldInfo[],
): { place: Place; clause: JsonObject } {
  const f = c.col === ANY ? undefined : fieldAt(fields, c.col);
  const text = !!f && isText(f.type);
  const exact = text && f.keyword ? c.col + ".keyword" : c.col;
  const v = typed(c.value, f);
  const raw = c.value.trim();
  const equals: JsonObject = text ? { match_phrase: { [c.col]: v } } : { term: { [c.col]: v } };
  const contains: JsonObject = text
    ? { match: { [c.col]: { query: raw, operator: "and" } } }
    : { wildcard: { [c.col]: "*" + literal(raw) + "*" } };
  const exists: JsonObject = { exists: { field: c.col } };
  const [place, clause] = ((): [Place, JsonObject] => {
    switch (c.op) {
      case "matches":
        return [
          "must",
          c.col === ANY ? { query_string: { query: raw } } : { match: { [c.col]: raw } },
        ];
      case "eq":
        return ["filter", equals];
      case "neq":
        return ["must_not", equals];
      case "gt":
      case "gte":
      case "lt":
      case "lte":
        return ["filter", { range: { [c.col]: { [c.op]: v } } }];
      case "contains":
        return ["filter", contains];
      case "ncontains":
        return ["must_not", contains];
      case "begins":
        return ["filter", { prefix: { [exact]: raw } }];
      case "in": {
        const list = c.value.split(",").filter((x) => x.trim() !== "");
        return ["filter", { terms: { [exact]: list.map((x) => typed(x, f)) } }];
      }
      case "last":
        return ["filter", { range: { [c.col]: { gte: "now-" + raw.replace(/^now-/, "") } } }];
      case "exists":
        return ["filter", exists];
      case "nexists":
        return ["must_not", exists];
    }
  })();
  return { place, clause: f?.nested ? { nested: { path: f.nested, query: clause } } : clause };
}

/** Every ticked condition must hold. Null when none counts. */
export function condsQuery(
  conds: readonly Cond[],
  fields: readonly FieldInfo[],
): JsonObject | null {
  const bool: Partial<Record<Place, Json[]>> = {};
  for (const c of conds.filter(condReady)) {
    const { place, clause } = condClause(c, fields);
    (bool[place] ??= []).push(clause);
  }
  if (!Object.keys(bool).length) return null;
  // In this order, so the same conditions always read the same.
  const out: JsonObject = {};
  for (const p of ["must", "filter", "must_not"] as const) if (bool[p]) out[p] = bool[p];
  return { bool: out };
}

const condText = (c: Cond): string =>
  c.col === ANY
    ? '"' + c.value.trim() + '"'
    : c.col + " " + opLabel(c.op) + (opNeedsValue(c.op) ? " " + c.value.trim() : "");

/** The applied conditions in words. */
export const condsText = (conds: readonly Cond[]): string =>
  conds.filter(condReady).map(condText).join(" AND ");
