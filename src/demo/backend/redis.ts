// In-memory fake of the Redis engine for the browser demo (`Cache` connection).
//
// State is a per-db Map of keys built from `fixtures/redis.json` (a JSON port of
// `test-fixtures/seed/seed-redis.sh`). TTLs are real: each key stores an
// absolute expiry, so they count down while the page is open and keys vanish
// when they lapse, exactly as the key viewer expects from a live server.
//
// Response shapes are typed against the renderer's own wire types in
// `features/browse/redis/api.ts`, so a renderer-side change fails `tsc` here.
// Error wording mirrors the Rust adapter (`engines/redis/error.rs`): command
// failures are `database` errors prefixed "The Redis command failed: ".

import type { OpenResult } from "../../features/connections/api";
import type {
  KeyEntry,
  KeyType,
  KeyView,
  KvClient,
  KvDbInfo,
  KvServerInfo,
  KvServerStats,
  KvValue,
  RespReply,
  ScanPage,
  ScanRequest,
} from "../../features/browse/redis/api";
import fixture from "../fixtures/redis.json";
import { HANDLE, desktopOnly, fail, type HandlerTable, type InvokeArgs } from "./types";

/** A stored key: its value (never `missing`) and absolute expiry in ms, or null. */
interface Entry {
  value: Exclude<KvValue, { type: "missing" }>;
  expireAt: number | null;
  lastAccess: number;
}

interface FixtureKey {
  name: string;
  ttl: number;
  value: Exclude<KvValue, { type: "missing" }>;
}

const SERVER_VERSION = "7.4.1";
const DEFAULT_SCAN_COUNT = 100;

let dbs = new Map<number, Map<string, Entry>>();
let startedAt = Date.now();
let hits = 0;
let misses = 0;
let expired = 0;

/** Reload every db from the fixture (TTLs restart from their seeded values). */
export function resetRedis(): void {
  const now = Date.now();
  dbs = new Map();
  const source = (fixture as { dbs: Record<string, FixtureKey[]> }).dbs;
  for (const [index, keys] of Object.entries(source)) {
    const db = new Map<string, Entry>();
    for (const key of keys) {
      db.set(key.name, {
        value: structuredClone(key.value),
        expireAt: key.ttl > 0 ? now + key.ttl * 1000 : null,
        lastAccess: now - 1000 * (30 + (key.name.length % 17) * 41),
      });
    }
    dbs.set(Number(index), db);
  }
  startedAt = now - 3 * 86_400_000;
  hits = 18_420;
  misses = 1_214;
  expired = 0;
}

resetRedis();

// ---------------------------------------------------------------------------
// Keyspace helpers
// ---------------------------------------------------------------------------

function dbOf(index: number): Map<string, Entry> {
  let db = dbs.get(index);
  if (!db) {
    db = new Map();
    dbs.set(index, db);
  }
  return db;
}

/** Drop a key whose TTL has lapsed. Returns the live entry or undefined. */
function live(db: Map<string, Entry>, key: string): Entry | undefined {
  const entry = db.get(key);
  if (!entry) return undefined;
  if (entry.expireAt !== null && entry.expireAt <= Date.now()) {
    db.delete(key);
    expired++;
    return undefined;
  }
  return entry;
}

function purge(db: Map<string, Entry>): void {
  for (const key of [...db.keys()]) live(db, key);
}

function ttlOf(entry: Entry | undefined): number {
  if (!entry) return -2;
  if (entry.expireAt === null) return -1;
  return Math.max(0, Math.ceil((entry.expireAt - Date.now()) / 1000));
}

function keyTypeOf(value: Entry["value"]): KeyType {
  return value.type === "str" ? "string" : value.type;
}

/** Redis glob (`*`, `?`, `[abc]`, `[^a]`, `[a-z]`, `\x`) → anchored RegExp. */
export function globToRegExp(pattern: string): RegExp {
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern.charAt(i);
    if (c === "*") out += ".*";
    else if (c === "?") out += ".";
    else if (c === "\\" && i + 1 < pattern.length) out += escapeRe(pattern.charAt(++i));
    else if (c === "[") {
      const end = pattern.indexOf("]", i + 1);
      if (end === -1) {
        out += "\\[";
        continue;
      }
      let body = pattern.slice(i + 1, end);
      const negate = body.startsWith("^");
      if (negate) body = body.slice(1);
      out += "[" + (negate ? "^" : "") + body.replace(/[\]\\]/g, "\\$&") + "]";
      i = end;
    } else out += escapeRe(c);
  }
  return new RegExp("^" + out + "$", "s");
}

function escapeRe(c: string): string {
  return c.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}

function commandFailed(detail: string): never {
  fail("database", `The Redis command failed: ${detail}`);
}

const WRONGTYPE = "WRONGTYPE Operation against a key holding the wrong kind of value";

/** The entry at `key` as the given value type, created empty when missing. */
function ensure<T extends Entry["value"]["type"]>(
  db: Map<string, Entry>,
  key: string,
  type: T,
): Extract<Entry["value"], { type: T }> {
  const existing = live(db, key);
  if (existing) {
    if (existing.value.type !== type) commandFailed(WRONGTYPE);
    existing.lastAccess = Date.now();
    return existing.value as Extract<Entry["value"], { type: T }>;
  }
  const empty = emptyValue(type);
  db.set(key, { value: empty, expireAt: null, lastAccess: Date.now() });
  return empty as Extract<Entry["value"], { type: T }>;
}

function emptyValue(type: Entry["value"]["type"]): Entry["value"] {
  switch (type) {
    case "str":
      return { type: "str", value: "" };
    case "list":
      return { type: "list", items: [] };
    case "set":
      return { type: "set", members: [] };
    case "hash":
      return { type: "hash", fields: [] };
    case "zset":
      return { type: "zset", entries: [] };
    case "stream":
      return { type: "stream", entries: [] };
  }
}

/** Redis deletes a collection key once its last element goes. */
function dropIfEmpty(db: Map<string, Entry>, key: string): void {
  const entry = db.get(key);
  if (!entry) return;
  const v = entry.value;
  const size =
    v.type === "str"
      ? 1
      : v.type === "list"
        ? v.items.length
        : v.type === "set"
          ? v.members.length
          : v.type === "hash"
            ? v.fields.length
            : v.entries.length;
  if (size === 0) db.delete(key);
}

function sortZset(value: Extract<Entry["value"], { type: "zset" }>): void {
  value.entries.sort((a, b) => a.score - b.score || a.member.localeCompare(b.member));
}

function encodingOf(value: Entry["value"]): string {
  switch (value.type) {
    case "str":
      return /^-?\d{1,19}$/.test(value.value) ? "int" : value.value.length <= 44 ? "embstr" : "raw";
    case "set":
      return value.members.every((m) => /^-?\d+$/.test(m)) ? "intset" : "listpack";
    case "stream":
      return "stream";
    default:
      return "listpack";
  }
}

function memoryOf(key: string, value: Entry["value"]): number {
  const text = JSON.stringify(value);
  return 56 + key.length + Math.round(text.length * 1.3);
}

function nextStreamId(value: Extract<Entry["value"], { type: "stream" }>): string {
  const last = value.entries[value.entries.length - 1]?.id ?? "0-0";
  const [ms, seq] = last.split("-").map(Number);
  const now = Date.now();
  return now > (ms ?? 0) ? `${now}-0` : `${ms}-${(seq ?? 0) + 1}`;
}

// ---------------------------------------------------------------------------
// Overview
// ---------------------------------------------------------------------------

function serverInfo(): KvServerInfo {
  return { serverVersion: SERVER_VERSION, mode: "standalone", role: "master", respVersion: 3 };
}

function keyspace(): KvDbInfo[] {
  const out: KvDbInfo[] = [];
  for (const [index, db] of [...dbs.entries()].sort((a, b) => a[0] - b[0])) {
    purge(db);
    if (db.size > 0) out.push({ index, keyCount: db.size });
  }
  return out;
}

function serverStats(): KvServerStats {
  let used = 1_048_576;
  for (const db of dbs.values()) for (const [k, e] of db) used += memoryOf(k, e.value);
  const wobble = Math.round(Math.sin(Date.now() / 7000) * 40);
  return {
    keyspaceHits: hits,
    keyspaceMisses: misses,
    instantaneousOpsPerSec: 180 + wobble,
    connectedClients: 7,
    usedMemory: used,
    maxmemory: 268_435_456,
    uptimeInDays: Math.floor((Date.now() - startedAt) / 86_400_000),
    expiredKeys: 312 + expired,
    evictedKeys: 0,
  };
}

/** What `connection_open` returns for the demo `Cache` connection. */
export function redisOpenResult(readOnly: boolean): OpenResult {
  return {
    handleId: HANDLE.redis,
    engineInfo: { engine: "redis", serverVersion: `Redis ${SERVER_VERSION}` },
    kind: "kv",
    schemas: [],
    keyspace: { serverInfo: serverInfo(), databases: keyspace() },
    readOnly,
  };
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

function scan(dbIndex: number, req: ScanRequest | undefined): ScanPage {
  const db = dbOf(dbIndex);
  purge(db);
  const pattern = globToRegExp(req?.pattern || "*");
  const count = req?.count && req.count > 0 ? req.count : DEFAULT_SCAN_COUNT;
  const offset = Number.parseInt(req?.cursor ?? "0", 10) || 0;
  const names = [...db.keys()].sort();
  const window = names.slice(offset, offset + count);
  const next = offset + count >= names.length ? "0" : String(offset + count);
  const keys: KeyEntry[] = [];
  for (const name of window) {
    if (!pattern.test(name)) continue;
    const entry = db.get(name);
    if (!entry) continue;
    const keyType = keyTypeOf(entry.value);
    if (req?.typeFilter && req.typeFilter !== keyType) continue;
    keys.push({ name, keyType, ttl: ttlOf(entry) });
  }
  return { cursor: next, keys };
}

function getKey(dbIndex: number, key: string): KeyView {
  const db = dbOf(dbIndex);
  const entry = live(db, key);
  if (!entry) {
    misses++;
    return {
      keyType: "string",
      ttl: -2,
      encoding: null,
      memory: null,
      idle: null,
      value: { type: "missing" },
    };
  }
  hits++;
  const idle = Math.floor((Date.now() - entry.lastAccess) / 1000);
  entry.lastAccess = Date.now();
  return {
    keyType: keyTypeOf(entry.value),
    ttl: ttlOf(entry),
    encoding: encodingOf(entry.value),
    memory: memoryOf(key, entry.value),
    idle,
    value: structuredClone(entry.value),
  };
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

function setString(db: Map<string, Entry>, key: string, value: string): void {
  // SET replaces any type and clears the TTL.
  db.set(key, { value: { type: "str", value }, expireAt: null, lastAccess: Date.now() });
}

function hashSet(db: Map<string, Entry>, key: string, field: string, value: string): boolean {
  const hash = ensure(db, key, "hash");
  const existing = hash.fields.find((f) => f.field === field);
  if (existing) existing.value = value;
  else hash.fields.push({ field, value });
  return !existing;
}

function hashDel(db: Map<string, Entry>, key: string, field: string): boolean {
  const entry = live(db, key);
  if (!entry) return false;
  if (entry.value.type !== "hash") commandFailed(WRONGTYPE);
  const before = entry.value.fields.length;
  entry.value.fields = entry.value.fields.filter((f) => f.field !== field);
  const removed = entry.value.fields.length < before;
  dropIfEmpty(db, key);
  return removed;
}

function listSet(db: Map<string, Entry>, key: string, index: number, value: string): void {
  const entry = live(db, key);
  if (!entry) commandFailed("ERR no such key");
  if (entry.value.type !== "list") commandFailed(WRONGTYPE);
  const items = entry.value.items;
  const i = index < 0 ? items.length + index : index;
  if (i < 0 || i >= items.length) commandFailed("ERR index out of range");
  items[i] = value;
}

function setAdd(db: Map<string, Entry>, key: string, member: string): boolean {
  const set = ensure(db, key, "set");
  if (set.members.includes(member)) return false;
  set.members.push(member);
  return true;
}

function setRemove(db: Map<string, Entry>, key: string, member: string): boolean {
  const entry = live(db, key);
  if (!entry) return false;
  if (entry.value.type !== "set") commandFailed(WRONGTYPE);
  const before = entry.value.members.length;
  entry.value.members = entry.value.members.filter((m) => m !== member);
  const removed = entry.value.members.length < before;
  dropIfEmpty(db, key);
  return removed;
}

function zsetAdd(db: Map<string, Entry>, key: string, member: string, score: number): void {
  if (!Number.isFinite(score)) commandFailed("ERR value is not a valid float");
  const zset = ensure(db, key, "zset");
  const existing = zset.entries.find((e) => e.member === member);
  if (existing) existing.score = score;
  else zset.entries.push({ member, score });
  sortZset(zset);
}

function zsetRemove(db: Map<string, Entry>, key: string, member: string): boolean {
  const entry = live(db, key);
  if (!entry) return false;
  if (entry.value.type !== "zset") commandFailed(WRONGTYPE);
  const before = entry.value.entries.length;
  entry.value.entries = entry.value.entries.filter((e) => e.member !== member);
  const removed = entry.value.entries.length < before;
  dropIfEmpty(db, key);
  return removed;
}

function deleteKey(db: Map<string, Entry>, key: string): boolean {
  const existed = live(db, key) !== undefined;
  db.delete(key);
  return existed;
}

function renameKey(db: Map<string, Entry>, key: string, newKey: string): void {
  const entry = live(db, key);
  if (!entry) fail("notFound", `Redis key '${key}' does not exist.`);
  db.delete(key);
  // RENAME keeps the TTL and overwrites any existing destination.
  db.set(newKey, entry);
}

function expire(db: Map<string, Entry>, key: string, seconds: number): boolean {
  const entry = live(db, key);
  if (!entry) return false;
  if (seconds <= 0) db.delete(key);
  else entry.expireAt = Date.now() + seconds * 1000;
  return true;
}

function persist(db: Map<string, Entry>, key: string): boolean {
  const entry = live(db, key);
  if (!entry || entry.expireAt === null) return false;
  entry.expireAt = null;
  return true;
}

/** Mirrors `writer.rs::create_key`: the type's create command with one seed element. */
function createKey(
  db: Map<string, Entry>,
  key: string,
  keyType: KeyType,
  initial: string | undefined,
): void {
  const seed = initial ?? "";
  switch (keyType) {
    case "string":
      setString(db, key, seed);
      return;
    case "list":
      ensure(db, key, "list").items.push(seed);
      return;
    case "set":
      setAdd(db, key, seed);
      return;
    case "hash":
      hashSet(db, key, "field", seed);
      return;
    case "zset":
      zsetAdd(db, key, seed, 0);
      return;
    case "stream": {
      const stream = ensure(db, key, "stream");
      stream.entries.push({ id: nextStreamId(stream), fields: [{ field: "field", value: seed }] });
      return;
    }
  }
}

// ---------------------------------------------------------------------------
// CLI console (`kv_command`)
// ---------------------------------------------------------------------------

const ALLOWED = [
  "GET",
  "SET",
  "DEL",
  "KEYS",
  "TYPE",
  "TTL",
  "HGETALL",
  "LRANGE",
  "SMEMBERS",
  "ZRANGE",
  "PING",
] as const;

const bulk = (value: string | null): RespReply => ({ kind: "bulk", value });
const err = (value: string): RespReply => ({ kind: "error", value });
const arr = (values: string[]): RespReply => ({ kind: "array", items: values.map(bulk) });
const wrongArgs = (cmd: string): RespReply =>
  err(`ERR wrong number of arguments for '${cmd.toLowerCase()}' command`);

/** Inclusive Redis range with negative indexes → slice bounds. */
function range(len: number, startRaw: string, stopRaw: string): [number, number] | null {
  let start = Number.parseInt(startRaw, 10);
  let stop = Number.parseInt(stopRaw, 10);
  if (Number.isNaN(start) || Number.isNaN(stop)) return null;
  if (start < 0) start = Math.max(0, len + start);
  if (stop < 0) stop = len + stop;
  stop = Math.min(stop, len - 1);
  return [start, stop + 1];
}

function command(dbIndex: number, args: string[]): RespReply {
  const db = dbOf(dbIndex);
  const [nameRaw, ...rest] = args;
  if (!nameRaw) return err("ERR empty command");
  const name = nameRaw.toUpperCase();
  if (!(ALLOWED as readonly string[]).includes(name)) {
    return err(
      `ERR '${nameRaw}' is not available in the browser demo. ` +
        `Try ${ALLOWED.join(" ")}, or download ByteTable to run it against a real server.`,
    );
  }
  const typed = <T extends Entry["value"]["type"]>(key: string, type: T) => {
    const entry = live(db, key);
    if (!entry) return null;
    if (entry.value.type !== type) return undefined;
    return entry.value as Extract<Entry["value"], { type: T }>;
  };
  switch (name) {
    case "PING":
      if (rest.length > 1) return wrongArgs(name);
      return rest[0] !== undefined ? bulk(rest[0]) : { kind: "status", value: "PONG" };
    case "GET": {
      if (rest.length !== 1) return wrongArgs(name);
      const v = typed(rest[0]!, "str");
      if (v === undefined) return err(WRONGTYPE);
      return bulk(v?.value ?? null);
    }
    case "SET": {
      const [key, value, opt, n] = rest;
      if (key === undefined || value === undefined) return wrongArgs(name);
      if (opt === undefined) {
        setString(db, key, value);
        return { kind: "status", value: "OK" };
      }
      const seconds = Number.parseInt(n ?? "", 10);
      const unit = opt.toUpperCase();
      if ((unit !== "EX" && unit !== "PX") || rest.length !== 4 || !(seconds > 0)) {
        return err("ERR syntax error");
      }
      setString(db, key, value);
      db.get(key)!.expireAt = Date.now() + (unit === "EX" ? seconds * 1000 : seconds);
      return { kind: "status", value: "OK" };
    }
    case "DEL": {
      if (rest.length === 0) return wrongArgs(name);
      return { kind: "int", value: rest.filter((k) => deleteKey(db, k)).length };
    }
    case "KEYS": {
      if (rest.length !== 1) return wrongArgs(name);
      purge(db);
      const re = globToRegExp(rest[0]!);
      return arr([...db.keys()].filter((k) => re.test(k)).sort());
    }
    case "TYPE": {
      if (rest.length !== 1) return wrongArgs(name);
      const entry = live(db, rest[0]!);
      return { kind: "status", value: entry ? keyTypeOf(entry.value) : "none" };
    }
    case "TTL": {
      if (rest.length !== 1) return wrongArgs(name);
      return { kind: "int", value: ttlOf(live(db, rest[0]!)) };
    }
    case "HGETALL": {
      if (rest.length !== 1) return wrongArgs(name);
      const v = typed(rest[0]!, "hash");
      if (v === undefined) return err(WRONGTYPE);
      return arr((v?.fields ?? []).flatMap((f) => [f.field, f.value]));
    }
    case "SMEMBERS": {
      if (rest.length !== 1) return wrongArgs(name);
      const v = typed(rest[0]!, "set");
      if (v === undefined) return err(WRONGTYPE);
      return arr(v?.members ?? []);
    }
    case "LRANGE": {
      if (rest.length !== 3) return wrongArgs(name);
      const v = typed(rest[0]!, "list");
      if (v === undefined) return err(WRONGTYPE);
      const items = v?.items ?? [];
      const r = range(items.length, rest[1]!, rest[2]!);
      if (!r) return err("ERR value is not an integer or out of range");
      return arr(items.slice(r[0], r[1]));
    }
    case "ZRANGE": {
      if (rest.length !== 3 && rest.length !== 4) return wrongArgs(name);
      const withScores = rest[3]?.toUpperCase() === "WITHSCORES";
      if (rest.length === 4 && !withScores) return err("ERR syntax error");
      const v = typed(rest[0]!, "zset");
      if (v === undefined) return err(WRONGTYPE);
      const entries = v?.entries ?? [];
      const r = range(entries.length, rest[1]!, rest[2]!);
      if (!r) return err("ERR value is not an integer or out of range");
      const slice = entries.slice(r[0], r[1]);
      return arr(
        withScores ? slice.flatMap((e) => [e.member, String(e.score)]) : slice.map((e) => e.member),
      );
    }
  }
  return err(`ERR unknown command '${nameRaw}'`);
}

// ---------------------------------------------------------------------------
// Handler table
// ---------------------------------------------------------------------------

const db = (a: InvokeArgs) => dbOf(Number(a.db ?? 0));

/** A canned `CLIENT LIST`: the inspector is read-only in the demo. */
function demoClients(): KvClient[] {
  const rows: [number, string, string, number, number, string, string, string][] = [
    // id, addr, name, age, idle, cmd, user, clientType
    [3, "10.0.4.12:51230", "byteshop-api-1", 259_200, 0, "get", "api", "normal"],
    [4, "10.0.4.13:49822", "byteshop-api-2", 259_180, 1, "hgetall", "api", "normal"],
    [7, "10.0.5.40:40112", "orders-worker", 86_400, 3, "xread", "worker", "normal"],
    [9, "10.0.5.41:40590", "cache-warmer", 3_600, 42, "scan", "worker", "normal"],
    [11, "10.0.6.8:38214", "events-sub", 172_800, 7, "subscribe", "default", "pubsub"],
    [12, "10.0.2.2:6380", "", 259_200, 0, "replconf", "default", "replica"],
    [21, "192.168.1.20:61002", "bytetable", 12, 0, "client|list", "default", "normal"],
  ];
  return rows.map(([id, addr, name, age, idle, cmd, user, clientType]) => {
    const flags = clientType === "replica" ? "S" : clientType === "pubsub" ? "P" : "N";
    const sub = clientType === "pubsub" ? 2 : 0;
    const fields: [string, string][] = [
      ["id", String(id)],
      ["addr", addr],
      ["laddr", "10.0.1.5:6379"],
      ["name", name],
      ["age", String(age)],
      ["idle", String(idle)],
      ["flags", flags],
      ["db", "0"],
      ["sub", String(sub)],
      ["cmd", cmd],
      ["user", user],
    ];
    return {
      id,
      addr,
      laddr: "10.0.1.5:6379",
      name,
      age,
      idle,
      flags,
      db: 0,
      sub,
      psub: 0,
      multi: -1,
      watch: 0,
      qbuf: 0,
      oll: 0,
      omem: 0,
      totMem: 22_272 + id * 512,
      cmd,
      user,
      clientType,
      isSelf: name === "bytetable",
      fields: fields.map(([field, value]) => ({ field, value })),
      raw: fields.map(([k, v]) => `${k}=${v}`).join(" "),
    };
  });
}

export const redisHandlers: HandlerTable = {
  kv_server_info: () => serverInfo(),
  kv_server_stats: () => serverStats(),
  kv_keyspace: () => keyspace(),
  kv_scan: (a) => scan(Number(a.db ?? 0), a.request as ScanRequest | undefined),
  kv_get_key: (a) => getKey(Number(a.db ?? 0), String(a.key)),
  kv_set_string: (a) => setString(db(a), String(a.key), String(a.value)),
  kv_hash_set: (a) => {
    hashSet(db(a), String(a.key), String(a.field), String(a.value));
  },
  kv_hash_del: (a) => hashDel(db(a), String(a.key), String(a.field)),
  kv_list_set: (a) => listSet(db(a), String(a.key), Number(a.index), String(a.value)),
  kv_set_add: (a) => setAdd(db(a), String(a.key), String(a.member)),
  kv_set_remove: (a) => setRemove(db(a), String(a.key), String(a.member)),
  kv_zset_add: (a) => zsetAdd(db(a), String(a.key), String(a.member), Number(a.score)),
  kv_zset_remove: (a) => zsetRemove(db(a), String(a.key), String(a.member)),
  kv_delete_key: (a) => deleteKey(db(a), String(a.key)),
  kv_rename_key: (a) => renameKey(db(a), String(a.key), String(a.newKey)),
  kv_expire: (a) => expire(db(a), String(a.key), Number(a.seconds)),
  kv_persist: (a) => persist(db(a), String(a.key)),
  kv_create_key: (a) =>
    createKey(db(a), String(a.key), a.keyType as KeyType, a.initial as string | undefined),
  kv_command: (a) => command(Number(a.db ?? 0), (a.args as string[]) ?? []),
  kv_cluster_topology: () => null,
  kv_client_list: () => demoClients(),
  kv_client_kill: () => desktopOnly("Killing clients"),
  kv_client_kill_ids: () => desktopOnly("Killing clients"),
  kv_client_no_evict: () => desktopOnly("CLIENT NO-EVICT"),
  kv_client_unpause: () => desktopOnly("CLIENT UNPAUSE"),
};
