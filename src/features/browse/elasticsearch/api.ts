// Typed invoke() wrappers for the Elasticsearch slice's Tauri commands, plus
// the TS mirrors of the Rust wire types in
// `src-tauri/src/shared/ports/index_store.rs` and
// `src-tauri/src/features/index_store`. Field names are camelCase per the serde
// attributes on the Rust side.
//
// Three things to know before using these:
//
// 1. **A failure carries Elasticsearch's own words**, as `<type>: <reason>`.
//    `splitError` takes them apart for display.
// 2. **A missing privilege throws `unsupported`.** The reason names the
//    privilege. Every other refusal is `database` or `notFound`.
// 3. **Never send a merged document.** JavaScript rounds integers past 2^53, so
//    an edit is sent as the fields that changed (`changes`) and a document
//    written as JSON as its text; the backend puts them together.

import { invoke } from "@tauri-apps/api/core";

import { isAppErrorPayload } from "../../../shared/api/error";

/** True when a call failed because the sign-in may not make it. */
export function isDenied(error: unknown): boolean {
  return isAppErrorPayload(error) && error.kind === "unsupported";
}

/** Elasticsearch's error type apart from its reason. `type` is empty for a
 *  message ByteTable wrote itself. */
export function splitError(message: string): { type: string; reason: string } {
  const m = /^(?:Not found: )?([a-z][a-z0-9_]*_(?:exception|error)): ([\s\S]*)$/.exec(message);
  return m ? { type: m[1]!, reason: m[2]! } : { type: "", reason: message };
}

// -- Overview -----------------------------------------------------------------

export type Health = "green" | "yellow" | "red";

export interface ClusterInfo {
  name: string;
  version: string;
  lucene: string;
  /** `https://host:9200`. Carries no secret. */
  baseUrl: string;
}

export interface ClusterHealth {
  status: Health;
  nodes: number;
  dataNodes: number;
  activePrimaryShards: number;
  activeShards: number;
  unassignedShards: number;
}

/** Statistics are null when the sign-in may not read them. */
export interface IndexInfo {
  name: string;
  open: boolean;
  health: Health | null;
  docs: number | null;
  bytes: number | null;
  primaries: number | null;
  replicas: number | null;
  /** Epoch milliseconds. */
  created: number | null;
  hidden: boolean;
  system: boolean;
  /** The data stream this is a backing index of. */
  stream: string | null;
}

export interface StreamInfo {
  name: string;
  timestamp: string;
  /** Oldest first; the last one takes new documents. */
  indices: string[];
  template: string | null;
  policy: string | null;
  retention: string | null;
  hidden: boolean;
  system: boolean;
}

export interface AliasInfo {
  name: string;
  /** Indices or data streams. */
  targets: { name: string; write: boolean }[];
}

export interface Overview {
  cluster: ClusterInfo;
  health: ClusterHealth | null;
  indices: IndexInfo[];
  streams: StreamInfo[];
  aliases: AliasInfo[];
}

// -- Mapping ------------------------------------------------------------------

export interface FieldInfo {
  path: string;
  type: string;
  /** There is an exact copy at `<path>.keyword`. */
  keyword: boolean;
  /** Text fields only. */
  analyzer: string | null;
  /** The nested list this field is inside. */
  nested: string | null;
  /** Holds objects, not a value. */
  group: boolean;
  /** Can be sorted on, itself or through its keyword copy. */
  sortable: boolean;
}

// -- Search -------------------------------------------------------------------

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

export interface Guard {
  seqNo: number;
  primaryTerm: number;
}

export interface Hit {
  index: string;
  id: string;
  routing: string | null;
  version: number | null;
  seqNo: number | null;
  primaryTerm: number | null;
  score: number | null;
  source: JsonObject;
}

export interface SearchPage {
  hits: Hit[];
  total: number;
  /** `total` is a lower bound. */
  atLeast: boolean;
  tookMs: number;
  /** Some shards could not answer, so the hits are not all there is. */
  failure: { failed: number; total: number; reason: string } | null;
}

export interface TimeBucket {
  /** Start of the slice, epoch milliseconds. */
  t: number;
  count: number;
}

// -- Shards, nodes, templates, settings -----------------------------------------

export interface ShardInfo {
  index: string;
  shard: number;
  primary: boolean;
  state: string;
  docs: number | null;
  bytes: number | null;
  node: string | null;
}

export interface ShardMap {
  shards: ShardInfo[];
  /** Why the first unassigned shard has no node. */
  reason: string | null;
}

export interface NodeInfo {
  name: string;
  ip: string;
  roles: string[];
  master: boolean;
  heapPercent: number | null;
  diskPercent: number | null;
  cpuPercent: number | null;
  uptime: string;
  shards: number | null;
}

export interface TemplateInfo {
  name: string;
  patterns: string[];
  dataStream: boolean;
  priority: number | null;
  policy: string | null;
  /** Shipped with Elasticsearch or a tool, not made by the user. */
  managed: boolean;
}

export interface IndexSettings {
  replicas: number;
  /** `1s` when the index sets none; `-1` is off. */
  refreshInterval: string;
  readOnly: boolean;
}

// -- Documents ------------------------------------------------------------------

/** One document to save: the fields that changed (null removes one), or the
 *  whole document as JSON text. Without a guard it is a new document, and an id
 *  that is taken is refused. */
export interface DocSave {
  index: string;
  id?: string;
  routing?: string;
  guard?: Guard;
  content: { text: string } | { changes: JsonObject };
}

export interface DocRef {
  index: string;
  id: string;
  routing?: string;
  guard?: Guard;
}

export interface SaveOutcome {
  written: { index: string; id: string; version: number; created: boolean } | null;
  /** Elasticsearch's own words. */
  error: string | null;
  /** The refusal was a missing privilege. */
  denied: boolean;
}

export interface DeleteOutcome {
  /** Null when the document is gone. */
  error: string | null;
  denied: boolean;
}

export interface DocText {
  text: string;
  version: number | null;
  guard: Guard | null;
}

export interface ConsoleRequest {
  method: string;
  path: string;
  body?: string;
}

export interface ConsoleResponse {
  status: number;
  /** JSON, or a string for the aligned text of `_cat`. */
  body: Json;
}

// -- Calls ----------------------------------------------------------------------

export const esOverview = (handleId: string) => invoke<Overview>("es_overview", { handleId });

export const esMapping = (handleId: string, name: string) =>
  invoke<FieldInfo[]>("es_mapping", { handleId, name });

/** `skipClosed` leaves out closed indices behind an alias. */
export const esSearch = (handleId: string, name: string, body: JsonObject, skipClosed: boolean) =>
  invoke<SearchPage>("es_search", { handleId, name, body, skipClosed });

export const esTimeBounds = (
  handleId: string,
  name: string,
  query: JsonObject | null,
  field: string,
  skipClosed: boolean,
) =>
  invoke<{ from: number; to: number } | null>("es_time_bounds", {
    handleId,
    name,
    query,
    field,
    skipClosed,
  });

export const esHistogram = (
  handleId: string,
  name: string,
  query: JsonObject | null,
  field: string,
  interval: string,
  skipClosed: boolean,
) => invoke<TimeBucket[]>("es_histogram", { handleId, name, query, field, interval, skipClosed });

export const esShards = (handleId: string, name: string) =>
  invoke<ShardMap>("es_shards", { handleId, name });

export const esNodes = (handleId: string) => invoke<NodeInfo[]>("es_nodes", { handleId });

export const esTemplates = (handleId: string) =>
  invoke<TemplateInfo[]>("es_templates", { handleId });

export const esSettings = (handleId: string, index: string) =>
  invoke<IndexSettings>("es_settings", { handleId, index });

/** One document as text, as it is now and not as of the last refresh. */
export const esDocument = (handleId: string, index: string, id: string, routing: string | null) =>
  invoke<DocText>("es_document", { handleId, index, id, routing });

export const esSaveDocs = (handleId: string, docs: DocSave[]) =>
  invoke<SaveOutcome[]>("es_save_docs", { handleId, docs });

export const esDeleteDocs = (handleId: string, docs: DocRef[]) =>
  invoke<DeleteOutcome[]>("es_delete_docs", { handleId, docs });

export const esCreateIndex = (
  handleId: string,
  name: string,
  primaries: number,
  replicas: number,
) => invoke<void>("es_create_index", { handleId, name, primaries, replicas });

export const esDeleteIndex = (handleId: string, name: string) =>
  invoke<void>("es_delete_index", { handleId, name });

export const esDeleteStream = (handleId: string, name: string) =>
  invoke<void>("es_delete_stream", { handleId, name });

export const esSetOpen = (handleId: string, index: string, open: boolean) =>
  invoke<void>("es_set_open", { handleId, index, open });

export const esPutSettings = (handleId: string, index: string, patch: Partial<IndexSettings>) =>
  invoke<void>("es_put_settings", { handleId, index, patch });

export const esPutFields = (handleId: string, index: string, properties: JsonObject) =>
  invoke<void>("es_put_fields", { handleId, index, properties });

export const esSetAlias = (handleId: string, index: string, alias: string, on: boolean) =>
  invoke<void>("es_set_alias", { handleId, index, alias, on });

export const esRequest = (handleId: string, request: ConsoleRequest) =>
  invoke<ConsoleResponse>("es_request", { handleId, request });
