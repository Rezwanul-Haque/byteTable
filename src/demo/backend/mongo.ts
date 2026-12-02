// In-memory MongoDB backend for the /v2 demo.
//
// Serves the `mongo_*` commands from `src/features/browse/mongo/api.ts` over
// collections loaded from `src/demo/fixtures/mongo.json` (generated from
// `test-fixtures/seed/mongo.js`). `mingo` supplies query, projection, sort and
// aggregation semantics.
//
// Wire format matches the Rust adapter (`src-tauri/src/engines/mongo/value.rs`):
// an ObjectId is `{ $oid }`, an ISODate is `{ $date: <rfc3339> }`. Internally a
// `$date` tag is held as a JS `Date` so range filters and date operators work,
// and a `$oid` tag as a marked string (`OID_MARK + hex`) — mingo would read a
// `{ $oid }` object inside a filter as an unknown operator, while a string
// compares, sorts and `$lookup`s by value. Everything is converted back to the
// tagged shape on the way out.

import { Aggregator, Query } from "mingo";

import type {
  AggregateResult,
  CollectionDescriptor,
  DeleteResult,
  ExplainResult,
  FindRequest,
  FindResult,
  IndexInfo,
  InsertManyResult,
  MongoDoc,
  SchemaField,
  WriteResult,
} from "../../features/browse/mongo/api";
import type { OpenResult } from "../../features/connections/api";
import fixture from "../fixtures/mongo.json";
import { HANDLE, desktopOnly, fail, type HandlerTable, type InvokeArgs } from "./types";

interface FixtureCollection {
  docs: MongoDoc[];
  indexes: IndexInfo[];
  validator?: unknown;
}

interface Collection {
  docs: MongoDoc[];
  indexes: IndexInfo[];
  validator?: unknown;
}

type Databases = Map<string, Map<string, Collection>>;

const SERVER_VERSION = "MongoDB 7.0.14";

/** Prefix marking an internal string as an ObjectId (never valid user text). */
const OID_MARK = "\u0000oid:";

let databases: Databases = load();

function load(): Databases {
  const out: Databases = new Map();
  const raw = fixture as unknown as Record<string, Record<string, FixtureCollection>>;
  for (const [dbName, colls] of Object.entries(raw)) {
    const m = new Map<string, Collection>();
    for (const [name, c] of Object.entries(colls)) {
      m.set(name, {
        docs: c.docs.map((d) => fromWire(d) as MongoDoc),
        indexes: structuredClone(c.indexes),
        validator: c.validator === undefined ? undefined : structuredClone(c.validator),
      });
    }
    out.set(dbName, m);
  }
  return out;
}

/** Restore every database to the fixture state. */
export function resetMongo(): void {
  databases = load();
}

// --- tagged JSON ⇄ internal values -----------------------------------------

function isTag(value: object, tag: string): boolean {
  const keys = Object.keys(value);
  return (
    keys.length === 1 &&
    keys[0] === tag &&
    typeof (value as Record<string, unknown>)[tag] === "string"
  );
}

/** Tagged wire JSON → internal (`$date` → Date). Also used on filters/pipelines. */
export function fromWire(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(fromWire);
  if (value && typeof value === "object" && !(value instanceof Date)) {
    if (isTag(value, "$date")) {
      const d = new Date((value as { $date: string }).$date);
      if (!Number.isNaN(d.getTime())) return d;
    }
    if (isTag(value, "$oid")) return OID_MARK + (value as { $oid: string }).$oid;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = fromWire(v);
    return out;
  }
  return value;
}

/** Internal → tagged wire JSON (Date → `$date`), always a fresh copy. */
export function toWire(value: unknown): unknown {
  if (value instanceof Date) return { $date: value.toISOString() };
  if (typeof value === "string" && value.startsWith(OID_MARK))
    return { $oid: value.slice(OID_MARK.length) };
  if (Array.isArray(value)) return value.map(toWire);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = toWire(v);
    return out;
  }
  // Mirror serde_json: a non-finite double serializes as null.
  if (typeof value === "number" && !Number.isFinite(value)) return null;
  return value;
}

// --- lookup helpers --------------------------------------------------------

function str(args: InvokeArgs, key: string): string {
  const v = args[key];
  if (typeof v !== "string") fail("invalid", `missing argument '${key}'`);
  return v;
}

function checkHandle(args: InvokeArgs): void {
  if (args.handleId !== HANDLE.mongo) fail("notFound", "connection handle not found");
}

function database(args: InvokeArgs): Map<string, Collection> {
  checkHandle(args);
  const name = str(args, "db");
  const db = databases.get(name);
  if (!db) fail("notFound", `database '${name}' not found`);
  return db;
}

/** An existing collection; an unknown name reads as empty, like MongoDB. */
function collection(args: InvokeArgs): Collection {
  const db = database(args);
  return db.get(str(args, "coll")) ?? { docs: [], indexes: [] };
}

/** The collection to write into, created implicitly on first write. */
function writableCollection(args: InvokeArgs): Collection {
  const db = database(args);
  const name = str(args, "coll");
  let c = db.get(name);
  if (!c) {
    c = { docs: [], indexes: [{ name: "_id_", keys: { _id: 1 } }] };
    db.set(name, c);
  }
  return c;
}

function asObject(value: unknown, what: string): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value))
    fail("invalid", `${what} must be an object`);
  return fromWire(value) as Record<string, unknown>;
}

function runQuery(filter: Record<string, unknown>): Query {
  try {
    return new Query(filter);
  } catch (e) {
    fail("database", `Find failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

function sameId(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Rust `choose_index`: first index whose leading key is a top-level filter key. */
function chooseIndex(indexes: IndexInfo[], filter: Record<string, unknown>): string | undefined {
  const keys = Object.keys(filter).filter((k) => !k.startsWith("$"));
  if (keys.length === 0) return undefined;
  return indexes.find((ix) => {
    const lead = Object.keys(ix.keys)[0];
    return lead !== undefined && keys.includes(lead);
  })?.name;
}

function elapsed(started: number): number {
  return Math.round((performance.now() - started) * 1000) / 1000 + 0.4;
}

function newObjectId(): string {
  const ts = Math.floor(Date.now() / 1000)
    .toString(16)
    .padStart(8, "0");
  let rest = "";
  for (let i = 0; i < 16; i++) rest += Math.floor(Math.random() * 16).toString(16);
  return OID_MARK + ts + rest;
}

function bytesOf(doc: MongoDoc): number {
  return JSON.stringify(toWire(doc)).length;
}

// --- schema inference (mirrors `infer_schema_rows` in reader.rs) -----------

function bsonType(v: unknown): string {
  if (v === null || v === undefined) return "null";
  if (v instanceof Date) return "date";
  if (typeof v === "boolean") return "bool";
  if (typeof v === "number") return Number.isInteger(v) ? "int" : "double";
  if (typeof v === "string") return v.startsWith(OID_MARK) ? "objectId" : "string";
  if (Array.isArray(v)) return "array";
  return "object";
}

export function inferSchema(docs: MongoDoc[]): SchemaField[] {
  const order: string[] = [];
  const table = new Map<string, { types: Map<string, number>; present: number }>();

  const walk = (obj: Record<string, unknown>, prefix: string) => {
    for (const [k, v] of Object.entries(obj)) {
      const path = prefix ? `${prefix}.${k}` : k;
      let entry = table.get(path);
      if (!entry) {
        entry = { types: new Map(), present: 0 };
        table.set(path, entry);
        order.push(path);
      }
      entry.present += 1;
      const t = bsonType(v);
      entry.types.set(t, (entry.types.get(t) ?? 0) + 1);
      if (t === "object") walk(v as Record<string, unknown>, path);
      else if (Array.isArray(v) && v[0] && typeof v[0] === "object" && bsonType(v[0]) === "object")
        walk(v[0] as Record<string, unknown>, `${path}[]`);
    }
  };
  for (const d of docs) walk(d, "");

  const n = Math.max(docs.length, 1);
  return order.map((path) => {
    const { types, present } = table.get(path)!;
    const list = [...types.entries()].sort((a, b) => b[1] - a[1]).map(([t]) => t);
    const depth = (path.match(/\./g)?.length ?? 0) + (path.match(/\[\]/g)?.length ?? 0);
    return { path, types: list, presence: Math.round((present / n) * 100), depth };
  });
}

// --- explain ---------------------------------------------------------------

function explain(
  db: string,
  coll: string,
  c: Collection,
  filter: Record<string, unknown>,
  nReturned: number,
): ExplainResult {
  const indexName = chooseIndex(c.indexes, filter);
  const total = c.docs.length;
  const docsExamined = indexName ? nReturned : total;
  const keysExamined = indexName ? nReturned : 0;
  const leaf = indexName
    ? {
        stage: "IXSCAN",
        indexName,
        keyPattern: c.indexes.find((i) => i.name === indexName)?.keys ?? {},
        direction: "forward",
      }
    : { stage: "COLLSCAN", direction: "forward", filter: toWire(filter) };
  const plan = indexName ? { stage: "FETCH", inputStage: leaf } : leaf;
  return {
    namespace: `${db}.${coll}`,
    stage: leaf.stage,
    indexName,
    nReturned,
    docsExamined,
    keysExamined,
    totalDocs: total,
    ratio: nReturned / Math.max(docsExamined, 1),
    ms: 0,
    plan,
  };
}

function runPipeline(db: Map<string, Collection>, c: Collection, pipeline: unknown): MongoDoc[] {
  if (!Array.isArray(pipeline)) fail("invalid", "pipeline must be an array");
  const stages = fromWire(pipeline) as Record<string, unknown>[];
  for (const s of stages) {
    const op = Object.keys(s)[0];
    if (op === "$out" || op === "$merge") desktopOnly(`The ${op} stage`);
  }
  try {
    // `$lookup` / `$unionWith` name sibling collections of the same database.
    return new Aggregator(stages, {
      collectionResolver: (name: string) => db.get(name)?.docs ?? [],
    }).run(c.docs) as MongoDoc[];
  } catch (e) {
    fail("database", `Aggregate failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

function leadingMatch(pipeline: unknown): Record<string, unknown> {
  if (!Array.isArray(pipeline)) return {};
  const first = pipeline[0] as Record<string, unknown> | undefined;
  const m = first?.$match;
  return m && typeof m === "object" ? (fromWire(m) as Record<string, unknown>) : {};
}

// --- open result -----------------------------------------------------------

/** What `connection_open` returns for the demo's MongoDB connection. */
export function mongoOpenResult(readOnly: boolean): OpenResult {
  return {
    handleId: HANDLE.mongo,
    engineInfo: { engine: "mongodb", serverVersion: SERVER_VERSION },
    kind: "mongo",
    schemas: [],
    readOnly,
  };
}

// --- handlers --------------------------------------------------------------

export const mongoHandlers = {
  mongo_list_databases(args): string[] {
    checkHandle(args);
    return [...databases.keys()];
  },

  mongo_list_collections(args): CollectionDescriptor[] {
    const db = database(args);
    return [...db.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, c]) => {
        const total = c.docs.reduce((s, d) => s + bytesOf(d), 0);
        const out: CollectionDescriptor = {
          name,
          count: c.docs.length,
          indexes: structuredClone(c.indexes),
          storageBytes: Math.max(4096, Math.ceil(total / 4096) * 4096),
          avgDocBytes: c.docs.length ? Math.round(total / c.docs.length) : 0,
        };
        if (c.validator !== undefined) out.validator = structuredClone(c.validator);
        return out;
      });
  },

  mongo_find(args): FindResult {
    const started = performance.now();
    const c = collection(args);
    const req = (args.request ?? {}) as FindRequest;
    const filter = asObject(req.filter, "filter");
    const query = runQuery(filter);
    const matched = c.docs.filter((d) => query.test(d)).length;
    const projection = req.projection ? asObject(req.projection, "projection") : undefined;
    let cursor;
    try {
      cursor = query.find(
        c.docs,
        projection && Object.keys(projection).length ? projection : undefined,
      );
      if (req.sort) cursor = cursor.sort(asObject(req.sort, "sort") as Record<string, 1 | -1>);
      if (req.skip && req.skip > 0) cursor = cursor.skip(req.skip);
      if (req.limit !== undefined && req.limit !== null) cursor = cursor.limit(req.limit);
    } catch (e) {
      fail("database", `Find failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    const docs = (cursor.all() as MongoDoc[]).map((d) => toWire(d) as MongoDoc);
    const usedIndex = chooseIndex(c.indexes, filter);
    const result: FindResult = { docs, matched, returned: docs.length, ms: elapsed(started) };
    if (usedIndex) result.usedIndex = usedIndex;
    return result;
  },

  mongo_count(args): number {
    const c = collection(args);
    const query = runQuery(asObject(args.filter, "filter"));
    return c.docs.filter((d) => query.test(d)).length;
  },

  mongo_aggregate(args): AggregateResult {
    const started = performance.now();
    const c = collection(args);
    const docs = runPipeline(database(args), c, args.pipeline).map((d) => toWire(d) as MongoDoc);
    const stages = (args.pipeline as Record<string, unknown>[])
      .map((s) => (s && typeof s === "object" ? Object.keys(s)[0] : undefined))
      .filter((s): s is string => s !== undefined);
    return { docs, returned: docs.length, ms: elapsed(started), stages };
  },

  mongo_explain(args): ExplainResult {
    const c = collection(args);
    const filter = asObject(args.filter, "filter");
    const query = runQuery(filter);
    const n = c.docs.filter((d) => query.test(d)).length;
    return explain(str(args, "db"), str(args, "coll"), c, filter, n);
  },

  mongo_explain_aggregate(args): ExplainResult {
    const c = collection(args);
    const filter = leadingMatch(args.pipeline);
    const query = runQuery(filter);
    const n = c.docs.filter((d) => query.test(d)).length;
    return explain(str(args, "db"), str(args, "coll"), c, filter, n);
  },

  mongo_infer_schema(args): SchemaField[] {
    return inferSchema(collection(args).docs.slice(0, 200));
  },

  mongo_list_indexes(args): IndexInfo[] {
    return structuredClone(collection(args).indexes);
  },

  mongo_insert_one(args): unknown {
    const c = writableCollection(args);
    const doc = asObject(args.doc, "document") as MongoDoc;
    if (doc._id === undefined) doc._id = newObjectId();
    if (c.docs.some((d) => sameId(d._id, doc._id)))
      fail("database", "E11000 duplicate key error collection: _id_ dup key");
    c.docs.push(doc);
    return toWire(doc._id);
  },

  mongo_insert_many(args): InsertManyResult {
    const c = writableCollection(args);
    if (!Array.isArray(args.docs)) fail("invalid", "docs must be an array");
    let inserted = 0;
    for (const raw of args.docs as unknown[]) {
      const doc = asObject(raw, "document") as MongoDoc;
      if (doc._id === undefined) doc._id = newObjectId();
      if (c.docs.some((d) => sameId(d._id, doc._id))) continue;
      c.docs.push(doc);
      inserted += 1;
    }
    return { inserted };
  },

  mongo_replace_one(args): WriteResult {
    const c = writableCollection(args);
    const id = fromWire(args.id);
    const idx = c.docs.findIndex((d) => sameId(d._id, id));
    if (idx < 0) return { matched: 0, modified: 0 };
    const doc = asObject(args.doc, "document") as MongoDoc;
    // replaceOne keeps the original _id; the replacement may omit it.
    const rest: MongoDoc = { ...doc };
    delete rest._id;
    const next: MongoDoc = { _id: c.docs[idx]!._id, ...rest };
    const modified = JSON.stringify(toWire(next)) === JSON.stringify(toWire(c.docs[idx])) ? 0 : 1;
    c.docs[idx] = next;
    return { matched: 1, modified };
  },

  mongo_delete_one(args): DeleteResult {
    const c = writableCollection(args);
    const id = fromWire(args.id);
    const idx = c.docs.findIndex((d) => sameId(d._id, id));
    if (idx < 0) return { deleted: 0 };
    c.docs.splice(idx, 1);
    return { deleted: 1 };
  },

  mongo_delete_many(args): DeleteResult {
    const c = writableCollection(args);
    if (!Array.isArray(args.ids)) fail("invalid", "ids must be an array");
    const ids = (args.ids as unknown[]).map(fromWire);
    const before = c.docs.length;
    c.docs = c.docs.filter((d) => !ids.some((id) => sameId(d._id, id)));
    return { deleted: before - c.docs.length };
  },

  mongo_create_collection: () => desktopOnly("Creating collections"),
  mongo_create_index: () => desktopOnly("Creating indexes"),
  mongo_drop_collection: () => desktopOnly("Dropping collections"),
  mongo_drop_database: () => desktopOnly("Dropping databases"),
  mongo_empty_database: () => desktopOnly("Emptying databases"),
  mongo_truncate_collection: () => desktopOnly("Truncating collections"),
  mongo_set_validator: () => desktopOnly("Editing validators"),
} satisfies HandlerTable;
