// Notebook cells on the engines whose language is their shell's: MongoDB
// (mongosh, ```mongodb), Redis (redis-cli, ```redis) and Typesense (the HTTP
// console, ```http). What a cell may do from a notebook, and how its reply
// becomes the notebook's table. CQL and PartiQL live in nosqlCells.ts.
//
// Same rules as every notebook: Run all never changes data. Each engine adds
// what its shell has that a notebook must not do:
//
// - mongodb: the shell runs reads only; `use`, help and clear are the shell's
//   own and mean nothing in a cell (cells run in the notebook's database).
// - redis:   reads are an ALLOWLIST — anything unrecognised is a write. KEYS
//   walks the whole keyspace and blocks the server: it warns first, like a
//   DynamoDB scan. SELECT (cells run in the notebook's db), anything carrying a
//   credential, and blocking / subscribing commands are never run.
// - http:    GET reads, as does a multi-search POST; every other method writes.

import type { CellValue } from "../../shared/api/engine";
import type { StringKey } from "../../shared/i18n";
import type { FindResult, AggregateResult, MongoDoc } from "../browse/mongo/api";
import { fieldUnion, scalar } from "../browse/mongo/helpers";
import { planShellCommand, type ShellPlan } from "../browse/mongo/shellPlan";
import type { RespReply } from "../browse/redis/api";
import { carriesSecret, tokenizeCommand } from "../browse/redis/helpers";
import type { HttpConsoleRequest, HttpConsoleResponse } from "../browse/typesense/api";
import { parseConsoleCommand } from "../browse/typesense/httpConsole";
import { toCellValue, type CellTable, type NoSqlKind } from "./nosqlCells";

/** A cell's kind, and — for a refused one — why. */
export interface CellVerdict {
  kind: NoSqlKind;
  reason?: StringKey;
}

// ---- MongoDB ---------------------------------------------------------------

/** The rows a `find` returns into a cell when the line does not say `.limit()`. */
export const MONGO_CELL_LIMIT = 200;

export function classifyMongo(text: string): CellVerdict {
  const plan = planShellCommand(text, MONGO_CELL_LIMIT);
  switch (plan.kind) {
    case "use":
      return { kind: "refused", reason: "notebook.mongoUseRefused" };
    case "help":
    case "clear":
      return { kind: "refused", reason: "notebook.shellOnlyRefused" };
    default:
      // Every command the shell runs is a read; one it cannot parse runs, and
      // fails with the shell's own message.
      return { kind: "read" };
  }
}

/** The plan a mongo cell runs (the shell's, with the notebook's row default). */
export const mongoCellPlan = (text: string): ShellPlan => planShellCommand(text, MONGO_CELL_LIMIT);

/** A document value as a grid cell: ObjectId / date as their text, the rest as is. */
const mongoValue = (v: unknown): CellValue => toCellValue(scalar(v));

/** Documents as a table: top-level fields as columns, in first-seen order. */
export function mongoDocsTable(docs: MongoDoc[], total?: number): CellTable {
  const columns = fieldUnion(docs);
  return {
    columns,
    rows: docs.map((d) => columns.map((c) => mongoValue((d as Record<string, unknown>)[c]))),
    rowCount: total ?? docs.length,
    truncated: total !== undefined && total > docs.length,
  };
}

/** A `find` page: the matched count is the row count, what came back the rows. */
export const mongoFindTable = (r: FindResult): CellTable => mongoDocsTable(r.docs, r.matched);
export const mongoAggregateTable = (r: AggregateResult): CellTable => mongoDocsTable(r.docs);

/** One value in a one-column table (a count, a list of names). */
export const singleColumn = (column: string, values: unknown[]): CellTable => ({
  columns: [column],
  rows: values.map((v) => [mongoValue(v)]),
  rowCount: values.length,
});

// ---- Redis -----------------------------------------------------------------

/** Commands a notebook may run without asking: they only read. */
const REDIS_READS = new Set([
  "GET",
  "MGET",
  "GETRANGE",
  "STRLEN",
  "EXISTS",
  "TYPE",
  "TTL",
  "PTTL",
  "EXPIRETIME",
  "PEXPIRETIME",
  "SCAN",
  "DBSIZE",
  "RANDOMKEY",
  "DUMP",
  "HGET",
  "HMGET",
  "HGETALL",
  "HKEYS",
  "HVALS",
  "HLEN",
  "HEXISTS",
  "HSCAN",
  "HSTRLEN",
  "HRANDFIELD",
  "LRANGE",
  "LLEN",
  "LINDEX",
  "LPOS",
  "SMEMBERS",
  "SISMEMBER",
  "SMISMEMBER",
  "SCARD",
  "SSCAN",
  "SRANDMEMBER",
  "SINTER",
  "SUNION",
  "SDIFF",
  "SINTERCARD",
  "ZRANGE",
  "ZRANGEBYSCORE",
  "ZREVRANGE",
  "ZREVRANGEBYSCORE",
  "ZRANGEBYLEX",
  "ZREVRANGEBYLEX",
  "ZSCORE",
  "ZMSCORE",
  "ZRANK",
  "ZREVRANK",
  "ZCARD",
  "ZCOUNT",
  "ZLEXCOUNT",
  "ZSCAN",
  "ZRANDMEMBER",
  "XRANGE",
  "XREVRANGE",
  "XLEN",
  "PFCOUNT",
  "GETBIT",
  "BITCOUNT",
  "BITPOS",
  "GEOPOS",
  "GEODIST",
  "GEOHASH",
  "GEOSEARCH",
  "GEORADIUS_RO",
  "GEORADIUSBYMEMBER_RO",
  "INFO",
  "PING",
  "ECHO",
  "TIME",
  "LASTSAVE",
  "ROLE",
  "LOLWUT",
  "JSON.GET",
  "JSON.MGET",
  "JSON.TYPE",
  "JSON.STRLEN",
  "JSON.ARRLEN",
  "JSON.OBJLEN",
  "JSON.OBJKEYS",
]);

/** Two-word reads: `CONFIG GET`, `CLIENT LIST`, … */
const REDIS_READ_PAIRS = new Set([
  "CONFIG GET",
  "CLIENT LIST",
  "CLIENT INFO",
  "CLIENT GETNAME",
  "MEMORY USAGE",
  "MEMORY STATS",
  "OBJECT ENCODING",
  "OBJECT FREQ",
  "OBJECT IDLETIME",
  "OBJECT REFCOUNT",
  "SLOWLOG GET",
  "SLOWLOG LEN",
  "CLUSTER INFO",
  "CLUSTER NODES",
  "CLUSTER SLOTS",
  "CLUSTER SHARDS",
  "CLUSTER KEYSLOT",
  "CLUSTER COUNTKEYSINSLOT",
  "COMMAND COUNT",
  "COMMAND INFO",
  "COMMAND DOCS",
  "XINFO STREAM",
  "XINFO GROUPS",
  "XINFO CONSUMERS",
  "LATENCY LATEST",
  "LATENCY HISTORY",
]);

/** Commands that block the connection, or turn it into a subscriber. */
const REDIS_BLOCKING = new Set([
  "MONITOR",
  "SUBSCRIBE",
  "PSUBSCRIBE",
  "SSUBSCRIBE",
  "BLPOP",
  "BRPOP",
  "BLMOVE",
  "BRPOPLPUSH",
  "BZPOPMIN",
  "BZPOPMAX",
  "BLMPOP",
  "BZMPOP",
  "XREAD",
  "XREADGROUP",
  "WAIT",
  "WAITAOF",
]);

export function classifyRedis(text: string): CellVerdict {
  const tokens = tokenizeCommand(text.trim());
  const cmd = (tokens[0] ?? "").toUpperCase();
  if (!cmd) return { kind: "read" };
  if (carriesSecret(tokens)) return { kind: "refused", reason: "notebook.secretRefused" };
  if (cmd === "SELECT") return { kind: "refused", reason: "notebook.redisSelectRefused" };
  if (REDIS_BLOCKING.has(cmd)) return { kind: "refused", reason: "notebook.blockingRefused" };
  if (cmd === "KEYS") return { kind: "scan" };
  if (REDIS_READS.has(cmd)) return { kind: "read" };
  if (REDIS_READ_PAIRS.has(cmd + " " + (tokens[1] ?? "").toUpperCase())) return { kind: "read" };
  return { kind: "write" };
}

/** A scalar reply as a cell. */
function respValue(r: RespReply): CellValue {
  switch (r.kind) {
    case "status":
    case "error":
      return r.value;
    case "int":
      return r.value;
    case "bulk":
      return r.value;
    case "array":
      return JSON.stringify(r.items.map(respJson));
  }
}
function respJson(r: RespReply): unknown {
  return r.kind === "array" ? r.items.map(respJson) : respValue(r);
}

/** Replies that are flat field/value pairs, by command. */
const PAIRED: Record<string, [string, string]> = {
  HGETALL: ["field", "value"],
  "CONFIG GET": ["parameter", "value"],
};

/**
 * A Redis reply as a table, shaped by the command that asked for it:
 * HGETALL / CONFIG GET as field–value rows, ZRANGE … WITHSCORES as
 * member–score, SCAN-family as the keys of one page (truncated while the
 * cursor is not 0), INFO as field–value rows, any other array one value a row,
 * and a single reply as one cell.
 */
export function redisTable(command: string, r: RespReply): CellTable {
  const tokens = tokenizeCommand(command.trim()).map((t) => t.toUpperCase());
  const cmd = tokens[0] ?? "";
  const pairKey = PAIRED[cmd]
    ? cmd
    : PAIRED[cmd + " " + (tokens[1] ?? "")]
      ? cmd + " " + tokens[1]
      : null;
  if (r.kind === "array") {
    if (
      /^(SCAN|HSCAN|SSCAN|ZSCAN)$/.test(cmd) &&
      r.items.length === 2 &&
      r.items[1]?.kind === "array"
    ) {
      const cursor = respValue(r.items[0]!);
      const page = r.items[1].items;
      const paired = cmd === "HSCAN" || cmd === "ZSCAN";
      const table = paired
        ? pairs(page, cmd === "HSCAN" ? ["field", "value"] : ["member", "score"])
        : { columns: ["key"], rows: page.map((i) => [respValue(i)]), rowCount: page.length };
      return { ...table, truncated: String(cursor) !== "0" };
    }
    if (pairKey) return pairs(r.items, PAIRED[pairKey]!);
    if (cmd.startsWith("Z") && tokens.includes("WITHSCORES"))
      return pairs(r.items, ["member", "score"]);
    return {
      columns: ["value"],
      rows: r.items.map((i) => [respValue(i)]),
      rowCount: r.items.length,
    };
  }
  if (cmd === "INFO" && r.kind === "bulk" && r.value) {
    const rows = r.value
      .split(/\r?\n/)
      .filter((l) => l && !l.startsWith("#") && l.includes(":"))
      .map((l) => [l.slice(0, l.indexOf(":")), l.slice(l.indexOf(":") + 1)]);
    return { columns: ["field", "value"], rows, rowCount: rows.length };
  }
  return { columns: ["reply"], rows: [[respValue(r)]], rowCount: 1 };
}

function pairs(items: RespReply[], columns: [string, string]): CellTable {
  const rows: CellValue[][] = [];
  for (let i = 0; i + 1 < items.length; i += 2)
    rows.push([respValue(items[i]!), respValue(items[i + 1]!)]);
  return { columns, rows, rowCount: rows.length };
}

// ---- Typesense HTTP ------------------------------------------------------

/** A cell's request, or why it cannot be one. No collection is assumed: a
 *  notebook cell spells its path out. */
export function httpCellRequest(text: string): { request: HttpConsoleRequest } | { error: string } {
  const parsed = parseConsoleCommand(text, "");
  return parsed.ok ? { request: parsed.request } : { error: parsed.message };
}

export function classifyHttp(text: string): CellVerdict {
  const parsed = httpCellRequest(text);
  // A line that does not parse runs, and fails with the console's message.
  if ("error" in parsed) return { kind: "read" };
  const { method, path } = parsed.request;
  if (method === "GET") return { kind: "read" };
  if (method === "POST" && /^\/multi_search\b/.test(path)) return { kind: "read" };
  return { kind: "write" };
}

/** Objects as a table: the union of their keys, nested values as JSON. */
function objectsTable(items: Record<string, unknown>[]): CellTable {
  const columns: string[] = [];
  for (const it of items)
    for (const k of Object.keys(it)) if (!columns.includes(k)) columns.push(k);
  return {
    columns,
    rows: items.map((it) => columns.map((c) => toCellValue(it[c]))),
    rowCount: items.length,
  };
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const allRecords = (v: unknown): v is Record<string, unknown>[] =>
  Array.isArray(v) && v.every(isRecord);

/**
 * A Typesense response as a table: a search's hits as their documents (found
 * as the row count), a list of objects (collections, keys) as rows, an object
 * wrapping one such list (`{ synonyms: [...] }`) as that list, any other
 * object as field–value rows, and anything else as one cell.
 */
export function httpTable(body: unknown): CellTable {
  if (isRecord(body) && Array.isArray(body.hits)) {
    const docs = body.hits.map((h) => (isRecord(h) && isRecord(h.document) ? h.document : {}));
    const table = objectsTable(docs);
    const found = typeof body.found === "number" ? body.found : docs.length;
    return { ...table, rowCount: found, truncated: found > docs.length };
  }
  if (allRecords(body)) return objectsTable(body);
  if (isRecord(body)) {
    const lists = Object.values(body).filter(allRecords);
    if (lists.length === 1 && Object.keys(body).length === 1) return objectsTable(lists[0]!);
    const entries = Object.entries(body);
    return {
      columns: ["field", "value"],
      rows: entries.map(([k, v]) => [k, toCellValue(v)]),
      rowCount: entries.length,
    };
  }
  return { columns: ["response"], rows: [[toCellValue(body)]], rowCount: 1 };
}

/** A failed response's message: Typesense's own `message`, else the status. */
export function httpError(r: HttpConsoleResponse): string {
  const msg = isRecord(r.body) && typeof r.body.message === "string" ? r.body.message : null;
  return "HTTP " + r.status + (msg ? " — " + msg : "");
}
