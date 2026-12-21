// Pure text rules of the Consul value editor: what language a value is
// written in, which lines open a foldable block, and whether JSON is valid.
//
// The editor itself is CodeMirror (`components/CkvCode.tsx`); these are the
// rules it is given, kept here so they can be tested without a DOM.

import type { StringKey } from "../../../shared/i18n";

export type KvLang = "json" | "yaml" | "hcl" | "text";

export const LANGS: readonly KvLang[] = ["json", "yaml", "hcl", "text"];

export const LANG_LABEL: Record<KvLang, StringKey> = {
  json: "consul.kv.lang.json",
  yaml: "consul.kv.lang.yaml",
  hcl: "consul.kv.lang.hcl",
  text: "consul.kv.lang.text",
};

/** What a value is written in, judged from its text. Consul stores bytes: this
 *  is never saved with the key. */
export function kvLang(value: string): KvLang {
  const t = value.trim();
  if (/^[{[]/.test(t)) return "json";
  if (!t.includes("\n")) return "text";
  if (/^\s*[\w.-]+\s*=\s*\S/m.test(t) || /^\s*\w+(\s+"[^"]*")*\s*\{\s*$/m.test(t)) return "hcl";
  if (/^---\s*$/m.test(t) || /^\s*(- )?[\w.-]+:(\s|$)/m.test(t)) return "yaml";
  return "text";
}

// -- folding -----------------------------------------------------------------

export interface Fold {
  /** The last line of the block, 0-based. */
  end: number;
}

/** A line with its strings blanked and its comment removed, so a bracket
 *  inside either is not counted. */
const bare = (line: string): string =>
  line.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""').replace(/(^|\s)(#|\/\/).*$/, "");

const indentOf = (line: string): number => /^\s*/.exec(line)![0].length;

/**
 * Where the block that line `i` opens ends, or -1 when the line opens none.
 * Lines are 0-based. JSON and HCL fold on brackets; YAML folds on indentation.
 * Plain text does not fold.
 */
export function foldEnd(lines: readonly string[], i: number, lang: KvLang): number {
  if (lang === "text") return -1;
  const t = bare(lines[i]!).trimEnd();
  if (!t.trim()) return -1;
  if (lang === "yaml") {
    let j = i + 1;
    while (j < lines.length && !lines[j]!.trim()) j++;
    if (j >= lines.length || indentOf(lines[j]!) <= indentOf(lines[i]!)) return -1;
    let end = j;
    for (let k = j; k < lines.length; k++) {
      if (!lines[k]!.trim()) continue;
      if (indentOf(lines[k]!) <= indentOf(lines[i]!)) break;
      end = k;
    }
    return end;
  }
  if (!/[{[]$/.test(t)) return -1;
  let depth = 0;
  for (let j = i; j < lines.length; j++) {
    const b = bare(lines[j]!);
    for (let k = 0; k < b.length; k++) {
      const c = b[k];
      if (c === "{" || c === "[") depth++;
      else if (c === "}" || c === "]") {
        depth--;
        if (depth === 0) return j > i ? j : -1;
      }
    }
  }
  return -1;
}

/** Every line that opens a block, with where it ends. */
export function foldRanges(lines: readonly string[], lang: KvLang): Map<number, Fold> {
  const out = new Map<number, Fold>();
  if (lang === "text") return out;
  for (let i = 0; i < lines.length; i++) {
    const end = foldEnd(lines, i, lang);
    if (end > i) out.set(i, { end });
  }
  return out;
}

/** The lines "Fold all" folds: every block except one that wraps the whole
 *  value, which would leave a single line and nothing to read. */
export function foldAllStarts(text: string, lang: KvLang): number[] {
  const lines = text.split("\n");
  const folds = foldRanges(lines, lang);
  let last = lines.length - 1;
  while (last > 0 && !lines[last]!.trim()) last--;
  return [...folds.keys()].filter((i) => !(i === 0 && folds.get(i)!.end >= last));
}

// -- JSON checking -----------------------------------------------------------

export type JsonCheck =
  | { ok: true; value: unknown }
  | { ok: false; message: StringKey; vars: Record<string, string>; line: number };

/** Problems a JSON value can have, in the user's words. */
type Problem =
  | "consul.kv.json.unexpectedEnd"
  | "consul.kv.json.unexpected"
  | "consul.kv.json.expectedValue"
  | "consul.kv.json.expectedName"
  | "consul.kv.json.trailingComma"
  | "consul.kv.json.expectedColon"
  | "consul.kv.json.expectedComma"
  | "consul.kv.json.badString"
  | "consul.kv.json.badNumber"
  | "consul.kv.json.extra";

class JsonProblem extends Error {
  constructor(
    readonly problem: Problem,
    readonly at: number,
  ) {
    super(problem);
  }
}

/**
 * Check JSON and say where the first problem is.
 *
 * `JSON.parse` decides validity, but its error position is not portable: V8
 * reports one and WebKit, which the desktop app runs on macOS, does not. So on
 * failure the text is walked once more here to find the line.
 */
export function checkJson(text: string): JsonCheck {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    const found = locate(text);
    const at = Math.min(found.at, text.length);
    const line = text.slice(0, at).split("\n").length;
    const ch = text[at];
    return {
      ok: false,
      message: found.problem,
      vars: { char: ch === undefined ? "" : ch === "\n" ? "↵" : ch },
      line,
    };
  }
}

/** Walk JSON text and return its first problem. Only called on text
 *  `JSON.parse` already refused. */
function locate(src: string): { problem: Problem; at: number } {
  let i = 0;
  const ws = () => {
    while (i < src.length && /\s/.test(src[i]!)) i++;
  };
  const fail = (problem: Problem, at = i): never => {
    throw new JsonProblem(i >= src.length ? "consul.kv.json.unexpectedEnd" : problem, at);
  };
  const string = () => {
    const start = i;
    i++; // opening quote
    while (i < src.length) {
      const c = src[i]!;
      if (c === '"') {
        i++;
        return;
      }
      if (c === "\n") throw new JsonProblem("consul.kv.json.badString", start);
      if (c === "\\") {
        const next = src[i + 1];
        if (next === "u") {
          if (!/^[0-9a-fA-F]{4}$/.test(src.slice(i + 2, i + 6))) {
            throw new JsonProblem("consul.kv.json.badString", i);
          }
          i += 6;
          continue;
        }
        if (next === undefined || !'"\\/bfnrt'.includes(next)) {
          throw new JsonProblem("consul.kv.json.badString", i);
        }
        i += 2;
        continue;
      }
      i++;
    }
    throw new JsonProblem("consul.kv.json.badString", start);
  };
  const value = () => {
    ws();
    const c = src[i];
    if (c === undefined) fail("consul.kv.json.unexpectedEnd");
    if (c === "{") {
      i++;
      ws();
      if (src[i] === "}") {
        i++;
        return;
      }
      for (let first = true; ; first = false) {
        ws();
        if (!first && src[i] === "}") fail("consul.kv.json.trailingComma");
        if (src[i] !== '"') fail("consul.kv.json.expectedName");
        string();
        ws();
        if (src[i] !== ":") fail("consul.kv.json.expectedColon");
        i++;
        value();
        ws();
        if (src[i] === ",") {
          i++;
          continue;
        }
        if (src[i] === "}") {
          i++;
          return;
        }
        fail("consul.kv.json.expectedComma");
      }
    }
    if (c === "[") {
      i++;
      ws();
      if (src[i] === "]") {
        i++;
        return;
      }
      for (let first = true; ; first = false) {
        ws();
        if (!first && src[i] === "]") fail("consul.kv.json.trailingComma");
        value();
        ws();
        if (src[i] === ",") {
          i++;
          continue;
        }
        if (src[i] === "]") {
          i++;
          return;
        }
        fail("consul.kv.json.expectedComma");
      }
    }
    if (c === '"') {
      string();
      return;
    }
    const word = /^(true|false|null)(?![\w$])/.exec(src.slice(i, i + 6));
    if (word) {
      i += word[1]!.length;
      return;
    }
    const num = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/.exec(src.slice(i));
    if (num) {
      i += num[0].length;
      return;
    }
    if (c === "-" || /\d/.test(c!)) fail("consul.kv.json.badNumber");
    fail(
      c === "}" || c === "]" || c === ","
        ? "consul.kv.json.expectedValue"
        : "consul.kv.json.unexpected",
    );
  };

  try {
    value();
    ws();
    if (i < src.length) return { problem: "consul.kv.json.extra", at: i };
    // `JSON.parse` refused it and this walk did not: point at the start.
    return { problem: "consul.kv.json.unexpected", at: 0 };
  } catch (e) {
    if (e instanceof JsonProblem) return { problem: e.problem, at: e.at };
    throw e;
  }
}

/** A JSON value with every object's keys in alphabetical order. */
export function sortJsonKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJsonKeys);
  if (value && typeof value === "object") {
    const src = value as Record<string, unknown>;
    return Object.keys(src)
      .sort()
      .reduce<Record<string, unknown>>((out, k) => {
        out[k] = sortJsonKeys(src[k]);
        return out;
      }, {});
  }
  return value;
}

/** What a run of JSON text is, for colouring it outside the editor. */
export type JsonTok = "key" | "string" | "number" | "bool" | "null" | "punct" | null;

const JSON_TOKEN =
  /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false)\b|\b(null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|([{}[\],])/g;

/**
 * Split JSON text into coloured runs, with the editor's token kinds: a string
 * followed by a colon is a key. Plain text between tokens (spaces, newlines)
 * is kept with kind `null`, so joining every run gives back the input exactly.
 */
export function jsonRuns(text: string): { text: string; tok: JsonTok }[] {
  const out: { text: string; tok: JsonTok }[] = [];
  let last = 0;
  JSON_TOKEN.lastIndex = 0;
  for (let m = JSON_TOKEN.exec(text); m; m = JSON_TOKEN.exec(text)) {
    if (m.index > last) out.push({ text: text.slice(last, m.index), tok: null });
    if (m[1] !== undefined) {
      out.push({ text: m[1], tok: m[2] ? "key" : "string" });
      if (m[2]) out.push({ text: m[2], tok: "punct" });
    } else if (m[3]) out.push({ text: m[3], tok: "bool" });
    else if (m[4]) out.push({ text: m[4], tok: "null" });
    else if (m[5]) out.push({ text: m[5], tok: "number" });
    else if (m[6]) out.push({ text: m[6], tok: "punct" });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last), tok: null });
  return out;
}
