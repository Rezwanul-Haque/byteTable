// Pure import and export of Consul keys, in the shape `consul kv export`
// writes: `[{ "key", "flags", "value": base64 }]`.
//
// Import also accepts a plain JSON object, whose nesting becomes folders. It
// always produces a plan first: nothing is written until the user has read
// what would happen to each key.

import type { StringKey } from "../../../shared/i18n";
import type { ImportItem, KvEntry, KvExportRow } from "./api";
import { bytes, isSecret, keyProblem, KV_LIMIT } from "./kv";

const decodeBase64 = (text: string): string | null => {
  try {
    const bin = atob(text);
    const raw = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    return new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } catch {
    return null;
  }
};

export type ParsedImport =
  | { ok: true; items: ImportItem[] }
  | { ok: false; error: StringKey; detail?: string };

/** Read pasted JSON into a list of keys. Nothing is checked against Consul. */
export function parseImport(text: string): ParsedImport {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (e) {
    return {
      ok: false,
      error: "consul.kv.import.err.json",
      detail: e instanceof Error ? e.message : String(e),
    };
  }
  let items: ImportItem[];
  if (Array.isArray(data)) {
    items = [];
    for (const row of data as unknown[]) {
      const r = row as { key?: unknown; flags?: unknown; value?: unknown } | null;
      if (!r || typeof r.key !== "string")
        return { ok: false, error: "consul.kv.import.err.noKey" };
      const value = r.value === undefined || r.value === null ? "" : decodeBase64(String(r.value));
      if (value === null) return { ok: false, error: "consul.kv.import.err.base64" };
      items.push({ key: r.key, flags: typeof r.flags === "number" ? r.flags : 0, value });
    }
  } else if (data && typeof data === "object") {
    // A plain object: nested objects become folders, everything else a value.
    items = [];
    const walk = (o: Record<string, unknown>, path: string) => {
      for (const k of Object.keys(o)) {
        const v = o[k];
        if (v && typeof v === "object" && !Array.isArray(v)) {
          walk(v as Record<string, unknown>, path + k + "/");
        } else {
          items.push({
            key: path + k,
            flags: 0,
            value: typeof v === "string" ? v : JSON.stringify(v),
          });
        }
      }
    };
    walk(data as Record<string, unknown>, "");
  } else {
    return { ok: false, error: "consul.kv.import.err.shape" };
  }
  if (!items.length) return { ok: false, error: "consul.kv.import.err.empty" };
  return { ok: true, items };
}

export type PlanState = "new" | "change" | "same" | "bad";

export interface PlanItem extends ImportItem {
  state: PlanState;
  /** Why it cannot be imported, for `bad`. */
  why?: StringKey;
  /** What the key holds now, for `change`. Never a secret's value. */
  before?: string;
}

export interface ImportPlan {
  items: PlanItem[];
  counts: Record<PlanState, number>;
}

/**
 * Say what applying an import would do. `current` is what each target key
 * holds now (absent when it does not exist). Keys go under `prefix` when the
 * user chose to import into the open folder.
 */
export function importPlan(
  items: readonly ImportItem[],
  prefix: string,
  current: ReadonlyMap<string, KvEntry>,
): ImportPlan {
  const out: PlanItem[] = items.map((x) => {
    const key = prefix + x.key;
    const cur = current.get(key);
    const why: StringKey | null =
      keyProblem(key) ??
      (bytes(x.value) > KV_LIMIT ? "consul.kv.import.tooBig" : null) ??
      (cur?.binary ? "consul.kv.import.binary" : null);
    if (why) return { ...x, key, state: "bad", why };
    if (!cur) return { ...x, key, state: "new" };
    // `current` comes from the detail read, so a secret's value is compared
    // for real; it is just never shown.
    if (cur.value === x.value) return { ...x, key, state: "same" };
    return { ...x, key, state: "change", ...(isSecret(key) ? {} : { before: cur.value }) };
  });
  const counts: Record<PlanState, number> = { new: 0, change: 0, same: 0, bad: 0 };
  for (const item of out) counts[item.state]++;
  return { items: out, counts };
}

/** The keys an import will write: the new ones and the changed ones. */
export const importWrites = (plan: ImportPlan): ImportItem[] =>
  plan.items
    .filter((x) => x.state === "new" || x.state === "change")
    .map(({ key, value, flags }) => ({ key, value, flags }));

/** Export rows as the JSON `consul kv export` writes. */
export const exportJson = (rows: readonly KvExportRow[]): string => JSON.stringify(rows, null, 2);

/** A file name for an export: the folder with slashes as dashes, or the
 *  datacenter for the whole store. */
export function exportFileName(path: string, dc: string): string {
  const base = path.replace(/\/$/, "").replace(/\//g, "-") || dc + "-kv";
  return base + ".json";
}
