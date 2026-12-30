// What the MinIO screens know without asking the server: what kind of file a
// key is, which names are legal, when a delete needs a typed word, and how the
// Map lays out its blocks.

import type { StringKey } from "../../../shared/i18n";
import type { Restore, RestoreSpeed } from "./api";

const KB = 1024;
const MB = 1024 * KB;
export const GB = 1024 * MB;
/** Larger files upload in parts of this size. */
export const PART = 16 * MB;
/** Pictures up to this size are shown without asking. */
export const AUTO_IMAGE = 20 * MB;
/** The most blocks the Map draws; the rest are folded into one. */
export const MAP_MAX = 400;
/** Tags S3 allows on one object. */
export const MAX_TAGS = 10;

export type Kind =
  | "image"
  | "video"
  | "audio"
  | "json"
  | "csv"
  | "parquet"
  | "text"
  | "pdf"
  | "archive"
  | "other";
export type Group = "image" | "video" | "data" | "text" | "doc" | "archive" | "other";

export const KIND_ICON: Record<Kind, string> = {
  image: "image",
  video: "movie",
  audio: "audio_file",
  json: "data_object",
  csv: "table_view",
  parquet: "view_column",
  text: "notes",
  pdf: "picture_as_pdf",
  archive: "folder_zip",
  other: "draft",
};

export const KIND_LABEL: Record<Kind, StringKey> = {
  image: "minio.kind.image",
  video: "minio.kind.video",
  audio: "minio.kind.audio",
  json: "minio.kind.json",
  csv: "minio.kind.csv",
  parquet: "minio.kind.parquet",
  text: "minio.kind.text",
  pdf: "minio.kind.pdf",
  archive: "minio.kind.archive",
  other: "minio.kind.other",
};

/** Storage classes with a name of their own. Others show as the server has them. */
const CLASS_LABEL: Record<string, StringKey> = {
  STANDARD: "minio.class.standard",
  STANDARD_IA: "minio.class.standardIa",
  INTELLIGENT_TIERING: "objstore.s3.class.tiering",
  GLACIER_IR: "objstore.s3.class.instant",
  GLACIER: "objstore.s3.class.flexible",
  DEEP_ARCHIVE: "objstore.s3.class.deep",
};
/** What a list shows beside a file that is not in the ordinary class. */
const CLASS_MARK: Record<string, string> = {
  STANDARD_IA: "IA",
  INTELLIGENT_TIERING: "INT",
  GLACIER_IR: "GIR",
};

/** It cannot be read now: its class is an archive, and no restored copy of it is
 *  still in date. */
export function isArchived(
  archived: readonly string[],
  o: { storageClass: string; restore: Restore | null },
): boolean {
  if (!archived.includes(o.storageClass)) return false;
  return !o.restore || o.restore.ongoing || (o.restore.until ?? 0) <= Date.now();
}

/** The speeds AWS offers per archive class, with what each takes. */
export const RESTORE_SPEEDS: Record<string, readonly [RestoreSpeed, StringKey][]> = {
  GLACIER: [
    ["expedited", "objstore.s3.speed.flexExpedited"],
    ["standard", "objstore.s3.speed.flexStandard"],
    ["bulk", "objstore.s3.speed.flexBulk"],
  ],
  DEEP_ARCHIVE: [
    ["standard", "objstore.s3.speed.deepStandard"],
    ["bulk", "objstore.s3.speed.deepBulk"],
  ],
};
export const classLabel = (c: string): StringKey | null => CLASS_LABEL[c] ?? null;
export const classMark = (c: string): string | null => CLASS_MARK[c] ?? null;

/** The colour groups, in the order the legend lists them. */
export const GROUPS: readonly Group[] = [
  "image",
  "video",
  "data",
  "text",
  "doc",
  "archive",
  "other",
];

export const GROUP_LABEL: Record<Group, StringKey> = {
  image: "minio.group.image",
  video: "minio.group.video",
  data: "minio.group.data",
  text: "minio.group.text",
  doc: "minio.group.doc",
  archive: "minio.group.archive",
  other: "minio.group.other",
};

const EXT_KIND: Record<string, Kind> = {};
const kinds = (kind: Kind, exts: string) => exts.split(" ").forEach((e) => (EXT_KIND[e] = kind));
kinds("image", "jpg jpeg png gif webp avif svg ico bmp tif tiff heic");
kinds("video", "mp4 m4v mov webm mkv avi");
kinds("audio", "mp3 wav ogg m4a flac");
kinds("json", "json jsonl ndjson");
kinds("csv", "csv tsv");
kinds("parquet", "parquet");
kinds("pdf", "pdf");
kinds("archive", "gz zip tar tgz bz2 zst xz 7z rdb");
kinds("text", "txt log md sql yaml yml xml html");

/** What a file is, from its stored type when that says something, else from its
 *  extension: a listing carries no type. */
export function kindOf(key: string, contentType = ""): Kind {
  const leafName = leaf(key);
  const dot = leafName.lastIndexOf(".");
  const byName = dot < 0 ? undefined : EXT_KIND[leafName.slice(dot + 1).toLowerCase()];
  if (contentType.startsWith("image/")) return "image";
  if (contentType.startsWith("video/")) return "video";
  if (contentType.startsWith("audio/")) return "audio";
  if (byName) return byName;
  if (contentType === "application/json") return "json";
  if (contentType === "application/pdf") return "pdf";
  if (contentType.startsWith("text/")) return "text";
  return "other";
}

const GROUP_OF: Record<Kind, Group> = {
  image: "image",
  video: "video",
  audio: "other",
  json: "data",
  csv: "data",
  parquet: "data",
  text: "text",
  pdf: "doc",
  archive: "archive",
  other: "other",
};
/** Mirrors `group_of` in the Rust slice's `domain.rs`. */
export const groupOf = (key: string): Group => GROUP_OF[kindOf(key)];

/** Files that hold rows. */
export const isTable = (kind: Kind): boolean =>
  kind === "csv" || kind === "json" || kind === "parquet";

/** The last part of a key or folder. */
export const leaf = (key: string): string => key.replace(/\/$/, "").split("/").pop() ?? key;
/** The folder a key or folder is in, with its slash; "" at the top. */
export const dirOf = (key: string): string =>
  key.slice(0, key.lastIndexOf("/", key.length - 2) + 1);
export const s3uri = (bucket: string, key: string): string => "s3://" + bucket + "/" + key;

/** The address anyone can download an object from. */
export const publicUrl = (host: string, key: string): string =>
  "https://" + host + "/" + key.split("/").map(encodeURIComponent).join("/");

/** "" → [""], "a/b/" → ["", "a/", "a/b/"]. */
export function levelsOf(folder: string): string[] {
  const parts = folder.split("/").filter(Boolean);
  return ["", ...parts.map((_, i) => parts.slice(0, i + 1).join("/") + "/")];
}

export function fmtBytes(n: number): string {
  if (n < KB) return Math.round(n) + " B";
  const [div, unit] =
    n < MB ? [KB, "KB"] : n < GB ? [MB, "MB"] : n < 1024 * GB ? [GB, "GB"] : [1024 * GB, "TB"];
  const v = n / div;
  return (
    (v < 10
      ? v.toFixed(unit === "GB" || unit === "TB" ? 2 : 1)
      : v.toFixed(unit === "GB" ? 1 : 0)) +
    " " +
    unit
  );
}

/** "2.5" → bytes; null for no limit; NaN when it is not a size. */
export function parseGb(text: string): number | null {
  const s = text.trim().replace(",", ".");
  if (!s) return null;
  const n = Number(s);
  return n > 0 ? Math.round(n * GB) : NaN;
}

/** Parts a file uploads in; mirrors `part_count` in the Rust slice. */
export function partCount(size: number): number {
  if (size <= PART) return 1;
  const each = Math.max(PART, Math.ceil(Math.ceil(size / 10_000) / MB) * MB);
  return Math.ceil(size / each);
}

/** S3's rules for a bucket name, or null when it is fine (or empty). */
export function bucketProblem(name: string, taken: readonly string[]): StringKey | null {
  if (!name) return null;
  if (name.length < 3 || name.length > 63) return "minio.name.length";
  if (!/^[a-z0-9.-]+$/.test(name)) return "minio.name.chars";
  if (!/^[a-z0-9]/.test(name) || !/[a-z0-9]$/.test(name)) return "minio.name.ends";
  if (/\.\./.test(name) || /^\d+\.\d+\.\d+\.\d+$/.test(name)) return "minio.name.ip";
  if (taken.includes(name)) return "minio.name.taken";
  return null;
}

/** Why a key cannot be used, or null. */
export function keyProblem(key: string): StringKey | null {
  if (!key) return "minio.key.empty";
  if (key.startsWith("/")) return "minio.key.slash";
  if (key.includes("//")) return "minio.key.double";
  if (new TextEncoder().encode(key).length > 1024) return "minio.key.long";
  return null;
}

/** The word a delete asks for, or null when it needs none: ten objects or more
 *  anywhere, and on production any folder or more than one object. A folder
 *  still being counted is treated as large. */
export function deleteWord(ask: {
  folder?: string;
  count: number | null;
  production: boolean;
}): string | null {
  const many = ask.count === null || ask.count >= 10;
  const careful = ask.production && (!!ask.folder || (ask.count ?? 0) > 1);
  if (!many && !careful) return null;
  return ask.folder ? leaf(ask.folder) : "delete";
}

/** `text` around the first place `find` is in it, whatever the capitals. */
export function splitMatch(text: string, find: string): [string, string, string] | null {
  const at = text.toLowerCase().indexOf(find.toLowerCase());
  if (at < 0 || !find) return null;
  return [text.slice(0, at), text.slice(at, at + find.length), text.slice(at + find.length)];
}

/** The first rows of a CSV or TSV: quoted fields, doubled quotes and line
 *  breaks inside quotes. `partial` drops the last row, which may be cut. */
export function csvRows(text: string, max: number, partial: boolean): string[][] {
  const first = text.slice(0, text.indexOf("\n") + 1 || undefined);
  const sep =
    first.includes("\t") && !first.includes(",")
      ? "\t"
      : first.includes(";") && !first.includes(",")
        ? ";"
        : ",";
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  const endRow = () => {
    row.push(cell);
    cell = "";
    if (row.length > 1 || row[0]) rows.push(row);
    row = [];
  };
  let i = 0;
  for (; i < text.length && rows.length <= max; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') {
        cell += '"';
        i++;
      } else quoted = false;
    } else if (c === '"' && !cell) quoted = true;
    else if (c === sep) {
      row.push(cell);
      cell = "";
    } else if (c === "\n") endRow();
    else if (c !== "\r") cell += c;
  }
  if (i >= text.length && !partial && (cell || row.length)) endRow();
  return rows.slice(0, max);
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Squarified treemap: rectangles whose areas follow the weights, kept as close
 *  to square as they can be. One per weight, in the order given. */
export function treemap(weights: readonly number[], W: number, H: number): Rect[] {
  const out: Rect[] = weights.map(() => ({ x: 0, y: 0, w: 0, h: 0 }));
  const total = weights.reduce((a, v) => a + Math.max(0, v), 0);
  if (!total || !(W > 0) || !(H > 0)) return out;
  type Item = { i: number; a: number };
  const items: Item[] = weights
    .map((v, i) => ({ i, a: (Math.max(0, v) / total) * W * H }))
    .filter((t) => t.a > 0)
    .sort((p, q) => q.a - p.a);
  let [x, y, w, h] = [0, 0, W, H];
  let row: Item[] = [];
  const sum = (r: Item[]) => r.reduce((a, t) => a + t.a, 0);
  const worst = (r: Item[], side: number) => {
    const s = sum(r);
    return Math.max(
      (side * side * r[0]!.a) / (s * s),
      (s * s) / (side * side * r[r.length - 1]!.a),
    );
  };
  const lay = (r: Item[]) => {
    const s = sum(r);
    if (w >= h) {
      const cw = s / h;
      let cy = y;
      for (const t of r) {
        const ch = t.a / cw;
        out[t.i] = { x, y: cy, w: cw, h: ch };
        cy += ch;
      }
      x += cw;
      w -= cw;
    } else {
      const rh = s / w;
      let cx = x;
      for (const t of r) {
        const cw = t.a / rh;
        out[t.i] = { x: cx, y, w: cw, h: rh };
        cx += cw;
      }
      y += rh;
      h -= rh;
    }
  };
  let k = 0;
  while (k < items.length) {
    const side = Math.min(w, h);
    const next = [...row, items[k]!];
    if (!row.length || worst(next, side) <= worst(row, side)) {
      row = next;
      k++;
    } else {
      lay(row);
      row = [];
    }
  }
  if (row.length) lay(row);
  return out;
}

/** Split blocks into the ones drawn and the ones folded into "N smaller". */
export function capBlocks<T extends { size: number }>(
  blocks: readonly T[],
  max = MAP_MAX,
): { shown: T[]; rest: T[] } {
  const sorted = [...blocks].sort((a, b) => b.size - a.size);
  return sorted.length <= max
    ? { shown: sorted, rest: [] }
    : { shown: sorted.slice(0, max - 1), rest: sorted.slice(max - 1) };
}
