// The MinIO console's commands: a few reads, close to `mc`'s so a pasted one
// often works. The assistant writes these too, and its answers are checked with
// this same parser.

const UNIT: Record<string, number> = { "": 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 };
const AGE: Record<string, number> = { m: 60, h: 3600, d: 86_400, w: 604_800 };
/** The longest a share link can last, in seconds. */
const MAX_SHARE = 604_800;
export const FIND_LIMIT = 100;
export const FIND_MAX = 1000;

export type FindSort = "name" | "size" | "age";
export interface FindOptions {
  name?: string;
  larger?: number;
  smaller?: number;
  /** Seconds. */
  olderThan?: number;
  newerThan?: number;
  sort: FindSort;
  limit: number;
}

export type MinioCommand =
  | { op: "help" | "clear" | "buckets" }
  | { op: "ls" | "du"; bucket: string; prefix: string }
  | { op: "stat" | "versions"; bucket: string; key: string }
  | { op: "share"; bucket: string; key: string; seconds: number }
  | { op: "find"; bucket: string; prefix: string; find: FindOptions };

export type CommandProblem =
  | { why: "unknown" | "option" | "size" | "age" | "sort" | "limit"; what: string }
  | { why: "writes"; what: string }
  | { why: "bucket" | "key" | "quote" | "extra"; what: string }
  | { why: "hole"; what: string };

export type Parsed = { ok: true; command: MinioCommand } | { ok: false; problem: CommandProblem };

/** Words, with quotes and backslash-escaped spaces kept together. Null when a
 *  quote is not closed. */
function words(line: string): string[] | null {
  const out: string[] = [];
  let cur = "";
  let open = "";
  let has = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (open) {
      if (c === open) open = "";
      else cur += c;
    } else if (c === '"' || c === "'") {
      open = c;
      has = true;
    } else if (c === "\\" && /[\s"']/.test(line[i + 1] ?? "")) {
      cur += line[++i];
      has = true;
    } else if (/\s/.test(c)) {
      if (has) out.push(cur);
      cur = "";
      has = false;
    } else {
      cur += c;
      has = true;
    }
  }
  if (open) return null;
  if (has) out.push(cur);
  return out;
}

export function parseSize(text: string): number | null {
  const m = /^(\d+(?:\.\d+)?)\s*([KMGT]?)(?:i?B)?$/i.exec(text);
  return m ? Math.round(Number(m[1]) * UNIT[m[2]!.toUpperCase()]!) : null;
}

/** "30d" → seconds. */
export function parseAge(text: string): number | null {
  const m = /^(\d+(?:\.\d+)?)([mhdw])$/i.exec(text);
  return m ? Math.round(Number(m[1]) * AGE[m[2]!.toLowerCase()]!) : null;
}

const WRITES =
  /^(rm|rb|mv|cp|mb|put|pipe|mirror|sync|tag|undo|ilm|quota|anonymous|version|retention)$/;

export function parseMinioCommand(raw: string): Parsed {
  const no = (why: CommandProblem["why"], what: string): Parsed => ({
    ok: false,
    problem: { why, what } as CommandProblem,
  });
  const all = words(raw.trim());
  if (!all) return no("quote", raw);
  // `mc ls` and `aws s3 ls` mean the same here.
  if (all[0] === "mc") all.shift();
  else if (all[0] === "aws" && all[1] === "s3") all.splice(0, 2);
  const op = (all.shift() ?? "").toLowerCase();
  if (op === "help" || op === "?") return { ok: true, command: { op: "help" } };
  if (op === "clear" || op === "cls") return { ok: true, command: { op: "clear" } };
  if (WRITES.test(op)) return no("writes", op);
  if (!/^(ls|du|find|stat|versions|share)$/.test(op)) return no("unknown", op);
  const hole = all.find((w) => /<[^>]+>/.test(w));
  if (hole) return no("hole", /<[^>]+>/.exec(hole)![0]);

  const find: FindOptions = { sort: "name", limit: FIND_LIMIT };
  let seconds = 3600;
  const places: string[] = [];
  const allowed =
    op === "find"
      ? ["name", "larger", "smaller", "older-than", "newer-than", "sort", "limit"]
      : op === "share"
        ? ["expire"]
        : [];
  for (let i = 0; i < all.length; i++) {
    const w = all[i]!;
    if (!w.startsWith("--")) {
      places.push(w);
      continue;
    }
    const eq = w.indexOf("=");
    const flag = w.slice(2, eq < 0 ? undefined : eq);
    const value = eq < 0 ? all[++i] : w.slice(eq + 1);
    if (!allowed.includes(flag) || value === undefined) return no("option", "--" + flag);
    if (flag === "name") find.name = value;
    else if (flag === "larger" || flag === "smaller") {
      const n = parseSize(value);
      if (n === null) return no("size", value);
      find[flag] = n;
    } else if (flag === "sort") {
      if (value !== "name" && value !== "size" && value !== "age") return no("sort", value);
      find.sort = value;
    } else if (flag === "limit") {
      const n = Number(value);
      if (!Number.isInteger(n) || n < 1) return no("limit", value);
      find.limit = Math.min(n, FIND_MAX);
    } else {
      const s = parseAge(value);
      if (s === null) return no("age", value);
      if (flag === "older-than") find.olderThan = s;
      else if (flag === "newer-than") find.newerThan = s;
      else if (s > MAX_SHARE) return no("age", value);
      else seconds = s;
    }
  }
  if (places.length > 1) return no("extra", places[1]!);
  const place = (places[0] ?? "").replace(/^s3:\/\//, "").replace(/^\/+/, "");
  if (!place) return op === "ls" ? { ok: true, command: { op: "buckets" } } : no("bucket", op);
  const slash = place.indexOf("/");
  const bucket = slash < 0 ? place : place.slice(0, slash);
  const rest = slash < 0 ? "" : place.slice(slash + 1);
  if (op === "find") return { ok: true, command: { op, bucket, prefix: rest, find } };
  if (op === "ls" || op === "du") {
    // These are about a folder, whether or not its slash was typed.
    const prefix = rest && !rest.endsWith("/") ? rest + "/" : rest;
    return { ok: true, command: { op, bucket, prefix } };
  }
  if (!rest || rest.endsWith("/")) return no("key", op);
  return op === "share"
    ? { ok: true, command: { op, bucket, key: rest, seconds } }
    : { ok: true, command: { op: op as "stat" | "versions", bucket, key: rest } };
}

/** The bucket a command is about, when it is about one. */
export const bucketOf = (c: MinioCommand): string | null => ("bucket" in c ? c.bucket : null);

/** A place as it has to be typed. */
export const quoted = (place: string): string =>
  /[\s"'\\]/.test(place) ? '"' + place.replace(/["\\]/g, "\\$&") + '"' : place;
