// Pure rules of the Consul key-value workspace: what a key name means, how the
// flat key list becomes folders, and how a value reads in a list.
//
// Consul KV is flat. A "folder" is only the part of a key before a slash, so
// the tree is derived from key names and never stored. A key that ends in a
// slash is a folder marker: an empty key that keeps an empty folder visible,
// the same way Consul's own UI does. Markers are not keys.
//
// `isSecret`, `isMarker` and `keyProblem` mirror the Rust domain
// (`src-tauri/src/features/registry/domain/mod.rs`), which is the copy that
// decides what is written to disk and to Consul. Keep them in step.

import type { StringKey } from "../../../shared/i18n";
import type { KvEntry } from "./api";

/** Consul refuses a value larger than 512 KB. */
export const KV_LIMIT = 512 * 1024;

export const isMarker = (key: string): boolean => key.endsWith("/");

/** The folder a key sits in, with its trailing slash ("" at the top). */
export const dirOf = (key: string): string => key.slice(0, key.lastIndexOf("/") + 1);

/** A key's own name, without its folder. */
export const leafOf = (key: string): string => key.slice(key.lastIndexOf("/") + 1);

/** The folder above a folder ("a/b/" → "a/"). */
export const parentOf = (folder: string): string => dirOf(folder.slice(0, -1));

/** Whether a key looks like it holds a secret: its path has a `secret/` or
 *  `secrets/` folder, or its name ends in one of the usual words. */
export function isSecret(key: string): boolean {
  return (
    /(^|\/)secrets?\//i.test(key) ||
    /(password|passwd|token|api_key|private_key|secret)$/i.test(key)
  );
}

/** Why a key name is refused, or null when it is fine. */
export function keyProblem(key: string): StringKey | null {
  if (!key) return "consul.kv.key.empty";
  if (key.startsWith("/")) return "consul.kv.key.leadingSlash";
  if (key.includes("//")) return "consul.kv.key.doubleSlash";
  if (/\s/.test(key)) return "consul.kv.key.spaces";
  if (!/^[A-Za-z0-9,_./:\-@]+$/.test(key)) return "consul.kv.key.chars";
  return null;
}

// -- values ------------------------------------------------------------------

/** What a value reads as. Consul stores bytes; this is ByteTable's reading. */
export type ValueKind = "json" | "bool" | "number" | "url" | "multiline" | "text";

export function valueKind(value: string): ValueKind {
  const s = value.trim();
  if (/^[{[]/.test(s)) {
    try {
      JSON.parse(s);
      return "json";
    } catch {
      return "text";
    }
  }
  if (/^(true|false)$/i.test(s)) return "bool";
  if (/^-?\d+(\.\d+)?$/.test(s)) return "number";
  if (/^https?:\/\//.test(s)) return "url";
  if (s.includes("\n")) return "multiline";
  return "text";
}

export const KIND_ICON: Record<ValueKind, string> = {
  json: "data_object",
  bool: "toggle_on",
  number: "pin",
  url: "link",
  text: "notes",
  multiline: "subject",
};

export const KIND_LABEL: Record<ValueKind, StringKey> = {
  json: "consul.kv.kind.json",
  bool: "consul.kv.kind.bool",
  number: "consul.kv.kind.number",
  url: "consul.kv.kind.url",
  text: "consul.kv.kind.text",
  multiline: "consul.kv.kind.text",
};

/** Text and multi-line text are the same kind for the "kind changed" warning. */
/** A key's icon. The value decides it once it has been read; before that the
 *  name says only whether it looks like a secret. */
export function keyIcon(key: string, entry: KvEntry | undefined): { name: string; lock: boolean } {
  if (entry && (entry.session || entry.lockIndex > 0)) return { name: "lock", lock: true };
  if (isSecret(key)) return { name: "key", lock: false };
  if (!entry || entry.binary) return { name: "notes", lock: false };
  return { name: KIND_ICON[valueKind(entry.value)], lock: false };
}

export const sameKind = (a: ValueKind, b: ValueKind): boolean =>
  a === b || ((a === "text" || a === "multiline") && (b === "text" || b === "multiline"));

/** Size in bytes of a string as UTF-8, which is what Consul stores. */
export function bytes(value: string): number {
  let n = 0;
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

export function fmtBytes(n: number): string {
  if (n < 1024) return n + " B";
  if (n < 1048576) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + " KB";
  return (n / 1048576).toFixed(1) + " MB";
}

/** The first line of a value, cut to `max` characters. */
export function oneLine(value: string | null | undefined, max = 60): string {
  const s = (value ?? "").split("\n")[0] ?? "";
  return s.length > max ? s.slice(0, max) + "…" : s;
}

/** Where `query` occurs in `text`, ignoring case: the start of every match. */
export function matchStarts(text: string, query: string): number[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const hay = text.toLowerCase();
  const out: number[] = [];
  for (let at = hay.indexOf(q); at >= 0; at = hay.indexOf(q, at + q.length)) out.push(at);
  return out;
}

/** The first place a search text occurs in a value, with a little of the line
 *  around it, for a search result row. */
export interface MatchSnippet {
  /** Text on the same line before the match, cut at the start with "…". */
  before: string;
  /** The matched text as the value spells it. */
  match: string;
  /** Text on the same line after the match, cut at the end with "…". */
  after: string;
  /** The 1-based line of the match. */
  line: number;
  /** How many times the text occurs in the value. */
  count: number;
}

export function matchSnippet(value: string, query: string, radius = 28): MatchSnippet | null {
  const starts = matchStarts(value, query);
  const at = starts[0];
  if (at === undefined) return null;
  const len = query.trim().length;
  const lineStart = value.lastIndexOf("\n", at - 1) + 1;
  const nl = value.indexOf("\n", at + len);
  const lineEnd = nl < 0 ? value.length : nl;
  const from = Math.max(lineStart, at - radius);
  const to = Math.min(lineEnd, at + len + radius);
  return {
    before: (from > lineStart ? "…" : "") + value.slice(from, at).trimStart(),
    match: value.slice(at, at + len),
    after: value.slice(at + len, to).trimEnd() + (to < lineEnd ? "…" : ""),
    line: value.slice(0, at).split("\n").length,
    count: starts.length,
  };
}

/** How many fields an object or items an array holds, for a list row. */
export function jsonSize(value: string): { count: number; array: boolean } | null {
  try {
    const parsed: unknown = JSON.parse(value);
    if (Array.isArray(parsed)) return { count: parsed.length, array: true };
    if (parsed && typeof parsed === "object") {
      return { count: Object.keys(parsed).length, array: false };
    }
  } catch {
    // Not JSON after all.
  }
  return null;
}

// -- folders -----------------------------------------------------------------

/** How many real keys (not folder markers) a key list holds. */
export const kvCount = (keys: readonly string[]): number =>
  keys.reduce((n, k) => n + (isMarker(k) ? 0 : 1), 0);

export interface TreeNode {
  name: string;
  /** With a trailing slash; "" for the root. */
  path: string;
  /** Keys under this folder, at any depth. Markers are not counted. */
  keys: number;
  dirs: TreeNode[];
  /** The full keys directly in this folder, sorted. */
  leaves: string[];
}

interface Building {
  name: string;
  path: string;
  dirs: Map<string, Building>;
  leaves: string[];
}

/** The whole store as a tree, optionally keeping only keys whose name contains
 *  `filter`. A folder with no key left is dropped. */
export function kvTree(keys: readonly string[], filter = ""): TreeNode {
  const root: Building = { name: "", path: "", dirs: new Map(), leaves: [] };
  const q = filter.trim().toLowerCase();
  for (const key of keys) {
    if (q && !key.toLowerCase().includes(q)) continue;
    const parts = key.split("/");
    let node = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i]!;
      let next = node.dirs.get(seg);
      if (!next) {
        next = {
          name: seg,
          path: parts.slice(0, i + 1).join("/") + "/",
          dirs: new Map(),
          leaves: [],
        };
        node.dirs.set(seg, next);
      }
      node = next;
    }
    if (!isMarker(key)) node.leaves.push(key);
  }
  const finish = (n: Building): TreeNode => {
    const dirs = [...n.dirs.values()].sort((a, b) => a.name.localeCompare(b.name)).map(finish);
    return {
      name: n.name,
      path: n.path,
      keys: n.leaves.length + dirs.reduce((sum, d) => sum + d.keys, 0),
      dirs,
      leaves: n.leaves.slice().sort((a, b) => a.localeCompare(b)),
    };
  };
  return finish(root);
}

export interface FolderDir {
  name: string;
  path: string;
  /** Keys under the folder, at any depth. */
  keys: number;
}

export interface FolderListing {
  prefix: string;
  dirs: FolderDir[];
  /** The full keys directly in the folder, sorted. Markers left out. */
  leaves: string[];
}

/** One folder's own contents: its sub-folders, with how many keys sit under
 *  each, and its keys. */
export function kvList(keys: readonly string[], prefix: string): FolderListing {
  const dirs = new Map<string, FolderDir>();
  const leaves: string[] = [];
  for (const key of keys) {
    if (!key.startsWith(prefix) || key === prefix) continue;
    const rest = key.slice(prefix.length);
    const slash = rest.indexOf("/");
    if (slash < 0) {
      leaves.push(key);
      continue;
    }
    const name = rest.slice(0, slash);
    let dir = dirs.get(name);
    if (!dir) {
      dir = { name, path: prefix + name + "/", keys: 0 };
      dirs.set(name, dir);
    }
    if (!isMarker(key)) dir.keys++;
  }
  return {
    prefix,
    dirs: [...dirs.values()].sort((a, b) => a.name.localeCompare(b.name)),
    leaves: leaves.sort((a, b) => a.localeCompare(b)),
  };
}

/** Keys whose full path contains the text, sorted. Markers left out. */
export function kvNameMatches(keys: readonly string[], text: string): string[] {
  const q = text.trim().toLowerCase();
  if (!q) return [];
  return keys
    .filter((k) => !isMarker(k) && k.toLowerCase().includes(q))
    .sort((a, b) => a.localeCompare(b));
}

/** The folders a new key would bring into being: those on its path that hold
 *  no key yet. */
export function freshFolders(keys: readonly string[], key: string): string[] {
  const out: string[] = [];
  const parts = key.split("/").slice(0, -1);
  parts.forEach((_, i) => {
    const folder = parts.slice(0, i + 1).join("/") + "/";
    if (!keys.some((k) => k.startsWith(folder))) out.push(folder);
  });
  return out;
}

/** The folders above a key or folder, outermost first: what the tree opens to
 *  show it. */
export function foldersAbove(target: string): string[] {
  const parts = target.split("/").slice(0, -1);
  return parts.map((_, i) => parts.slice(0, i + 1).join("/") + "/");
}

/** Where `openKv` lands for a target: "" or "a/b/" is a folder, anything else
 *  is a key in its folder. */
export function kvTarget(
  target: string,
  key?: string | null,
): { path: string; sel: string | null } {
  if (target === "" || isMarker(target)) return { path: target, sel: key ?? null };
  return { path: dirOf(target), sel: target };
}

/** Shell-quote a value for `curl -d '…'` and `consul kv put key '…'`. */
export const shellQuote = (value: string): string => "'" + value.replace(/'/g, "'\\''") + "'";
