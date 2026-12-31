// A mapping's fields: what each can do, reading values out of a document, and
// turning the row inspector's edits back into what Elasticsearch stores. Pure.

import type { CellValue } from "../../../shared/api/engine";
import type { FieldInfo, Json, JsonObject } from "./api";

const NUMERIC =
  /^(long|integer|short|byte|double|float|half_float|scaled_float|unsigned_long|token_count)$/;
const INTEGER = /^(long|integer|short|byte|unsigned_long)$/;
const TEXT = /^(text|match_only_text|annotated_text|search_as_you_type|semantic_text)$/;
/** Types `wildcard` and `prefix` queries accept, besides text. */
const EXACT_STRING = /^(keyword|constant_keyword|wildcard|flattened)$/;

export const isNumeric = (type: string) => NUMERIC.test(type);
export const isText = (type: string) => TEXT.test(type);
export const isDate = (type: string) => type === "date" || type === "date_nanos";
export const isStringy = (type: string) => isText(type) || EXACT_STRING.test(type);

const TYPE_ICON: Record<string, string> = {
  keyword: "label",
  boolean: "toggle_on",
  ip: "lan",
  nested: "data_array",
};
export const typeIcon = (type: string): string =>
  TYPE_ICON[type] ??
  (isText(type) ? "notes" : isDate(type) ? "schedule" : isNumeric(type) ? "tag" : "data_object");

/** The types Add field offers. */
export const NEW_TYPES = [
  "keyword",
  "text",
  "long",
  "integer",
  "double",
  "boolean",
  "date",
  "ip",
  "object",
  "nested",
] as const;

/** The fields that hold a value of their own. */
export const columnFields = (fields: readonly FieldInfo[]) =>
  fields.filter((f) => !f.group && !f.nested);

/** The grid's columns, and the row inspector's fields: a nested list is one
 *  column holding JSON, and the fields inside it have none of their own. */
export const gridFields = (fields: readonly FieldInfo[]) => fields.filter((f) => !f.nested);

/** The name to sort on: text sorts through its keyword copy. */
export const sortKey = (f: FieldInfo): string => (isText(f.type) ? f.path + ".keyword" : f.path);

/** The date field the chart and "in the last" use: `@timestamp`, else the first. */
export function dateField(fields: readonly FieldInfo[]): string | null {
  const dates = fields.filter((f) => isDate(f.type) && !f.nested);
  return (dates.find((f) => f.path === "@timestamp") ?? dates[0])?.path ?? null;
}

const isObject = (v: Json | undefined): v is JsonObject =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The value at a dotted path. A document may spell a path as levels or as one
 *  dotted key; through a list of objects it reads each one's value. */
export function valueAt(source: Json | undefined, path: string): Json | undefined {
  if (Array.isArray(source)) {
    const all = source.map((x) => valueAt(x, path)).filter((x): x is Json => x !== undefined);
    return all.length ? all : undefined;
  }
  if (!isObject(source)) return undefined;
  if (path in source) return source[path];
  for (let i = path.indexOf("."); i > 0; i = path.indexOf(".", i + 1)) {
    const head = path.slice(0, i);
    if (head in source) {
      const found = valueAt(source[head], path.slice(i + 1));
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

/** A value as one line of a table cell. A list of objects is counted by the
 *  caller, in the user's language. */
export function cellText(v: Json | undefined): string {
  if (v === undefined || v === null) return "";
  if (Array.isArray(v)) return v.map(cellText).join(", ");
  return typeof v === "object" ? JSON.stringify(v) : String(v);
}

const hasObjects = (v: Json | undefined): boolean =>
  isObject(v) || (Array.isArray(v) && v.some((x) => typeof x === "object" && x !== null));

/** The type a grid column shows. A column holding objects is JSON whatever its
 *  field is mapped as, and draws as a SQL JSON column does. */
export function columnType(f: FieldInfo, values: readonly (Json | undefined)[]): string {
  if (f.group || values.some(hasObjects)) return "json";
  // The grid reads "binary" as raw bytes; Elasticsearch stores base64 text.
  return f.type === "binary" ? "base64" : f.type;
}

/** A value as a grid cell takes it. A list of plain values reads as one line. */
export function toCell(type: string, v: Json | undefined): CellValue {
  if (v === undefined || v === null) return null;
  if (type === "json") return JSON.stringify(v);
  return typeof v === "object" ? cellText(v) : v;
}

/** Whether a value needs the JSON editor rather than an input. */
export const needsJson = (type: string, v: Json | undefined): boolean =>
  type === "json" || (typeof v === "object" && v !== null);

/** What was typed in a grid cell, as Elasticsearch stores it. Empty is null, as
 *  in the SQL grid: the field is removed. */
export function fromCell(f: FieldInfo, text: string, before: Json | undefined): Json {
  if (text.trim() === "") return null;
  if (f.type === "boolean" && /^(true|false)$/i.test(text.trim())) {
    return text.trim().toLowerCase() === "true";
  }
  return fromInspector(inspectorType(f, before), text, before);
}

// -- Row inspector --------------------------------------------------------------

/** The inspector's editor for a field, chosen by its type and by what this
 *  document really holds there: any field may hold a list, and a date may be
 *  stored as a number. */
export function inspectorType(f: FieldInfo, v: Json | undefined): string {
  if (f.group || (typeof v === "object" && v !== null)) return "JSON";
  if (f.type === "boolean") return "boolean";
  if (isDate(f.type)) return typeof v === "number" ? "integer" : "timestamp";
  if (INTEGER.test(f.type)) return "integer";
  return isNumeric(f.type) ? "numeric" : "text";
}

/** A value as the inspector takes it. A date with an offset is shown as the UTC
 *  moment it is, because the date editor reads and writes UTC. */
export function toInspector(type: string, v: Json | undefined): CellValue {
  if (v === undefined || v === null) return null;
  if (type === "JSON") return JSON.stringify(v, null, 2);
  if (typeof v === "object") return JSON.stringify(v);
  if (type === "timestamp" && typeof v === "string" && /[+-]\d{2}:?\d{2}$/.test(v)) {
    const at = Date.parse(v);
    if (/T/.test(v) && !Number.isNaN(at)) return isoOf(at);
  }
  return v;
}

/** `2026-09-25T10:00:00Z`: ISO 8601 without the milliseconds. */
export const isoOf = (ms: number): string => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");

/** An inspector edit as Elasticsearch stores it. `before` is what the document
 *  held, whose way of writing a date is kept. Throws on JSON that is not valid. */
export function fromInspector(type: string, v: CellValue, before: Json | undefined): Json {
  if (v === null) return null;
  if (type === "JSON") return typeof v === "string" ? (JSON.parse(v) as Json) : v;
  if ((type === "integer" || type === "numeric") && typeof v === "string") {
    const n = Number(v);
    // Past 2^53 a number would lose digits; Elasticsearch reads the text too.
    const exact =
      v.trim() !== "" && !Number.isNaN(n) && (!/^-?\d+$/.test(v.trim()) || Number.isSafeInteger(n));
    return exact ? n : v;
  }
  if (type === "timestamp" && typeof v === "string") {
    const spaced = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
    // The editor writes `2026-09-25 10:00:00`, in UTC.
    if (spaced.test(v) && !(typeof before === "string" && spaced.test(before))) {
      return v.replace(" ", "T") + "Z";
    }
  }
  return v;
}

// -- New documents and new fields -------------------------------------------------

function setPath(out: JsonObject, path: string, value: Json): void {
  const parts = path.split(".");
  let at = out;
  for (const p of parts.slice(0, -1)) {
    const next = at[p];
    if (isObject(next)) at = next;
    else at = at[p] = {} as JsonObject;
  }
  at[parts.at(-1)!] = value;
}

/** A document to start from: every mapped field with an empty value. */
export function skeleton(fields: readonly FieldInfo[], now: number): JsonObject {
  const out: JsonObject = {};
  for (const f of columnFields(fields)) {
    const empty: Json = isDate(f.type)
      ? isoOf(now)
      : f.type === "boolean"
        ? false
        : isNumeric(f.type)
          ? 0
          : isStringy(f.type)
            ? ""
            : null;
    // A type whose empty value is not known (an address, a place) is left for
    // the user: an empty string would be refused.
    setPath(out, f.path, empty);
  }
  return out;
}

export type FieldProblem = "name" | "exists" | "notObject";

/** Why a field cannot be added, or the mapping that adds it. */
export function newField(
  fields: readonly FieldInfo[],
  rawPath: string,
  type: string,
): { problem: FieldProblem; at: string } | { properties: JsonObject } {
  const path = rawPath.trim();
  if (!/^[A-Za-z_@][\w@-]*(\.[A-Za-z_@][\w@-]*)*$/.test(path)) return { problem: "name", at: path };
  if (fields.some((f) => f.path === path || f.path.startsWith(path + "."))) {
    return { problem: "exists", at: path };
  }
  const leaf: JsonObject =
    type === "text"
      ? { type, fields: { keyword: { type: "keyword", ignore_above: 256 } } }
      : { type };
  const parts = path.split(".");
  let node = leaf;
  for (let i = parts.length - 1; i > 0; i--) {
    const at = parts.slice(0, i).join(".");
    const parent = fields.find((f) => f.path === at);
    if (parent && !parent.group) return { problem: "notObject", at };
    // A nested list has to be named as one, or Elasticsearch reads this as an
    // attempt to turn it into a plain object.
    node = {
      ...(parent?.type === "nested" ? { type: "nested" } : {}),
      properties: { [parts[i]!]: node },
    };
  }
  return { properties: { [parts[0]!]: node } };
}
