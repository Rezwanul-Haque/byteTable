// Converting a Consul value between JSON and YAML, for the editor's ⋮ menu.
//
// A conversion only rewrites the editor's text: the result goes through the
// same review as any edit ("What will change", then Save). It refuses rather
// than guesses whenever the other format cannot hold the value exactly, and it
// reports what YAML had that JSON drops (comments, anchors), so the person
// sees the loss before they save.
//
// The `yaml` package is loaded on first use, so it costs nothing until then.

import { jsonRuns } from "./kvText";

/** Why a conversion was refused. */
export type ConvertFail =
  | "invalid" // the source does not parse; `detail` has the parser's message
  | "multiDoc" // a YAML stream of several documents is not one JSON value
  | "bigInt" // an integer past 2^53 would be rounded on the way through
  | "nonJson" // a YAML value JSON has no form for (.inf, .nan)
  | "empty";

/** What the conversion dropped, for the toast. */
export type ConvertNote = "comments" | "aliases";

export type Converted =
  | { ok: true; text: string; notes: ConvertNote[] }
  | { ok: false; reason: ConvertFail; detail?: string };

const isUnsafeInt = (n: number) => Number.isInteger(n) && !Number.isSafeInteger(n);

/** An integer literal in JSON text that a JavaScript number would round. */
function hasUnsafeJsonInt(text: string): boolean {
  return jsonRuns(text).some(
    (r) => r.tok === "number" && /^-?\d+$/.test(r.text) && isUnsafeInt(Number(r.text)),
  );
}

/** JSON text → YAML text. Keys keep their order; nothing is folded or wrapped. */
export async function jsonToYaml(text: string): Promise<Converted> {
  if (!text.trim()) return { ok: false, reason: "empty" };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (e) {
    return { ok: false, reason: "invalid", detail: e instanceof Error ? e.message : String(e) };
  }
  if (hasUnsafeJsonInt(text)) return { ok: false, reason: "bigInt" };
  const YAML = await import("yaml");
  // YAML 1.1 output quotes the strings a 1.1 reader would otherwise take for a
  // boolean or an octal ("yes", "on", "0755"): many readers still speak 1.1.
  const out = YAML.stringify(value, { version: "1.1", lineWidth: 0, indent: 2 });
  return { ok: true, text: out.replace(/\n$/, ""), notes: [] };
}

/** YAML text → JSON text, indented two spaces. */
export async function yamlToJson(text: string): Promise<Converted> {
  if (!text.trim()) return { ok: false, reason: "empty" };
  const YAML = await import("yaml");
  const docs = YAML.parseAllDocuments(text);
  if (!Array.isArray(docs) || docs.length === 0) return { ok: false, reason: "empty" };
  if (docs.length > 1) return { ok: false, reason: "multiDoc" };
  const doc = docs[0]!;
  const err = doc.errors[0];
  if (err) return { ok: false, reason: "invalid", detail: err.message };

  let comments = !!(doc.commentBefore || doc.comment);
  let aliases = false;
  let bigInt = false;
  let nonJson = false;
  YAML.visit(doc, {
    Node(_, node) {
      if (node.comment || node.commentBefore) comments = true;
    },
    Pair(_, pair) {
      const k = pair.key as { comment?: string | null; commentBefore?: string | null } | null;
      if (k && (k.comment || k.commentBefore)) comments = true;
    },
    Alias() {
      aliases = true;
    },
    Scalar(_, s) {
      if (typeof s.value === "number") {
        if (!Number.isFinite(s.value)) nonJson = true;
        else if (isUnsafeInt(s.value)) bigInt = true;
      }
    },
  });
  if (bigInt) return { ok: false, reason: "bigInt" };
  if (nonJson) return { ok: false, reason: "nonJson" };

  const value: unknown = doc.toJS({ maxAliasCount: 1000 });
  if (value === undefined) return { ok: false, reason: "empty" };
  const notes: ConvertNote[] = [];
  if (comments) notes.push("comments");
  if (aliases) notes.push("aliases");
  return { ok: true, text: JSON.stringify(value, null, 2), notes };
}
