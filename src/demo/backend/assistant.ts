// The AI assistant's backend for the demo: the same commands, gates and prompt
// contract as `src-tauri/src/features/assistant`, with a SIMULATED model.
//
// Ported faithfully: where prompts go and whether a workspace may use the
// assistant (`domain/dest.rs`), the prompt builder (`domain/prompt.rs`), and
// the flow every message takes (`application.rs`): prepare builds and parks
// the exact text, send re-checks every gate against the settings of the
// moment, logs that same text and streams the reply. Off unless switched on
// per connection, production locked until allowed by name, rows only with the
// per-message switch and never from production.
//
// Simulated: the model. The default local runtime (Ollama on
// localhost:11434) answers with a few models; any other local endpoint is
// "not running". A reply is written here from the prompt's own inputs — the
// request, the draft, the failed statement, the real schema of the demo
// databases — with simple keyword matching, so the SQL it writes runs on the
// demo data. It streams token by token like a real one.

import type {
  AiState,
  Described,
  Dest,
  HostOf,
  KeyInfo,
  LogEntry,
  ModelInfo,
  ModelsReport,
  PromptPart,
  StreamEvent,
  TestReport,
} from "../../features/assistant/api";
import type { AiKind } from "../../features/assistant/logic";
import type { KeyEntry, ScanPage } from "../../features/browse/redis/api";
import type { SchemaField } from "../../features/browse/mongo/api";
import type { Settings } from "../../features/settings/api";
import type { QueryResult, TableInfo, TableMeta } from "../../shared/api/engine";
import { DEMO_CONNECTIONS } from "./connections";
import { mongoHandlers } from "./mongo";
import { MYSQL_VERSION } from "./mysql";
import { redisHandlers } from "./redis";
import type { Bucket } from "../../features/browse/minio/api";
import { consulHandlers } from "./consul";
import type { FieldInfo, Overview } from "../../features/browse/elasticsearch/api";
import { elasticHandlers } from "./elasticsearch";
import { minioObjects, minioHandlers } from "./minio";
import { sqliteHandlers, sqliteVersion } from "./sqlite";
import { CONN_ID, fail, HANDLE, type HandlerTable, type InvokeArgs } from "./types";

type Ai = Pick<
  Settings,
  | "aiEnabledFor"
  | "aiProvider"
  | "aiRuntime"
  | "aiOllamaUrl"
  | "aiLmUrl"
  | "aiLmModel"
  | "aiCustomUrl"
  | "aiCustomModel"
  | "aiCustomKey"
  | "aiLocalModel"
  | "aiVendor"
  | "aiKeyModel"
  | "aiKeyUrl"
  | "aiComments"
  | "aiSample"
  | "aiLog"
  | "aiAllowed"
>;

// ---------------------------------------------------------------------------
// Where prompts go (dest.rs)
// ---------------------------------------------------------------------------

const ANTHROPIC_HOST = "api.anthropic.com";
const ANTHROPIC_DEFAULT_MODEL = "claude-sonnet-5-5";
const OPENAI_DEFAULT_MODEL = "gpt-4.1-mini";
/** What `keychain_name()` says on macOS. */
const KEYCHAIN = "macOS Keychain";
const KEY_ACCOUNTS = ["anthropic", "openai", "custom"] as const;

type Kind = "ollama" | "openAi" | "anthropic";

/** `Dest` plus the fields Rust keeps off the wire. */
interface FullDest extends Dest {
  kind: Kind;
  keyAccount: string | null;
}

function isScheme(s: string): boolean {
  return /^[a-z][a-z0-9+.-]*$/i.test(s);
}

/** Parse a URL just far enough to name its host (`host_of`). */
export function hostOf(url: string): HostOf {
  const trimmed = url.trim();
  const lower = trimmed.toLowerCase();
  let hasHttp = false;
  let rest = trimmed;
  const at = lower.indexOf("://");
  if (at >= 0 && isScheme(lower.slice(0, at))) {
    const scheme = lower.slice(0, at);
    hasHttp = scheme === "http" || scheme === "https";
    rest = trimmed.slice(at + 3);
  }
  let name: string;
  if (rest.startsWith("[")) {
    const end = rest.indexOf("]");
    name = end >= 0 ? rest.slice(0, end + 1) : "";
  } else {
    name = /^[^/:?#\s]*/.exec(rest)?.[0] ?? "";
  }
  if (!name) return { host: "", name: "", loopback: false, ok: false };
  const after = rest.slice(name.length);
  name = name.toLowerCase();
  const port = after.startsWith(":") ? (/^\d*/.exec(after.slice(1))?.[0] ?? "") : "";
  const host = port ? `${name}:${port}` : name;
  // `127.x` only as an IPv4 literal: `127.example.com` is a DNS name.
  const loopback =
    name === "localhost" || name === "[::1]" || (name.startsWith("127.") && /^[\d.]+$/.test(name));
  return { host, name, loopback, ok: hasHttp };
}

export function dest(s: Ai): FullDest {
  if (s.aiProvider !== "key" && s.aiRuntime === "custom") {
    const h = hostOf(s.aiCustomUrl);
    const model = s.aiCustomModel.trim();
    return {
      local: h.loopback,
      host: h.host || "no URL set",
      via: "your endpoint",
      model: model || "model not set",
      custom: true,
      ready: h.ok && model !== "",
      kind: "openAi",
      keyAccount: s.aiCustomKey ? "custom" : null,
    };
  }
  if (s.aiProvider !== "key") {
    const ollama = s.aiRuntime !== "lmstudio";
    const h = hostOf(ollama ? s.aiOllamaUrl : s.aiLmUrl);
    const model = (ollama ? s.aiLocalModel : s.aiLmModel).trim();
    return {
      local: h.loopback,
      host: h.host || "no URL set",
      via: ollama ? "Ollama" : "LM Studio",
      // LM Studio may leave the model empty: the first loaded one is used.
      model: !model && !ollama ? "loaded model" : model,
      custom: false,
      ready: h.ok && (!ollama || model !== ""),
      kind: ollama ? "ollama" : "openAi",
      keyAccount: null,
    };
  }
  const model = s.aiKeyModel.trim();
  if (s.aiVendor === "openai") {
    const h = hostOf(s.aiKeyUrl);
    return {
      local: h.loopback,
      host: h.host || "no URL set",
      via: "OpenAI-compatible",
      model: model || OPENAI_DEFAULT_MODEL,
      custom: false,
      ready: h.ok,
      kind: "openAi",
      keyAccount: "openai",
    };
  }
  return {
    local: false,
    host: ANTHROPIC_HOST,
    via: "Anthropic",
    model: model || ANTHROPIC_DEFAULT_MODEL,
    custom: false,
    ready: true,
    kind: "anthropic",
    keyAccount: "anthropic",
  };
}

/** Whether the user turned the assistant on for this connection. */
export function enabledFor(s: Ai, connectionId: string | null | undefined): boolean {
  return !!connectionId && s.aiEnabledFor?.[connectionId] === true;
}

/** The production lock: locked until the user allows it by name. */
export function stateFor(
  s: Ai,
  production: boolean,
  connectionId: string | null | undefined,
): AiState {
  if (!enabledFor(s, connectionId)) return "off";
  const allowed = !!connectionId && s.aiAllowed?.[connectionId] === true;
  return production && !allowed ? "locked" : "on";
}

export function describeAi(
  s: Ai,
  production: boolean,
  connectionId: string | null | undefined,
): Described {
  const d = dest(s);
  return {
    dest: {
      local: d.local,
      host: d.host,
      via: d.via,
      model: d.model,
      custom: d.custom,
      ready: d.ready,
    },
    state: stateFor(s, production, connectionId),
    rowsAllowed: !production,
    runtime: hostOf(s.aiRuntime === "lmstudio" ? s.aiLmUrl : s.aiOllamaUrl),
    custom: hostOf(s.aiCustomUrl),
  };
}

// Refusals use `invalid`, not the Rust core's `unsupported`: in the demo,
// `unsupported` means "needs the desktop app" and raises the download notice.
const OFF_MSG = "The assistant is off for this workspace. Turn it on in Settings → AI assistant.";

function gate(s: Ai, production: boolean, connectionId: string | null | undefined): void {
  const st = stateFor(s, production, connectionId);
  if (st === "off") fail("invalid", OFF_MSG);
  if (st === "locked") fail("invalid", "The assistant is off for this production workspace.");
}

function offGate(s: Ai, connectionId: string | null | undefined): void {
  if (!enabledFor(s, connectionId)) fail("invalid", OFF_MSG);
}

// ---------------------------------------------------------------------------
// The simulated endpoints
// ---------------------------------------------------------------------------

const OLLAMA_MODELS: ModelInfo[] = [
  { name: "qwen2.5-coder:7b", size: 4_683_087_332, tag: "7.6B" },
  { name: "llama3.1:8b", size: 4_920_753_328, tag: "8.0B" },
  { name: "sqlcoder:7b", size: 4_108_928_574, tag: "7B" },
];

/** Only the default Ollama port answers; anything else local "isn't running". */
function reachable(d: FullDest): boolean {
  if (d.kind === "ollama") return /^(localhost|127\.0\.0\.1|\[::1\]):11434$/.test(d.host);
  // A hosted provider with a key saved answers (the demo never calls out).
  return !d.local && !d.custom && d.keyAccount !== null;
}

function modelsOf(d: FullDest): ModelInfo[] {
  if (d.kind === "ollama") return OLLAMA_MODELS;
  if (d.kind === "anthropic") return [{ name: ANTHROPIC_DEFAULT_MODEL, size: null, tag: null }];
  return [
    { name: OPENAI_DEFAULT_MODEL, size: null, tag: null },
    { name: "gpt-4.1", size: null, tag: null },
  ];
}

const unreachableMsg = (d: FullDest) => `Couldn't connect to ${d.host}.`;

// ---------------------------------------------------------------------------
// Keys (in memory, masked) and the prompt log
// ---------------------------------------------------------------------------

const keys = new Map<string, string>();
let log: LogEntry[] = [];

/** `sk-ant-••••3f9a`: the vendor prefix and the last four characters. */
export function maskKey(raw: string): string {
  const key = raw.trim();
  let prefixEnd = 0;
  const segs = key.match(/[^-]*-?/g) ?? [];
  for (let i = 0; i < segs.length && i < 2; i++) {
    const seg = segs[i]!;
    const body = seg.replace(/-+$/, "");
    if (seg.endsWith("-") && body.length <= 4 && /^[a-z]*$/.test(body)) prefixEnd += seg.length;
    else break;
  }
  const tail = key.length > prefixEnd + 4 ? key.slice(-4) : "";
  return `${key.slice(0, prefixEnd)}••••${tail}`;
}

function checkAccount(account: unknown): string {
  if (typeof account === "string" && (KEY_ACCOUNTS as readonly string[]).includes(account)) {
    return account;
  }
  return fail("invalid", `Unknown key '${String(account)}'.`);
}

function keyInfo(account: string): KeyInfo {
  const k = keys.get(account);
  return {
    account: account as KeyInfo["account"],
    masked: k ? maskKey(k) : null,
    keychain: KEYCHAIN,
  };
}

function appendLog(s: Ai, entry: Omit<LogEntry, "time">): void {
  if (!s.aiLog) return;
  log.push({ time: new Date().toISOString(), ...entry });
  if (log.length > 500) log = log.slice(-500);
}

// ---------------------------------------------------------------------------
// Schema snapshots (engines.rs): structure only, never values
// ---------------------------------------------------------------------------

type Lang = "sql" | "redis" | "mongo" | "consul" | "minio" | "elasticsearch";

interface ColumnSnap {
  name: string;
  type: string;
  pk: boolean;
  unique: boolean;
  fk: string | null;
  comment: string | null;
}

interface TableSnap {
  name: string;
  comment: string | null;
  columns: ColumnSnap[];
  /** Index names, plus their columns (the demo's index advice reads them). */
  indexes: { name: string; primary: boolean; columns: string[] }[];
  note: string | null;
}

export interface SchemaSnapshot {
  name: string;
  tables: TableSnap[];
}

interface Workspace {
  production: boolean;
  connectionId: string | null;
}

const CONN_OF: Record<string, string> = {
  [HANDLE.sqlite]: CONN_ID.sqlite,
  [HANDLE.mysql]: CONN_ID.mysql,
  [HANDLE.redis]: CONN_ID.redis,
  [HANDLE.mongo]: CONN_ID.mongo,
  [HANDLE.consul]: CONN_ID.consul,
  [HANDLE.minio]: CONN_ID.minio,
  [HANDLE.s3]: CONN_ID.s3,
  [HANDLE.r2]: CONN_ID.r2,
  [HANDLE.elasticsearch]: CONN_ID.elasticsearch,
};

/** The object stores, by the name the assistant is told. */
const OBJECT_STORE: Record<string, string> = {
  [HANDLE.minio]: "MinIO",
  [HANDLE.s3]: "Amazon S3",
  [HANDLE.r2]: "Cloudflare R2",
};

/** The saved connection behind a handle, and whether it is production —
 *  resolved here, never taken from the renderer (`workspace_of`). */
function workspaceOf(handleId: unknown, fallback: unknown): Workspace {
  const id = typeof handleId === "string" ? CONN_OF[handleId] : undefined;
  if (!id) {
    return { production: false, connectionId: typeof fallback === "string" ? fallback : null };
  }
  const saved = DEMO_CONNECTIONS.find((c) => c.id === id);
  return { production: saved?.env === "production", connectionId: id };
}

function languageOf(handleId: string): Lang {
  if (handleId === HANDLE.redis) return "redis";
  if (handleId === HANDLE.mongo) return "mongo";
  if (handleId === HANDLE.consul) return "consul";
  if (handleId === HANDLE.elasticsearch) return "elasticsearch";
  if (handleId in OBJECT_STORE) return "minio";
  return "sql";
}

/** The engine and version named in `[system]` (`engines::dialect`). */
function dialectOf(handleId: string): string {
  const first = (v: string) =>
    v
      .split(/\s+/)
      .find((w) => /^\d/.test(w))
      ?.replace(/[,;)]+$/, "");
  const named = (name: string, version: string) => {
    const v = first(version);
    return v ? `${name} ${v}` : name;
  };
  if (handleId === HANDLE.sqlite) return named("SQLite", sqliteVersion());
  if (handleId === HANDLE.mysql) return named("MySQL", MYSQL_VERSION);
  if (handleId === HANDLE.redis) return "Redis 7.4.1";
  if (handleId === HANDLE.mongo) return "MongoDB 7.0.14";
  if (handleId === HANDLE.consul) return "Consul 1.20.6";
  if (handleId === HANDLE.elasticsearch) return "Elasticsearch 8.15.1";
  if (handleId === HANDLE.minio) return "MinIO 2026-08-04";
  if (handleId in OBJECT_STORE) return OBJECT_STORE[handleId]!;
  return "SQL";
}

function sqlSnapshot(handleId: string, schema: string): SchemaSnapshot {
  const list = sqliteHandlers.connection_tables!({ handleId, schema }) as TableInfo[];
  const tables = list.map((t): TableSnap => {
    const meta = sqliteHandlers.table_meta!({ handleId, schema, table: t.name }) as TableMeta;
    const uniqueSingle = (col: string) =>
      meta.indexes.some(
        (i) => i.unique && !i.primary && i.columns.length === 1 && i.columns[0] === col,
      );
    return {
      name: t.name,
      comment: meta.comment ?? null,
      columns: meta.columns.map((c) => ({
        name: c.name,
        type: c.dataType,
        pk: c.pk,
        unique: !c.pk && uniqueSingle(c.name),
        fk: c.fk ? `${c.fk.table}.${c.fk.column}` : null,
        comment: c.comment ?? null,
      })),
      indexes: meta.indexes.map((i) => ({ name: i.name, primary: i.primary, columns: i.columns })),
      note: null,
    };
  });
  return { name: schema, tables };
}

/** A Redis key name reduced to its shape (`key_pattern`): ids and values become `*`. */
export function keyPattern(key: string): string {
  let out = "";
  let seg = "";
  const flush = () => {
    const idish =
      /[\d@]/.test(seg) || seg.length > 24 || (seg.length >= 12 && /^[0-9a-f-]+$/i.test(seg));
    out += idish && seg ? "*" : seg;
    seg = "";
  };
  for (const c of key) {
    if (c === ":" || c === "/" || c === "." || c === "|") {
      flush();
      out += c;
    } else seg += c;
  }
  flush();
  return out;
}

/** Buckets with their settings, and folders by file type (`object_tables`). A
 *  file's own name is never in it. */
function minioSnapshot(handleId: string): SchemaSnapshot {
  const snap = (name: string, note: string): TableSnap => ({
    name,
    comment: null,
    columns: [],
    indexes: [],
    note,
  });
  const buckets = minioHandlers.minio_list_buckets!({ handleId }) as Bucket[];
  const seen = new Map<string, { n: number; size: number }>();
  const tables = buckets.map((b) => {
    const objects = minioObjects(b.name);
    for (const o of objects) {
      const at = o.key.lastIndexOf("/") + 1;
      const ext = /\.[a-z0-9]{1,8}$/i.exec(o.key.slice(at))?.[0].toLowerCase() ?? "";
      const name = b.name + "/" + keyPattern(o.key.slice(0, at)) + "*" + ext;
      const cur = seen.get(name) ?? { n: 0, size: 0 };
      seen.set(name, { n: cur.n + 1, size: cur.size + o.size });
    }
    const facts = [
      b.access === "public-read" ? "public" : "private",
      ...(b.versioning === "on" ? ["versioned"] : []),
      ...(b.lock ? ["object lock"] : []),
      ...(objects.length ? [] : ["empty"]),
    ];
    return snap("bucket " + b.name, facts.join(", "));
  });
  for (const [name, { n, size }] of [...seen].sort((a, b) => b[1].n - a[1].n).slice(0, 60)) {
    const mb = (size / 1_048_576).toFixed(1);
    tables.push(snap(name, `${n} file${n === 1 ? "" : "s"}, ${mb} MB in the sample`));
  }
  return { name: OBJECT_STORE[handleId] ?? "MinIO", tables };
}

/** Data streams and indices with their fields (`index_tables`), never a value. */
function elasticSnapshot(handleId: string): SchemaSnapshot {
  const all = elasticHandlers.es_overview!({ handleId }) as Overview;
  const names = [
    ...all.streams.map((s) => [s.name, "data stream"] as const),
    ...all.indices.filter((i) => i.open && !i.hidden).map((i) => [i.name, "index"] as const),
  ];
  const tables = names.map(([name, note]): TableSnap => {
    const fields = elasticHandlers.es_mapping!({ handleId, name }) as FieldInfo[];
    return {
      name,
      comment: null,
      columns: fields.map((f) => ({
        name: f.path,
        type: f.type,
        pk: false,
        unique: false,
        fk: null,
        comment: null,
      })),
      indexes: [],
      note,
    };
  });
  return { name: "Elasticsearch", tables };
}

/** Consul's structure (`consul_tables`): key paths as patterns, services by name. */
function consulSnapshot(scope: string): SchemaSnapshot {
  const dc = scope.trim() || undefined;
  const keys = consulHandlers.consul_kv_keys!({ dc, prefix: "" }) as string[];
  const seen = new Map<string, number>();
  for (const k of keys.slice(0, 2000)) {
    const p = keyPattern(k);
    seen.set(p, (seen.get(p) ?? 0) + 1);
  }
  const snap = (name: string, note: string | null): TableSnap => ({
    name,
    comment: null,
    columns: [],
    indexes: [],
    note,
  });
  const tables = [...seen.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 60)
    .map(([p, n]) => {
      const what = p.endsWith("/") ? "folder" : "key";
      return snap(`kv ${p}`, `${n} ${what}${n === 1 ? "" : "s"} in the sample`);
    });
  const services = consulHandlers.consul_services!({ dc }) as { name: string; tags: string[] }[];
  for (const s of services.slice(0, 60))
    tables.push(snap(`service ${s.name}`, s.tags.length ? `tags: ${s.tags.join(", ")}` : null));
  return { name: dc ?? "Consul", tables };
}

function redisSnapshot(scope: string): SchemaSnapshot {
  const db = Number.parseInt(scope.replace(/^db/, ""), 10) || 0;
  const page = redisHandlers.kv_scan!({ db, request: { count: 1000 } }) as ScanPage;
  const seen = new Map<string, { name: string; type: string; n: number }>();
  for (const k of page.keys as KeyEntry[]) {
    const name = keyPattern(k.name);
    const id = `${name}\u0000${k.keyType}`;
    const hit = seen.get(id) ?? { name, type: String(k.keyType), n: 0 };
    hit.n++;
    seen.set(id, hit);
  }
  const tables = [...seen.values()]
    .sort((a, b) => b.n - a.n || a.name.localeCompare(b.name))
    .slice(0, 50)
    .map(
      (p): TableSnap => ({
        name: p.name,
        comment: null,
        columns: [],
        indexes: [],
        note: `${p.type} · ${p.n} ${p.n === 1 ? "key" : "keys"} in the sample`,
      }),
    );
  return { name: `db${db}`, tables };
}

function mongoSnapshot(handleId: string, db: string): SchemaSnapshot {
  const colls = mongoHandlers.mongo_list_collections({ handleId, db });
  const tables = colls.slice(0, 50).map((c): TableSnap => {
    const fields = mongoHandlers.mongo_infer_schema({
      handleId,
      db,
      coll: c.name,
    }) as SchemaField[];
    return {
      name: c.name,
      comment: null,
      columns: fields.map((f) => ({
        name: f.path,
        type: f.types.join("|"),
        pk: f.path === "_id",
        unique: false,
        fk: null,
        comment: null,
      })),
      indexes: c.indexes
        .filter((ix) => ix.name !== "_id_")
        .map((ix) => ({ name: ix.name, primary: false, columns: [] })),
      note: null,
    };
  });
  return { name: db, tables };
}

function snapshot(handleId: string, schema: string): SchemaSnapshot {
  const lang = languageOf(handleId);
  if (lang === "redis") return redisSnapshot(schema);
  if (lang === "consul") return consulSnapshot(schema);
  if (lang === "elasticsearch") return elasticSnapshot(handleId);
  if (lang === "minio") return minioSnapshot(handleId);
  if (lang === "mongo") return mongoSnapshot(handleId, schema);
  return sqlSnapshot(handleId, schema);
}

// ---------------------------------------------------------------------------
// The prompt contract (prompt.rs)
// ---------------------------------------------------------------------------

function systemText(kind: AiKind, lang: Lang, engine: string): string {
  if (lang !== "sql") return systemOther(kind, lang);
  switch (kind) {
    case "ask":
      return `You write ${engine} for ByteTable. Reply with exactly one statement in a \`\`\`sql block.\nUse only the tables and columns listed under [schema]. Begin with "-- assume:" lines\nfor every interpretation you made. Never write data-modifying statements unless asked.`;
    case "explain":
      return `You explain ${engine} queries to a developer in plain English, clause by clause.\nBe concise. Do not rewrite the query unless asked.`;
    case "plan":
      return `You read ${engine} EXPLAIN (ANALYZE) output. Name the node that dominates time and\nsay why, in two or three sentences. Do not use numbers that are not in the plan.`;
    case "index":
      return "Suggest at most one index for the query and plan below. Reply with the DDL in a ```sql\nblock and one line of rationale. If an existing index already covers it, say so instead.";
    case "fix":
      return "A statement failed. Return the smallest corrected statement in a ```sql block and one\nsentence on what was wrong. Only reference columns that exist in [schema].";
  }
}

function systemOther(kind: AiKind, lang: Exclude<Lang, "sql">): string {
  const [what, fence, unit, names, assume, shape] =
    lang === "mongo"
      ? [
          "MongoDB shell (mongosh) commands",
          "javascript",
          "command",
          "collections and fields",
          "//",
          'Write it as db.<collection>.find(...), .countDocuments(...) or .aggregate([...]).\n[schema] has field names and types, never values: when the question needs one you\nweren\'t given, put a placeholder like ObjectId("<userId>") and say so in an assume line.',
        ]
      : lang === "elasticsearch"
        ? [
            "Elasticsearch REST API requests",
            "http",
            "request",
            "indices, data streams and fields",
            "#",
            "Write it on one line as: METHOD /<index>/<endpoint> {json body}. Use term on keyword,\nnumber, date and boolean fields and match on text. To sort or aggregate a text field use\nits .keyword copy, if it has one. [schema] has field names and types, never values.",
          ]
        : lang === "consul"
          ? [
              "Consul HTTP API requests",
              "http",
              "request",
              "key patterns and services",
              "#",
              "Write it as: METHOD /v1/<path>, e.g. GET /v1/kv/<key>, GET /v1/kv/<folder>/?keys,\nGET /v1/health/service/<name>; a write is PUT /v1/kv/<key> <value>. [schema] lists key\npatterns (an id-like segment is *) and service names, never values: put a placeholder\nlike <id> where a real segment is needed and say so in an assume line.",
            ]
          : lang === "minio"
            ? [
                "commands for ByteTable's MinIO console",
                "text",
                "command",
                "buckets and folders",
                "#",
                "The console only reads: ls, du, find, stat, versions and share. find takes --name GLOB,\n--larger / --smaller SIZE, --older-than / --newer-than AGE, --sort name|size|age and\n--limit N. [schema] lists buckets, and folders as <bucket>/<folder>/*.<ext>, never a\nfile's own name: put a placeholder like <key> where one is needed.",
              ]
            : [
                "Redis commands",
                "redis",
                "command",
                "key patterns",
                "#",
                "One command per line. [schema] lists key patterns and their types, never values.\nPrefer SCAN with MATCH over KEYS.",
              ];
  if (kind === "ask") {
    return `You write ${what} for ByteTable. Reply with exactly one ${unit} in a \`\`\`${fence} block.\nUse only the ${names} listed under [schema]. ${shape}\nBegin with "${assume} assume:" lines for every interpretation you made. Never write\ndata-modifying ${unit}s unless asked.`;
  }
  if (kind === "explain") {
    return `You explain ${what} to a developer in plain English, step by step.\nBe concise. Do not rewrite the ${unit} unless asked.`;
  }
  if (kind === "fix") {
    return `A ${unit} in ${what} failed. Return the smallest corrected ${unit} in a \`\`\`${fence} block and one\nsentence on what was wrong. Only reference ${names} that exist in [schema].`;
  }
  return "";
}

/** The scoped tables; an empty or unknown scope is the whole schema. */
export function scoped(schema: SchemaSnapshot, scope: string[]): TableSnap[] {
  const picked = schema.tables.filter((t) => scope.includes(t.name));
  return picked.length ? picked : schema.tables;
}

/** @-mentioned tables plus their foreign-key targets, in schema order. */
export function focusScope(schema: SchemaSnapshot, focus: string[]): string[] {
  const wanted = focus.map((f) => f.toLowerCase());
  const mentioned = schema.tables.filter((t) => wanted.includes(t.name.toLowerCase()));
  const keep = mentioned.map((t) => t.name.toLowerCase());
  for (const t of mentioned) {
    for (const c of t.columns) {
      const target = c.fk?.slice(0, c.fk.lastIndexOf("."));
      if (target) keep.push(target.toLowerCase());
    }
  }
  return schema.tables.filter((t) => keep.includes(t.name.toLowerCase())).map((t) => t.name);
}

function containsWord(hay: string, word: string): boolean {
  if (!word) return false;
  const esc = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^\\p{L}\\p{N}_])${esc}($|[^\\p{L}\\p{N}_])`, "u").test(hay);
}

/** The tables whose rows a Rows-on message sends: those it names, else the first two. */
export function rowTablesFor(scope: TableSnap[], texts: string[]): string[] {
  const hay = texts.join(" ").toLowerCase();
  const hit = scope.filter((t) => containsWord(hay, t.name.toLowerCase())).map((t) => t.name);
  return hit.length ? hit : scope.slice(0, 2).map((t) => t.name);
}

function schemaLines(t: TableSnap, comments: boolean): string[] {
  if (t.columns.length === 0 && t.note) return [`${t.name}  -- ${t.note}`];
  const cols = t.columns.map((c) => {
    let s = `${c.name} ${c.type.toLowerCase()}`;
    if (c.pk) s += " pk";
    if (c.unique) s += " unique";
    if (c.fk) s += ` -> ${c.fk}`;
    return s;
  });
  let line = `${t.name}(${cols.join(", ")})`;
  if (t.note) line += `  -- ${t.note}`;
  if (comments && t.comment?.trim()) line += `  -- ${oneLine(t.comment)}`;
  const out = [line];
  if (comments) {
    for (const c of t.columns) {
      if (c.comment?.trim()) out.push(`  -- ${c.name}: ${oneLine(c.comment)}`);
    }
  }
  return out;
}

const oneLine = (s: string) => s.split(/\s+/).filter(Boolean).join(" ");

function quoteCut(s: string): string {
  const chars = [...s];
  return chars.length > 22 ? `'${chars.slice(0, 21).join("")}…'` : `'${s}'`;
}

function sampleValue(v: unknown): string {
  if (v === null || v === undefined) return "null";
  if (typeof v === "string") return quoteCut(v);
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return quoteCut(JSON.stringify(v));
}

export interface RowSample {
  table: string;
  total: number | null;
  rows: unknown[][];
}

export type PlanText = { lines: string[]; label: string } | { unavailable: string };

export interface PromptInput {
  lang: Lang;
  engine: string;
  scope: string[];
  request: string;
  sql: string;
  prevSql: string | null;
  error: string;
  comments: boolean;
  sampleN: number;
  rows: RowSample[] | null;
  plan: PlanText | null;
}

export interface BuiltPrompt {
  parts: PromptPart[];
  text: string;
  tokens: number;
  tables: number;
  cols: number;
  rowTables: string[];
}

export function buildPrompt(kind: AiKind, schema: SchemaSnapshot, c: PromptInput): BuiltPrompt {
  const parts: PromptPart[] = [];
  const push = (k: PromptPart["k"], t: string) => parts.push({ k, t });
  const scope = scoped(schema, c.scope);
  const all = schema.tables.length;
  const engine = c.engine.trim() || "SQL";

  push("sec", "[system]");
  for (const line of systemText(kind, c.lang, engine).split("\n")) push("", line);
  push("", "");

  const noun =
    c.lang === "elasticsearch"
      ? "indices"
      : c.lang === "mongo"
        ? "collections"
        : c.lang === "redis" || c.lang === "consul"
          ? "key patterns"
          : c.lang === "minio"
            ? "buckets and folders"
            : "tables";
  const nounOne =
    c.lang === "elasticsearch"
      ? "index"
      : c.lang === "mongo"
        ? "collection"
        : c.lang === "redis" || c.lang === "consul"
          ? "key pattern"
          : c.lang === "minio"
            ? "folder"
            : "table";
  const counted = scope.length === all ? `${all} ${noun}` : `${scope.length} of ${all} ${noun}`;
  push("sec", `[schema] ${schema.name} · ${counted} · metadata only`);
  let cols = 0;
  for (const t of scope) {
    cols += t.columns.length;
    for (const line of schemaLines(t, c.comments)) push("", line);
  }
  const idx = scope.flatMap((t) => t.indexes.filter((i) => !i.primary).map((i) => i.name));
  if (idx.length) push("", `indexes: ${idx.join(", ")}`);

  const rowTables: string[] = [];
  if (kind === "ask" && c.rows) {
    const n = c.sampleN || 5;
    push("", "");
    push("sec-rows", `[sample rows] ${n} per ${nounOne} · you turned on row data for this request`);
    for (const s of c.rows) {
      rowTables.push(s.table);
      const take = s.rows.slice(0, n);
      push(
        "rows",
        s.total !== null
          ? `${s.table} (${take.length} of ${s.total.toLocaleString("en-US")}):`
          : `${s.table} (${take.length} sampled):`,
      );
      for (const r of take) push("rows", `  (${r.map(sampleValue).join(", ")})`);
    }
  }

  const prev = c.prevSql?.trim() ? c.prevSql : null;
  if (prev) {
    push("", "");
    push("sec", "[current draft]");
    for (const l of prev.split("\n")) push("req", l);
  }
  if (kind !== "ask") {
    push("", "");
    push("sec", kind === "fix" ? "[failed statement]" : "[query]");
    for (const l of c.sql.trim().split("\n")) push("req", l);
  }
  if (kind === "plan" || kind === "index") {
    push("", "");
    if (c.plan && "lines" in c.plan) {
      push("sec", `[plan] ${c.plan.label}`);
      for (const l of c.plan.lines) push("", l);
    } else {
      push("sec", "[plan] unavailable");
      push("", c.plan && "unavailable" in c.plan ? c.plan.unavailable : "no plan");
    }
  }
  if (kind === "fix") {
    push("", "");
    push("sec", "[error]");
    const e = c.error.trim();
    const line = e.toLowerCase().startsWith("error") ? e : `ERROR: ${e}`;
    for (const l of line.split("\n")) push("req", l);
  }
  if (kind === "ask") {
    push("", "");
    push("sec", prev ? "[change requested]" : "[request]");
    push("req", c.request);
  }

  const text = parts.map((p) => p.t).join("\n");
  return {
    parts,
    text,
    tokens: Math.round(text.length / 3.7),
    tables: scope.length,
    cols,
    rowTables,
  };
}

// ---------------------------------------------------------------------------
// The simulated model: a reply from the prompt's own inputs
// ---------------------------------------------------------------------------

export interface ReplyContext {
  kind: AiKind;
  lang: Lang;
  /** The tables in scope (structure the "model" was given). */
  tables: TableSnap[];
  request: string;
  sql: string;
  prevSql: string | null;
  error: string;
  plan: PlanText | null;
}

const COUNTRIES: [RegExp, string, string][] = [
  [/\bgerman(y)?\b/, "DE", "Germany"],
  [/\bfrance|french\b/, "FR", "France"],
  [/\bjapan(ese)?\b/, "JP", "Japan"],
  [/\bindia(n)?\b/, "IN", "India"],
  [/\bbrazil(ian)?\b/, "BR", "Brazil"],
  [/\bcanada|canadian\b/, "CA", "Canada"],
  [/\bnetherlands|dutch\b/, "NL", "the Netherlands"],
  [/\bsweden|swedish\b/, "SE", "Sweden"],
  [/\baustralia(n)?\b/, "AU", "Australia"],
  [/\bbangladesh(i)?\b/, "BD", "Bangladesh"],
  [/\b(uk|britain|british|united kingdom|england)\b/, "GB", "the United Kingdom"],
  [/\b(usa|us|united states|america(n)?)\b/, "US", "the United States"],
];

const STATUSES = ["pending", "processing", "shipped", "delivered", "cancelled", "refunded"];

const sqlFence = (assume: string[], sql: string, note = "") =>
  "```sql\n" +
  assume.map((a) => `-- assume: ${a}\n`).join("") +
  sql +
  "\n```" +
  (note ? `\n${note}` : "");

function table(c: ReplyContext, name: string): TableSnap | undefined {
  return c.tables.find((t) => t.name.toLowerCase() === name.toLowerCase());
}
const hasCols = (t: TableSnap | undefined, ...cols: string[]) =>
  !!t && cols.every((c) => t.columns.some((x) => x.name === c));

/** The alias a statement gives `name` (`FROM orders o` → `o`), the bare name
 *  when it has none, or null when it doesn't read that table. */
function aliasOf(sql: string, name: string): string | null {
  const m = new RegExp(
    `\\b(?:from|join)\\s+[\`"]?${name}[\`"]?(?:\\s+(?:as\\s+)?(\\w+))?`,
    "i",
  ).exec(sql);
  if (!m) return null;
  const a = m[1];
  if (!a || /^(where|join|left|right|inner|outer|cross|on|group|order|limit|having)$/i.test(a)) {
    return name;
  }
  return a;
}

/** Add `cond` to a statement's WHERE (or give it one), keeping its layout. */
function addCondition(sql: string, cond: string): string {
  const body = sql.trim().replace(/;\s*$/, "");
  const lines = body.split("\n");
  const whereAt = lines.findIndex((l) => /^\s*where\b/i.test(l));
  if (whereAt >= 0) {
    lines[whereAt] = `${lines[whereAt]} AND ${cond}`;
    return lines.join("\n") + ";";
  }
  if (/\bwhere\b/i.test(body)) {
    const tail = /\s+(group\s+by|having|order\s+by|limit)\b/i.exec(
      body.slice(body.search(/\bwhere\b/i)),
    );
    if (!tail) return `${body} AND ${cond};`;
    const at = body.search(/\bwhere\b/i) + tail.index;
    return `${body.slice(0, at)} AND ${cond}${body.slice(at)};`;
  }
  const clauseAt = lines.findIndex((l) => /^\s*(group\s+by|having|order\s+by|limit)\b/i.test(l));
  if (clauseAt >= 0) {
    lines.splice(clauseAt, 0, `WHERE ${cond}`);
    return lines.join("\n") + ";";
  }
  return `${body}\nWHERE ${cond};`;
}

function setLimit(sql: string, n: number): string {
  const body = sql.trim().replace(/;\s*$/, "");
  if (/\blimit\s+\d+/i.test(body)) return body.replace(/\blimit\s+\d+/i, `LIMIT ${n}`) + ";";
  return `${body}\nLIMIT ${n};`;
}

function topN(r: string): number | null {
  const m =
    /\b(?:top|first|best|biggest|largest)\s+(\d{1,3})\b/.exec(r) ??
    /\b(\d{1,3})\s+(?:top|best|biggest|largest|most)\b/.exec(r);
  return m ? Number(m[1]) : null;
}

function countryIn(r: string): [string, string] | null {
  for (const [re, code, name] of COUNTRIES) if (re.test(r)) return [code, name];
  return null;
}

/** Which table a message names: a mention, a table name, or its singular. */
function namedTable(c: ReplyContext, r: string): TableSnap | undefined {
  const at = /@([\w$.]+)/.exec(c.request)?.[1];
  if (at && table(c, at)) return table(c, at);
  return (
    c.tables.find((t) => containsWord(r, t.name.toLowerCase())) ??
    c.tables.find((t) => containsWord(r, t.name.toLowerCase().replace(/s$/, ""))) ??
    (/\bcustomers?\b/.test(r) ? (table(c, "customers") ?? table(c, "users")) : undefined)
  );
}

const TIME_COL =
  /^(created|updated|modified|issued|paid|started)_?(at|on)$|^(timestamp|created|ts)$/i;
const GROUP_COL = /^(status|state|type|kind|category|role|country|level|method|plan|tier)$/i;

/** A follow-up: change the thread's draft. */
function refine(c: ReplyContext, r: string): string {
  const prev = c.prevSql!.trim();
  let sql = prev;
  const assume: string[] = [];
  const country = countryIn(r);
  if (country) {
    const who = ["users", "customers"]
      .map((n) => [n, aliasOf(prev, n)] as const)
      .find(([, a]) => a);
    if (who) {
      sql = addCondition(sql, `${who[1]}.country = '${country[0]}'`);
      assume.push(`"${country[1]}" is country code '${country[0]}' in ${who[0]}.country`);
    }
  }
  const status = STATUSES.find((s) => containsWord(r, s));
  if (status) {
    const o = aliasOf(prev, "orders");
    if (o) {
      sql = addCondition(sql, `${o}.status = '${status}'`);
      assume.push(`only orders whose status is '${status}'`);
    }
  }
  const n = topN(r);
  if (n !== null) {
    sql = setLimit(sql, n);
    assume.push(`"top ${n}" keeps the draft's ordering and takes the first ${n} rows`);
  }
  if (sql === prev || !assume.length) {
    return "I don't see a change to make for that — the draft already answers it, so I left it as it is.";
  }
  return sqlFence(assume, sql);
}

function askSql(c: ReplyContext): string {
  const r = c.request.toLowerCase();
  if (c.prevSql?.trim()) return refine(c, r);

  const users = table(c, "users");
  const orders = table(c, "orders");
  const n = topN(r);
  const country = countryIn(r);
  const money = /\b(revenue|sales|spend|spent|turnover|income)\b/.test(r);

  // ByteShop: revenue by country.
  if (
    money &&
    /\bcountr(y|ies)\b/.test(r) &&
    hasCols(users, "country") &&
    hasCols(orders, "total")
  ) {
    let sql =
      "SELECT u.country, COUNT(o.id) AS orders, ROUND(SUM(o.total), 2) AS revenue\nFROM orders o\nJOIN users u ON u.id = o.user_id\nWHERE o.status NOT IN ('cancelled', 'refunded')\nGROUP BY u.country\nORDER BY revenue DESC;";
    const assume = [
      "revenue is the sum of orders.total",
      "cancelled and refunded orders don't count",
    ];
    if (country) {
      sql = addCondition(sql, `u.country = '${country[0]}'`);
      assume.push(`"${country[1]}" is country code '${country[0]}'`);
    }
    if (n) sql = setLimit(sql, n);
    return sqlFence(assume, sql, "One row per country, highest revenue first.");
  }
  // ByteShop: top customers by revenue.
  if (
    (money || /\b(top|best|biggest)\b/.test(r)) &&
    /\b(customers?|users?|buyers?|spenders?)\b/.test(r) &&
    users &&
    hasCols(orders, "total")
  ) {
    let sql = `SELECT u.name, u.country, COUNT(o.id) AS orders, ROUND(SUM(o.total), 2) AS revenue\nFROM orders o\nJOIN users u ON u.id = o.user_id\nWHERE o.status NOT IN ('cancelled', 'refunded')\nGROUP BY u.id, u.name, u.country\nORDER BY revenue DESC\nLIMIT ${n ?? 10};`;
    const assume = [
      "customers are rows in users; revenue is SUM(orders.total)",
      "cancelled and refunded orders don't count",
    ];
    if (country) {
      sql = addCondition(sql, `u.country = '${country[0]}'`);
      assume.push(`"${country[1]}" is country code '${country[0]}'`);
    }
    return sqlFence(assume, sql);
  }
  // ByteShop: best-selling products.
  const items = table(c, "order_items");
  if (
    /\bproducts?\b/.test(r) &&
    /\b(best|top|sell|selling|sold|popular|most)\b/.test(r) &&
    hasCols(items, "qty") &&
    table(c, "products")
  ) {
    return sqlFence(
      ["best-selling means the most units ordered (order_items.qty)"],
      `SELECT p.name, SUM(oi.qty) AS units, ROUND(SUM(oi.qty * p.price), 2) AS revenue\nFROM order_items oi\nJOIN products p ON p.id = oi.product_id\nGROUP BY p.id, p.name\nORDER BY units DESC\nLIMIT ${n ?? 10};`,
    );
  }
  // Orders in one status.
  const status = STATUSES.find((s) => containsWord(r, s));
  if (status && hasCols(orders, "status") && /\b(how many|count|number of)\b/.test(r)) {
    return sqlFence(
      [`"${status}" is the orders.status value '${status}'`],
      `SELECT COUNT(*) AS ${status}_orders\nFROM orders\nWHERE status = '${status}';`,
    );
  }
  // Billing: monthly recurring revenue.
  if (
    /\b(mrr|recurring)\b/.test(r) &&
    hasCols(table(c, "plans"), "monthly_price") &&
    table(c, "subscriptions")
  ) {
    return sqlFence(
      ["MRR counts active and past-due subscriptions at the plan's monthly price per seat"],
      "SELECT p.code AS plan, COUNT(s.id) AS subscriptions,\n       ROUND(SUM(p.monthly_price * s.seats), 2) AS mrr\nFROM subscriptions s\nJOIN plans p ON p.id = s.plan_id\nWHERE s.status IN ('active', 'past_due')\nGROUP BY p.code\nORDER BY mrr DESC;",
    );
  }
  // Billing: revenue by country.
  if (
    money &&
    /\bcountr(y|ies)\b/.test(r) &&
    hasCols(table(c, "customers"), "country") &&
    table(c, "invoices") &&
    table(c, "subscriptions")
  ) {
    let sql =
      "SELECT c.country, ROUND(SUM(i.amount), 2) AS revenue\nFROM invoices i\nJOIN subscriptions s ON s.id = i.subscription_id\nJOIN customers c ON c.id = s.customer_id\nWHERE i.status = 'paid'\nGROUP BY c.country\nORDER BY revenue DESC;";
    if (country) sql = addCondition(sql, `c.country = '${country[0]}'`);
    if (n) sql = setLimit(sql, n);
    return sqlFence(["revenue is the sum of paid invoices"], sql);
  }
  // Billing: open invoices.
  if (
    /\binvoices?\b/.test(r) &&
    /\b(open|unpaid|overdue|outstanding|due)\b/.test(r) &&
    hasCols(table(c, "invoices"), "due_at")
  ) {
    return sqlFence(
      ["open means invoices.status = 'open'"],
      "SELECT number, amount, currency, due_at\nFROM invoices\nWHERE status = 'open'\nORDER BY due_at;",
    );
  }

  const t = namedTable(c, r);
  if (t) {
    // "count @orders by status", "orders per country"
    const by = /\b(?:by|per)\s+@?(\w+)/.exec(r)?.[1];
    const col =
      t.columns.find((x) => x.name.toLowerCase() === by) ??
      (/\b(by|per|each)\b/.test(r) ? t.columns.find((x) => GROUP_COL.test(x.name)) : undefined);
    if (col) {
      return sqlFence(
        [`one row per ${t.name}.${col.name}, most common first`],
        `SELECT ${col.name}, COUNT(*) AS total\nFROM ${t.name}\nGROUP BY ${col.name}\nORDER BY total DESC;`,
      );
    }
    if (/\b(how many|count|number of)\b/.test(r)) {
      return sqlFence(
        [`every row of ${t.name}, no filter`],
        `SELECT COUNT(*) AS total\nFROM ${t.name};`,
      );
    }
    const time = t.columns.find((x) => TIME_COL.test(x.name));
    const limit = /\b(\d{1,3})\s+(rows|records|documents)\b/.exec(r)?.[1] ?? (n ? String(n) : "20");
    if (/\b(latest|newest|recent|last)\b/.test(r) && time) {
      return sqlFence(
        [`"latest" means by ${t.name}.${time.name}`],
        `SELECT *\nFROM ${t.name}\nORDER BY ${time.name} DESC\nLIMIT ${limit};`,
      );
    }
    return sqlFence(
      [`you want to look at ${t.name}; ask again with a column or filter to narrow it`],
      `SELECT *\nFROM ${t.name}\nLIMIT ${limit};`,
    );
  }
  const first = c.tables[0];
  if (!first) return "There are no tables in this schema to write a query against.";
  return sqlFence(
    [`I couldn't tell which table you meant, so this reads ${first.name}`],
    `SELECT *\nFROM ${first.name}\nLIMIT 20;`,
    `Name a table (type \`@\` to pick one) and I'll narrow it down.`,
  );
}

function askConsul(c: ReplyContext): string {
  const r = c.request.toLowerCase();
  const fence = (assume: string, req: string) =>
    "```http\n# assume: " + assume + "\n" + req + "\n```";
  const services = c.tables
    .filter((t) => t.name.startsWith("service "))
    .map((t) => t.name.slice(8));
  const kv = c.tables.filter((t) => t.name.startsWith("kv ")).map((t) => t.name.slice(3));
  if (/\b(unhealthy|failing|critical|down|health)\b/.test(r)) {
    const svc = services.find((s) => r.includes(s.toLowerCase()));
    return svc
      ? fence(`"health" means ${svc}'s instances and their checks`, `GET /v1/health/service/${svc}`)
      : fence("failing means checks in the critical state", "GET /v1/health/state/critical");
  }
  if (/\bservices?\b/.test(r)) {
    const svc = services.find((s) => r.includes(s.toLowerCase()));
    return svc
      ? fence(`you meant the instances of ${svc}`, `GET /v1/catalog/service/${svc}`)
      : fence("every registered service, with its tags", "GET /v1/catalog/services");
  }
  const words = r.split(/[^a-z0-9_-]+/).filter((w) => w.length > 2);
  const pattern =
    kv.find((p) => words.some((w) => p.toLowerCase().split("/").includes(w))) ?? kv[0];
  if (!pattern) return fence("the store's top-level keys", "GET /v1/kv/?keys&separator=/");
  const folder = pattern.includes("*")
    ? pattern.slice(0, pattern.indexOf("*"))
    : pattern.endsWith("/")
      ? pattern
      : pattern.slice(0, pattern.lastIndexOf("/") + 1);
  return fence(
    `the keys you asked about live under ${folder || "the top level"}; this lists their names`,
    `GET /v1/kv/${folder}?keys`,
  );
}

/** A question about documents, as a search, a count or an aggregation. */
function askElastic(c: ReplyContext): string {
  const r = c.request.toLowerCase();
  const table =
    c.tables.find((t) => r.includes(t.name.toLowerCase())) ??
    c.tables.find((t) => r.includes(t.name.toLowerCase().split("-")[0]!)) ??
    c.tables[0];
  if (!table) return "```http\n# assume: you want to see what is there\nGET /_cat/indices?v\n```";
  const fence = (assume: string, op: string, body: unknown) =>
    "```http\n# assume: " +
    assume +
    "\nGET /" +
    table.name +
    "/" +
    op +
    " " +
    JSON.stringify(body) +
    "\n```";
  const time = table.columns.find((x) => x.type === "date")?.name;
  const word = table.columns.find((x) => x.type === "keyword" && r.includes(x.name.toLowerCase()));
  if (word && /\b(by|per|each|top|most)\b/.test(r)) {
    return fence(`one bucket per value of ${word.name}, the largest first`, "_search", {
      size: 0,
      aggs: { by: { terms: { field: word.name, size: 10 } } },
    });
  }
  if (/\b(how many|count|number of)\b/.test(r)) {
    return fence(`you want every document in ${table.name}`, "_count", {
      query: { match_all: {} },
    });
  }
  return time
    ? fence(`"latest" means the highest ${time}`, "_search", {
        size: 10,
        sort: [{ [time]: "desc" }],
      })
    : fence(`any ten documents of ${table.name} will do`, "_search", { size: 10 });
}

/** A question about files, as the console's `find`, `du` or `ls`. */
function askMinio(c: ReplyContext): string {
  const r = c.request.toLowerCase();
  const fence = (assume: string, cmd: string) =>
    "```text\n# assume: " + assume + "\n" + cmd + "\n```";
  const buckets = c.tables.filter((t) => t.name.startsWith("bucket ")).map((t) => t.name.slice(7));
  const words = r.split(/[^a-z0-9]+/).filter((w) => w.length > 2);
  const bucket =
    buckets.find((b) => r.includes(b)) ??
    buckets.find((b) => b.split("-").some((p) => words.some((w) => w.startsWith(p.slice(0, 5))))) ??
    buckets[0] ??
    "my-bucket";
  if (/\b(size|space|biggest folder|how (big|much))\b/.test(r) && !/\bfiles?\b/.test(r)) {
    return fence(`you meant all of ${bucket}`, `du ${bucket}`);
  }
  const options: string[] = [];
  const said: string[] = [];
  // "logs" names the bucket here, not a file type.
  const rest = bucket.split("-").reduce((q, p) => q.replaceAll(p, " "), r);
  const ext = /\b(csv|json|parquet|pdf|png|jpg|webp|gz|log|mp4|svg|txt)s?\b/.exec(rest)?.[1];
  if (ext) options.push(`--name "*.${ext}"`);
  const size = /(\d+(?:\.\d+)?)\s*(kb|mb|gb)/.exec(r);
  if (size) {
    options.push(
      (/\b(under|below|smaller|less)\b/.test(r) ? "--smaller " : "--larger ") +
        size[1] +
        size[2]!.toUpperCase(),
    );
  }
  const age = /(\d+)\s*(hour|day|week|month)/.exec(r);
  if (age) {
    const days = { hour: 0, day: 1, week: 7, month: 30 }[age[2]!]! * Number(age[1]);
    options.push(
      (/\b(older|before|ago)\b/.test(r) ? "--older-than " : "--newer-than ") +
        (days ? days + "d" : age[1] + "h"),
    );
    said.push("age means when the file last changed");
  }
  if (/\b(newest|latest|recent)\b/.test(r)) options.push("--sort age", "--limit 20");
  else if (/\b(large|largest|big|biggest)\b/.test(r) || size)
    options.push("--sort size", "--limit 20");
  if (!options.length) return fence(`you meant what is in ${bucket}`, `ls ${bucket}`);
  return fence(
    [`you meant the files in ${bucket}`, ...said].join("; "),
    ["find", bucket, ...options].join(" "),
  );
}

function askRedis(c: ReplyContext): string {
  const r = c.request.toLowerCase();
  const patterns = c.tables.map((t) => ({
    name: t.name,
    type: (t.note ?? "").split(" · ")[0] ?? "",
  }));
  const fence = (assume: string, cmd: string) =>
    "```redis\n# assume: " + assume + "\n" + cmd + "\n```";
  const n = topN(r) ?? 10;
  const board = patterns.find(
    (p) =>
      p.type === "zset" &&
      /leaderboard/.test(p.name) &&
      (/sales|sell|product/.test(r)
        ? /sales/.test(p.name)
        : /spend|customer/.test(r)
          ? /spend/.test(p.name)
          : false),
  );
  if (board && /\b(top|best|most|leader|highest)\b/.test(r)) {
    return fence(
      `${board.name} is a sorted set scored by sales; highest first`,
      `ZREVRANGE ${board.name} 0 ${n - 1} WITHSCORES`,
    );
  }
  const forPattern = (p: { name: string; type: string }) => {
    if (p.name.includes("*")) return `SCAN 0 MATCH ${p.name} COUNT 100`;
    switch (p.type) {
      case "hash":
        return `HGETALL ${p.name}`;
      case "zset":
        return `ZREVRANGE ${p.name} 0 ${n - 1} WITHSCORES`;
      case "set":
        return `SMEMBERS ${p.name}`;
      case "list":
        return `LRANGE ${p.name} 0 ${n - 1}`;
      case "stream":
        return `XREVRANGE ${p.name} + - COUNT ${n}`;
      default:
        return `GET ${p.name}`;
    }
  };
  const quoted = /under\s+(\S+)/.exec(c.request)?.[1];
  const hit =
    (quoted && patterns.find((p) => p.name === quoted)) ||
    patterns.find((p) => {
      const head = p.name
        .split(/[:/.|]/)[0]!
        .toLowerCase()
        .replace(/_/g, " ");
      return head.length > 2 && (r.includes(head) || r.includes(head.replace(/s$/, "")));
    });
  if (hit) {
    return fence(
      hit.name.includes("*")
        ? `"${hit.name}" names many keys, so this walks them with SCAN rather than KEYS`
        : `${hit.name} is a ${hit.type || "string"} key`,
      forPattern(hit),
    );
  }
  return fence(
    "no key pattern matched, so this lists keys a page at a time",
    "SCAN 0 MATCH * COUNT 100",
  );
}

function askMongo(c: ReplyContext): string {
  const r = c.request.toLowerCase();
  const t = namedTable(c, r) ?? c.tables[0];
  if (!t) return "There are no collections in this database to query.";
  const fence = (assume: string, cmd: string) =>
    "```javascript\n// assume: " + assume + "\n" + cmd + "\n```";
  if (/\b(how many|count|number of)\b/.test(r)) {
    return fence(`every document in ${t.name}`, `db.${t.name}.countDocuments({})`);
  }
  const by = t.columns.find((x) => GROUP_COL.test(x.name) && r.includes(x.name.toLowerCase()));
  if (by) {
    return fence(
      `one result per ${by.name}, most common first`,
      `db.${t.name}.aggregate([\n  { $group: { _id: "$${by.name}", total: { $sum: 1 } } },\n  { $sort: { total: -1 } }\n])`,
    );
  }
  const time = t.columns.find((x) => /^(created|updated)(_?at|At)$/.test(x.name));
  return fence(
    time ? `"latest" means by ${time.name}` : `you want to browse ${t.name}`,
    `db.${t.name}.find({})${time ? `.sort({ ${time.name}: -1 })` : ""}.limit(${topN(r) ?? 20})`,
  );
}

interface Clauses {
  select: string;
  from: string[];
  where: string | null;
  group: string | null;
  having: string | null;
  order: string | null;
  limit: string | null;
}

function clausesOf(sql: string): Clauses | null {
  const s = sql
    .replace(/--[^\n]*/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/;$/, "");
  const m =
    /^select\s+(.*?)\s+from\s+(.*?)(?:\s+where\s+(.*?))?(?:\s+group by\s+(.*?))?(?:\s+having\s+(.*?))?(?:\s+order by\s+(.*?))?(?:\s+limit\s+(.*?))?$/i.exec(
      s,
    );
  if (!m) return null;
  return {
    select: m[1]!,
    from: m[2]!.split(/\s+(?=(?:left |right |inner |outer |cross )*join\s)/i),
    where: m[3] ?? null,
    group: m[4] ?? null,
    having: m[5] ?? null,
    order: m[6] ?? null,
    limit: m[7] ?? null,
  };
}

function explainSql(c: ReplyContext): string {
  const q = clausesOf(c.sql);
  if (!q) {
    return "This statement isn't a plain `SELECT`, so there's no clause-by-clause reading to give — it changes data or structure. Run it only where you mean to.";
  }
  const out: string[] = [];
  const [first, ...joins] = q.from;
  const base = /^[`"]?(\w+)[`"]?(?:\s+(?:as\s+)?(\w+))?/i.exec(first ?? "");
  out.push(
    `\`FROM ${first}\` reads the \`${base?.[1] ?? first}\` table${base?.[2] ? ` (called \`${base[2]}\` below)` : ""}.`,
  );
  for (const j of joins) {
    const jt = /join\s+[`"]?(\w+)/i.exec(j)?.[1] ?? "";
    out.push(
      `\`${j}\` matches each row to its \`${jt}\` row; rows with no match are ${/^left/i.test(j) ? "kept, with NULLs" : "dropped"}.`,
    );
  }
  if (q.where)
    out.push(`\`WHERE ${q.where}\` keeps only the rows that pass, before anything is grouped.`);
  if (q.group) {
    const aggs = [...new Set(q.select.match(/\b(count|sum|avg|min|max)\s*\([^)]*\)/gi) ?? [])];
    out.push(
      `\`GROUP BY ${q.group}\` folds the rows into one per \`${q.group}\`${aggs.length ? `; ${aggs.map((a) => `\`${a}\``).join(" and ")} ${aggs.length > 1 ? "are" : "is"} computed per group` : ""}.`,
    );
  } else {
    out.push(
      `\`SELECT ${q.select.length > 60 ? q.select.slice(0, 57) + "…" : q.select}\` picks the columns that come back.`,
    );
  }
  if (q.having) out.push(`\`HAVING ${q.having}\` then drops whole groups that fail it.`);
  if (q.order)
    out.push(
      `\`ORDER BY ${q.order}\` sorts the result, ${/\bdesc\b/i.test(q.order) ? "highest" : "lowest"} first.`,
    );
  if (q.limit) out.push(`\`LIMIT ${q.limit}\` returns only the first ${q.limit} rows.`);
  return out.map((l) => `- ${l}`).join("\n");
}

function explainOther(c: ReplyContext): string {
  const cmd = c.sql.trim().split("\n")[0] ?? "";
  if (c.lang === "minio") {
    const what: Record<string, string> = {
      ls: "lists what is directly in that place",
      du: "adds up the size of everything under that folder, and of each folder in it",
      find: "looks at every file under that place and keeps the ones that match",
      stat: "reads one object's details, metadata and tags",
      versions: "lists every version of one object",
      share: "makes a download link that stops working after a while",
    };
    const word = cmd.trim().split(/\s+/)[0] ?? "";
    return `- \`${cmd}\` ${what[word] ?? "is a MinIO console command"}.\n- It only reads. Nothing in the bucket changes.`;
  }
  if (c.lang === "elasticsearch") {
    const m = /^\s*(\w+)\s+\/?([^\s?]*)/.exec(cmd);
    const [target, op] = (m?.[2] ?? "").split("/");
    const what: Record<string, string> = {
      _search: `searches ${target} and returns the documents that match, the best first unless it is sorted`,
      _count: `counts the documents in ${target} that match`,
      _mapping: `reads the fields of ${target} and their types`,
      _settings: `reads how ${target} is set up: its shards, its replicas and how often it refreshes`,
    };
    const reads = /^(GET|HEAD)$/i.test(m?.[1] ?? "") || op === "_search" || op === "_count";
    return `- \`${m?.[1] ?? "GET"} /${m?.[2] ?? ""}\` ${what[op ?? ""] ?? "calls one endpoint of the REST API"}.\n- ${reads ? "It only reads. Nothing in the cluster changes." : "It writes: the cluster changes when it runs."}`;
  }
  if (c.lang === "consul") {
    const m = /^\s*(?:(GET|PUT|POST|DELETE|HEAD)\s+)?(\S+)/i.exec(cmd);
    const method = (m?.[1] ?? "GET").toUpperCase();
    const path = m?.[2] ?? cmd;
    const what = path.startsWith("/v1/kv/")
      ? path.includes("?keys")
        ? "lists the key names under that folder, without their values"
        : path.includes("?recurse")
          ? "reads every key under that folder, with its value"
          : "reads one key; the value comes back base64-encoded inside a JSON array"
      : path.startsWith("/v1/health/")
        ? "returns health checks and their status (passing, warning, critical)"
        : path.startsWith("/v1/catalog/")
          ? "reads the service catalog: what is registered, and on which nodes"
          : "calls one Consul HTTP API endpoint";
    return `- \`${method} ${path}\` ${what}.\n- ${method === "GET" || method === "HEAD" ? "It only reads — nothing in Consul changes." : "It writes: Consul changes when it runs."}`;
  }
  if (c.lang === "redis") {
    const word = cmd.split(/\s+/)[0]?.toUpperCase() ?? "";
    const what: Record<string, string> = {
      SCAN: "walks the keyspace a page at a time; the cursor it returns says where to continue, and `0` means done",
      ZREVRANGE:
        "reads a sorted set from the highest score down; `WITHSCORES` returns each score beside its member",
      HGETALL: "returns every field and value of one hash",
      GET: "returns one string value",
      LRANGE: "returns a slice of a list by position",
      SMEMBERS: "returns every member of a set",
    };
    return `- \`${cmd}\` ${what[word] ?? "runs one Redis command against the selected database"}.\n- It only reads — nothing in the keyspace changes.`;
  }
  return `- \`${cmd}\` runs against the collection it names.\n- \`find\` takes a filter document; \`sort\` and \`limit\` shape what comes back.\n- It only reads — no document changes.`;
}

function planProse(c: ReplyContext): string {
  const lines = c.plan && "lines" in c.plan ? c.plan.lines : [];
  if (!lines.length) {
    return "There's no plan to read for this statement, so I can't say which step dominates. Run Explain on it first.";
  }
  const details = lines.map((l) => /detail=(.*)$/.exec(l)?.[1] ?? l);
  const aliases = new Map<string, string>();
  for (const part of clausesOf(c.sql)?.from ?? []) {
    const m = /(?:join\s+)?[`"]?(\w+)[`"]?(?:\s+(?:as\s+)?(\w+))?/i.exec(
      part.replace(/^.*?join\s+/i, ""),
    );
    if (m) aliases.set(m[2] ?? m[1]!, m[1]!);
  }
  const named = (a: string) => aliases.get(a) ?? a;
  const scan = details.find((d) => /^SCAN \w+/.test(d));
  const search = details.filter((d) => /^SEARCH /.test(d));
  const temp = details.find((d) => /TEMP B-TREE/.test(d));
  const out: string[] = [];
  if (scan) {
    const a = /^SCAN (\w+)/.exec(scan)![1]!;
    const via = /USING (?:COVERING )?INDEX (\w+)/.exec(scan)?.[1];
    out.push(
      via
        ? `\`${scan}\` dominates: it still visits every row of \`${named(a)}\`, but through \`${via}\` rather than the table itself.`
        : `\`${scan}\` dominates: it reads every row of \`${named(a)}\`, because no index serves the filter on it.`,
    );
  } else {
    out.push("Every table is reached through an index, so no step reads a whole table.");
  }
  if (search.length) {
    const s = search[0]!;
    const a = /^SEARCH (\w+)/.exec(s)![1]!;
    out.push(`\`${s}\` looks each \`${named(a)}\` row up by key, which costs little per row.`);
  }
  if (temp)
    out.push(
      `\`${temp}\` sorts the rows in a temporary structure; it grows with the number of rows that reach it.`,
    );
  return out.join(" ");
}

function indexAdvice(c: ReplyContext): string {
  const q = clausesOf(c.sql);
  if (!q) return "No index would help here: the statement isn't a query an index can serve.";
  const aliases = new Map<string, string>();
  for (const part of q.from) {
    const m = /[`"]?(\w+)[`"]?(?:\s+(?:as\s+)?(\w+))?/i.exec(part.replace(/^.*?join\s+/i, ""));
    if (m && !/^(on)$/i.test(m[2] ?? "")) aliases.set(m[2] ?? m[1]!, m[1]!);
  }
  const ref = (s: string) => {
    const m = /^(?:(\w+)\.)?(\w+)$/.exec(s);
    if (!m) return null;
    const tName = m[1] ? aliases.get(m[1]) : [...aliases.values()][0];
    const t = tName ? table(c, tName) : undefined;
    return t && t.columns.some((x) => x.name === m[2]) ? { t, col: m[2]! } : null;
  };
  const filter = q.where
    ? [
        ...q.where.matchAll(
          /((?:\w+\.)?\w+)\s*(?:=|<>|!=|>=|<=|>|<|\bin\b|\blike\b|\bnot\s+in\b)/gi,
        ),
      ]
        .map((m) => ref(m[1]!))
        .find(Boolean)
    : null;
  if (!filter) {
    const t = table(c, [...aliases.values()][0] ?? "");
    return `No index would help much: the query reads every row of \`${t?.name ?? "the table"}\` anyway, with no filter for an index to narrow.`;
  }
  const { t, col } = filter;
  const covering = t.indexes.find((i) => i.columns[0] === col);
  if (covering) {
    return `\`${covering.name}\` already covers \`${t.name}.${col}\`, so another index wouldn't help this query.`;
  }
  // The filter column first, then the table's other columns the query reads.
  const alias = [...aliases.entries()].find(([, v]) => v === t.name)?.[0] ?? t.name;
  const used = [...c.sql.matchAll(new RegExp(`\\b${alias}\\.(\\w+)`, "g"))]
    .map((m) => m[1]!)
    .filter((x) => x !== col && x !== "id" && t.columns.some((y) => y.name === x));
  const cols = [col, ...new Set(used)].slice(0, 3);
  const name = `idx_${t.name}_${cols.join("_")}`;
  return (
    "```sql\nCREATE INDEX " +
    name +
    ` ON ${t.name} (${cols.join(", ")});\n` +
    "```\n" +
    `Leading with \`${col}\` serves the filter${
      cols.length > 1
        ? `, and ${cols
            .slice(1)
            .map((x) => `\`${x}\``)
            .join(" and ")} let the engine answer from the index without reading \`${t.name}\` rows`
        : ""
    }.`
  );
}

function distance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [
    i,
    ...new Array<number>(b.length).fill(0),
  ]);
  for (let j = 1; j <= b.length; j++) d[0]![j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i]![j] = Math.min(
        d[i - 1]![j]! + 1,
        d[i]![j - 1]! + 1,
        d[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
  }
  return d[a.length]![b.length]!;
}

function nearest(word: string, names: string[]): string | null {
  const w = word.toLowerCase();
  const scored = names
    .map((n) => {
      const l = n.toLowerCase();
      // `customer_orders` → `orders`: a real name inside the wrong one wins.
      const inside = w.endsWith("_" + l) || w.startsWith(l + "_") || w.endsWith(l);
      return { n, score: inside ? 0 : distance(w, l) };
    })
    .sort((a, b) => a.score - b.score);
  const best = scored[0];
  if (!best) return null;
  return best.score <= Math.max(2, Math.floor(w.length / 2)) ? best.n : null;
}

function fixSql(c: ReplyContext): string {
  const failed = c.sql.trim();
  const none =
    "I can't see a small, safe fix for this error. It needs a change only you can decide on.";
  // The smallest change: the name in code, never in a `--` comment.
  const replace = (bad: string, good: string) => {
    const re = new RegExp(`(?<![\\w.])${bad.replace(/\./g, "\\.")}(?![\\w])`, "g");
    return failed
      .split("\n")
      .map((line) => {
        const at = line.indexOf("--");
        const code = at < 0 ? line : line.slice(0, at);
        return code.replace(re, good) + (at < 0 ? "" : line.slice(at));
      })
      .join("\n");
  };
  const col =
    /no such column:\s*([\w.]+)/i.exec(c.error)?.[1] ??
    /unknown column '([\w.]+)'/i.exec(c.error)?.[1] ??
    /column "?([\w.]+)"? does not exist/i.exec(c.error)?.[1];
  if (col) {
    const [alias, name] = col.includes(".") ? col.split(".") : [null, col];
    const aliases = new Map<string, string>();
    for (const part of clausesOf(failed)?.from ?? []) {
      const m = /[`"]?(\w+)[`"]?(?:\s+(?:as\s+)?(\w+))?/i.exec(part.replace(/^.*?join\s+/i, ""));
      if (m) aliases.set(m[2] ?? m[1]!, m[1]!);
    }
    const owner = alias ? table(c, aliases.get(alias) ?? alias) : undefined;
    const pool = owner ? owner.columns : c.tables.flatMap((t) => t.columns);
    const best = nearest(
      name!,
      pool.map((x) => x.name),
    );
    if (!best || best === name) return none;
    return sqlFence(
      [],
      replace(col, alias ? `${alias}.${best}` : best),
      `\`${name}\` isn't a column of \`${owner?.name ?? "these tables"}\` — the column is \`${best}\`.`,
    );
  }
  const tbl =
    /no such table:\s*([\w.]+)/i.exec(c.error)?.[1] ??
    /table '(?:\w+\.)?(\w+)' doesn't exist/i.exec(c.error)?.[1];
  if (tbl) {
    const bare = tbl.split(".").pop()!;
    const best = nearest(
      bare,
      c.tables.map((t) => t.name),
    );
    if (!best || best === bare) return none;
    return sqlFence(
      [],
      replace(bare, best),
      `There is no \`${bare}\` table; the one with that data is \`${best}\`.`,
    );
  }
  return none;
}

/** The full reply the simulated model streams for one prompt. */
export function replyFor(c: ReplyContext): string {
  switch (c.kind) {
    case "ask":
      return c.lang === "redis"
        ? askRedis(c)
        : c.lang === "mongo"
          ? askMongo(c)
          : c.lang === "elasticsearch"
            ? askElastic(c)
            : c.lang === "consul"
              ? askConsul(c)
              : c.lang === "minio"
                ? askMinio(c)
                : askSql(c);
    case "explain":
      return c.lang === "sql" ? explainSql(c) : explainOther(c);
    case "plan":
      return planProse(c);
    case "index":
      return indexAdvice(c);
    case "fix":
      return c.lang === "sql" ? fixSql(c) : "I can't see a small, safe fix for this error.";
  }
}

/** Split a reply into the small pieces a model streams. */
export function tokensOf(text: string): string[] {
  return text.match(/\s*[^\s]{1,5}|\s+/g) ?? [];
}

// ---------------------------------------------------------------------------
// Parked prompts and the commands
// ---------------------------------------------------------------------------

interface Parked {
  kind: AiKind;
  text: string;
  tokens: number;
  rows: boolean;
  ws: Workspace;
  reply: ReplyContext;
}

const parked = new Map<string, Parked>();
const inflight = new Map<string, { cancelled: boolean }>();
let seq = 0;

/** Everything back to a fresh install (the shell's Reset demo). */
export function resetAssistant(): void {
  parked.clear();
  inflight.clear();
  keys.clear();
  log = [];
}

function settingsOf(a: InvokeArgs): Ai {
  return (a.settings ?? {}) as Ai;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms * pace));

/** How long the simulated model takes, as a factor (tests set 0). */
let pace = 1;

export function setAssistantPace(factor: number): void {
  pace = factor;
}

function planFor(handleId: string, sql: string): PlanText {
  try {
    const res = sqliteHandlers.query_run!({
      handleId,
      sql: `EXPLAIN QUERY PLAN ${sql.trim().replace(/;\s*$/, "")}`,
    }) as QueryResult;
    const names = res.columns.map((c) => c.name);
    return {
      label: "EXPLAIN · plan only, nothing was executed",
      lines: res.rows.map((r) =>
        names
          .map((n, i) => [n, r[i]] as const)
          .filter(([, v]) => v !== null && v !== undefined)
          .map(([n, v]) => `${n}=${String(v)}`)
          .join(" "),
      ),
    };
  } catch (err) {
    const msg =
      err && typeof err === "object" && "message" in err ? String(err.message) : String(err);
    return { unavailable: msg };
  }
}

function rowSample(handleId: string, name: string, n: number): RowSample {
  const q = (sql: string) => sqliteHandlers.query_run!({ handleId, sql }) as QueryResult;
  const quoted = handleId === HANDLE.mysql ? `\`${name}\`` : `"${name}"`;
  const total = q(`SELECT COUNT(*) FROM ${quoted}`).rows[0]?.[0];
  return {
    table: name,
    total: typeof total === "number" ? total : null,
    rows: q(`SELECT * FROM ${quoted} LIMIT ${n}`).rows,
  };
}

function prepare(a: InvokeArgs) {
  const req = (a.request ?? {}) as {
    handleId: string;
    schema: string;
    kind: AiKind;
    scope?: string[];
    request?: string;
    sql?: string;
    prevSql?: string | null;
    error?: string;
    rowData?: boolean;
    focus?: string[];
    connectionId?: string;
  };
  const s = settingsOf(a);
  const ws = workspaceOf(req.handleId, req.connectionId);
  gate(s, ws.production, ws.connectionId);
  const wantsRows = !!req.rowData && req.kind === "ask";
  if (wantsRows && ws.production)
    fail("invalid", "Row data is never sent from a production workspace.");
  const lang = languageOf(req.handleId);
  if (lang !== "sql" && (req.kind === "plan" || req.kind === "index")) {
    fail("invalid", "That question is only available in SQL workspaces.");
  }
  if (wantsRows && lang === "consul")
    fail("invalid", "Consul values are never sent to the assistant.");
  if (wantsRows && lang === "minio")
    fail("invalid", "File contents are never sent to the assistant.");
  if (wantsRows && lang === "redis")
    fail("invalid", "Redis values are never sent to the assistant.");

  const schema = snapshot(req.handleId, req.schema);
  const focused = focusScope(schema, req.focus ?? []);
  const scope = focused.length ? focused : (req.scope ?? []);
  const inScope = scoped(schema, scope);
  const n = Math.min(50, Math.max(1, Number(s.aiSample) || 5));
  const rows = wantsRows
    ? rowTablesFor(inScope, [req.request ?? "", req.sql ?? "", req.prevSql ?? ""]).map((t) =>
        lang === "sql"
          ? rowSample(req.handleId, t, n)
          : { table: t, total: null, rows: [] as unknown[][] },
      )
    : null;
  const plan =
    req.kind === "plan" || req.kind === "index" ? planFor(req.handleId, req.sql ?? "") : null;
  const built = buildPrompt(req.kind, schema, {
    lang,
    engine: dialectOf(req.handleId),
    scope,
    request: req.request ?? "",
    sql: req.sql ?? "",
    prevSql: req.prevSql ?? null,
    error: req.error ?? "",
    comments: s.aiComments !== false,
    sampleN: n,
    rows,
    plan,
  });
  const id = `p${++seq}-${Date.now().toString(36)}`;
  parked.set(id, {
    kind: req.kind,
    text: built.text,
    tokens: built.tokens,
    rows: built.rowTables.length > 0,
    ws,
    reply: {
      kind: req.kind,
      lang,
      tables: inScope,
      request: req.request ?? "",
      sql: req.sql ?? "",
      prevSql: req.prevSql ?? null,
      error: req.error ?? "",
      plan,
    },
  });
  return { id, ...built };
}

async function send(a: InvokeArgs): Promise<void> {
  const id = String(a.id);
  const p = parked.get(id);
  if (!p) fail("notFound", "That prompt is no longer waiting; send it again.");
  parked.delete(id);
  const s = settingsOf(a);
  const sink = (e: StreamEvent) =>
    (a.onEvent as { onmessage?: (e: StreamEvent) => void })?.onmessage?.(e);
  gate(s, p.ws.production, p.ws.connectionId);
  if (p.rows && p.ws.production)
    fail("invalid", "Row data is never sent from a production workspace.");
  const d = dest(s);
  if (!d.ready) {
    sink({
      event: "error",
      kind: "setup",
      message: "The model endpoint isn't fully set up, so nothing was sent.",
    });
    return;
  }
  if (d.kind !== "ollama" && d.keyAccount && !keys.has(d.keyAccount) && !d.custom) {
    sink({ event: "error", kind: "setup", message: "No API key is saved, so nothing was sent." });
    return;
  }
  // An unreachable host never received the prompt: nothing to log.
  if (!reachable(d)) {
    await sleep(600);
    sink({ event: "error", kind: "unreachable", message: unreachableMsg(d) });
    return;
  }
  appendLog(s, { kind: p.kind, tokens: p.tokens, host: d.host, rows: p.rows, text: p.text });

  const flag = { cancelled: false };
  inflight.set(id, flag);
  const t0 = performance.now();
  try {
    // The model "reads" the prompt before its first token.
    await sleep(350 + Math.random() * 250);
    for (const tok of tokensOf(replyFor(p.reply))) {
      if (flag.cancelled) {
        sink({ event: "cancelled" });
        return;
      }
      sink({ event: "token", text: tok });
      await sleep(20 + Math.random() * 20);
    }
    sink({ event: "done", ms: Math.round(performance.now() - t0) });
  } finally {
    inflight.delete(id);
  }
}

export const assistantHandlers: HandlerTable = {
  assistant_describe: (a) => describeAi(settingsOf(a), a.production === true, a.connectionId),
  assistant_schema: (a) =>
    snapshot(String(a.handleId), String(a.schema ?? "")).tables.map((t) => ({
      name: t.name,
      columns: t.columns.map((c) => c.name),
      indexes: t.indexes.filter((i) => !i.primary).map((i) => i.name),
    })),
  assistant_prepare: prepare,
  assistant_send: send,
  assistant_cancel: (a) => {
    const f = inflight.get(String(a.id));
    if (f) f.cancelled = true;
  },
  assistant_discard: (a) => {
    parked.delete(String(a.id));
  },
  assistant_models: async (a): Promise<ModelsReport> => {
    const s = settingsOf(a);
    offGate(s, a.connectionId);
    const d = dest(s);
    const base =
      s.aiProvider === "key"
        ? s.aiVendor === "openai"
          ? s.aiKeyUrl
          : "https://api.anthropic.com/v1"
        : s.aiRuntime === "custom"
          ? s.aiCustomUrl
          : s.aiRuntime === "lmstudio"
            ? s.aiLmUrl
            : s.aiOllamaUrl;
    if (!hostOf(base).ok) {
      return {
        reachable: false,
        models: [],
        error: { kind: "failed", message: "That isn't a full URL." },
      };
    }
    if (d.kind === "anthropic" && !keys.has("anthropic")) {
      return {
        reachable: false,
        models: [],
        error: { kind: "auth", message: "No API key is saved." },
      };
    }
    if (!reachable(d)) {
      await sleep(400);
      return {
        reachable: false,
        models: [],
        error: { kind: "unreachable", message: unreachableMsg(d) },
      };
    }
    return { reachable: true, models: modelsOf(d), error: null };
  },
  assistant_test: async (a): Promise<TestReport> => {
    const s = settingsOf(a);
    offGate(s, a.connectionId);
    const d = dest(s);
    if (!d.ready) {
      return {
        ok: false,
        ms: 0,
        error: { kind: "failed", message: "The endpoint isn't fully set up." },
      };
    }
    if (s.aiProvider === "key" && d.keyAccount && !keys.has(d.keyAccount)) {
      return { ok: false, ms: 0, error: { kind: "auth", message: "No API key is saved." } };
    }
    const ms = Math.round((d.local ? 180 : 320) + Math.random() * 160);
    await sleep(ms);
    if (!reachable(d)) {
      return { ok: false, ms, error: { kind: "unreachable", message: unreachableMsg(d) } };
    }
    if (s.aiProvider !== "key") {
      appendLog(s, {
        kind: "test",
        tokens: 8,
        host: d.host,
        rows: false,
        text: "Reply with the single word: ok",
      });
    }
    return { ok: true, ms, error: null };
  },
  assistant_key_info: (a) => keyInfo(checkAccount(a.account)),
  assistant_key_set: (a) => {
    const account = checkAccount(a.account);
    const key = String(a.key ?? "").trim();
    if (!key) fail("invalid", "The key is empty.");
    keys.set(account, key);
    return keyInfo(account);
  },
  assistant_key_remove: (a) => {
    const account = checkAccount(a.account);
    keys.delete(account);
    return keyInfo(account);
  },
  assistant_log_read: (a) => {
    const limit = Number(a.limit) || 50;
    return { total: log.length, entries: [...log].reverse().slice(0, limit) };
  },
  assistant_log_clear: () => {
    log = [];
  },
};
