// Typed wrappers for the change history (M48) — the `change_history` Rust
// slice. The log lives on this machine only; nothing here sends it anywhere.

import { invoke } from "@tauri-apps/api/core";

import type { CellValue, StatementOutcome } from "../../shared/api/engine";
import type { DeleteOutcome, DocRef, DocSave, SaveOutcome } from "../browse/elasticsearch/api";
import type { Settings } from "../settings/api";

export type Source = "grid" | "statement" | "transaction" | "action" | "agent" | "copy";
export type Cant = "structure" | "large" | "nokey" | "multitable" | "unsupported" | "secret";
export type Kind = "insert" | "update" | "delete";
export type RowState = "ok" | "conflict" | "noop" | "done";
export type Why =
  | "tableGone"
  | "alreadyGone"
  | "changedAfterAdded"
  | "keyExistsAgain"
  | "rowGone"
  | "alreadyEarlier"
  | "changedAgain";

/** An entry without its row values — what the list draws. */
export interface Summary {
  id: string;
  at: number;
  source: Source;
  schemaName: string;
  sql: string;
  verb: string;
  rows: number | null;
  cant?: Cant;
  limit?: number;
  tables: string[];
  inserted: number;
  updated: number;
  deleted: number;
  changes: number;
  undone: number;
}

export interface Change {
  schema: string;
  table: string;
  pk: string[];
  key: CellValue[];
  kind: Kind;
  columns: string[];
  before: CellValue[] | null;
  after: CellValue[] | null;
  cols: string[];
}

export interface HistoryLine {
  what: "undo" | "redo";
  at: number;
  rows: number;
  skipped: number;
}

export interface Entry {
  id: string;
  connectionId: string;
  at: number;
  source: Source;
  schemaName: string;
  sql: string;
  verb: string;
  changes: Change[];
  rows: number | null;
  cant?: Cant;
  limit?: number;
  tables: string[];
  sideEffects: boolean;
  undone: number[];
  history: HistoryLine[];
}

export interface Verdict {
  i: number;
  state: RowState;
  why?: Why;
  now?: { col: string; now: CellValue; was: CellValue }[];
}

export interface CheckView {
  redo: boolean;
  verdicts: Verdict[];
  /** The writes undo would make: SQL statements, or — on DynamoDB / MongoDB —
   *  one line per write (`PutItem …`, `db.orders.replaceOne(…)`). */
  statements: string[];
  sql: string;
  /** Undo applies all of its rows or none. False only on a standalone
   *  MongoDB server: each document is put back on its own. */
  atomic: boolean;
}

export interface ApplyOutcome {
  applied: number;
  skipped: number;
  /** A row changed while the user was reviewing: nothing ran. */
  changed: boolean;
}

export interface Totals {
  entries: number;
  connections: number;
  bytes: number;
}

export interface Limits {
  maxRows: number;
  keepDays: number;
  keepEntries: number;
}

export interface Recorded {
  outcomes: StatementOutcome[];
  entries: string[];
}

export const limitsFrom = (s: Settings): Limits => ({
  maxRows: s.undoMaxRows,
  keepDays: s.undoKeepDays,
  keepEntries: s.undoKeepEntries,
});

/** Run statements and record what they change. `grid` = one transaction. */
export function historyRecord(
  handleId: string,
  connectionId: string,
  statements: string[],
  schema: string,
  source: Source,
  limits: Limits,
): Promise<Recorded> {
  return invoke<Recorded>("history_record", {
    handleId,
    connectionId,
    statements,
    schema,
    source,
    limits,
  });
}

// ---- DynamoDB / MongoDB: write through the recorder --------------------------
// Each resolves to the entry id written, or null when nothing changed.

export function historyDynamoPut(
  handleId: string,
  connectionId: string,
  table: string,
  items: unknown[],
  source: Source,
  limits: Limits,
): Promise<string | null> {
  return invoke("history_dynamo_put", { handleId, connectionId, table, items, source, limits });
}

export function historyDynamoDelete(
  handleId: string,
  connectionId: string,
  table: string,
  keys: unknown[],
  source: Source,
  limits: Limits,
): Promise<string | null> {
  return invoke("history_dynamo_delete", { handleId, connectionId, table, keys, source, limits });
}

/** List a PartiQL write that already ran (not undoable). */
export function historyDynamoNote(
  connectionId: string,
  statement: string,
  limits: Limits,
): Promise<string | null> {
  return invoke("history_dynamo_note", { connectionId, statement, limits });
}

export function historyMongoInsert(
  handleId: string,
  connectionId: string,
  db: string,
  coll: string,
  docs: unknown[],
  source: Source,
  limits: Limits,
): Promise<string | null> {
  return invoke("history_mongo_insert", { handleId, connectionId, db, coll, docs, source, limits });
}

export function historyMongoReplace(
  handleId: string,
  connectionId: string,
  db: string,
  coll: string,
  id: unknown,
  doc: unknown,
  limits: Limits,
): Promise<string | null> {
  return invoke("history_mongo_replace", { handleId, connectionId, db, coll, id, doc, limits });
}

export function historyMongoDelete(
  handleId: string,
  connectionId: string,
  db: string,
  coll: string,
  ids: unknown[],
  source: Source,
  limits: Limits,
): Promise<string | null> {
  return invoke("history_mongo_delete", { handleId, connectionId, db, coll, ids, source, limits });
}

/** List a write typed in a shell or query tab that already ran (any engine;
 *  not undoable). */
export function historyNote(
  connectionId: string,
  statement: string,
  limits: Limits,
): Promise<string | null> {
  return invoke("history_note", { connectionId, statement, limits });
}

/** Cassandra: a row, column → value (a full primary key, or a whole row). */
export type CassRowMap = Record<string, unknown>;

export function historyCassandraInsert(
  handleId: string,
  connectionId: string,
  keyspace: string,
  table: string,
  rows: CassRowMap[],
  source: Source,
  limits: Limits,
): Promise<string | null> {
  return invoke("history_cassandra_insert", {
    handleId,
    connectionId,
    keyspace,
    table,
    rows,
    source,
    limits,
  });
}

/** One row's update: its full primary key and the columns to set. */
export interface CassRowUpdate {
  key: CassRowMap;
  set: CassRowMap;
}

export function historyCassandraUpdate(
  handleId: string,
  connectionId: string,
  keyspace: string,
  table: string,
  updates: CassRowUpdate[],
  source: Source,
  limits: Limits,
): Promise<string | null> {
  return invoke("history_cassandra_update", {
    handleId,
    connectionId,
    keyspace,
    table,
    updates,
    source,
    limits,
  });
}

export function historyCassandraDelete(
  handleId: string,
  connectionId: string,
  keyspace: string,
  table: string,
  keys: CassRowMap[],
  source: Source,
  limits: Limits,
): Promise<string | null> {
  return invoke("history_cassandra_delete", {
    handleId,
    connectionId,
    keyspace,
    table,
    keys,
    source,
    limits,
  });
}

/** One Redis key-viewer edit, as the change history records it. */
export type KvEdit =
  | { op: "setString"; key: string; value: string }
  | { op: "hashSet"; key: string; field: string; value: string }
  | { op: "hashDel"; key: string; field: string }
  | { op: "listSet"; key: string; index: number; value: string }
  | { op: "setAdd"; key: string; member: string }
  | { op: "setRemove"; key: string; member: string }
  | { op: "zsetAdd"; key: string; member: string; score: number }
  | { op: "zsetRemove"; key: string; member: string }
  | { op: "deleteKey"; key: string }
  | { op: "deleteKeys"; keys: string[] }
  | { op: "rename"; key: string; newKey: string }
  | { op: "expire"; key: string; seconds: number }
  | { op: "persist"; key: string }
  | { op: "createKey"; key: string; keyType: string; initial: string | null };

/** The entry (when one was recorded) and the command's own reply. */
export interface KvEditOutcome {
  entry: string | null;
  result: unknown;
}

export function historyRedisEdit(
  handleId: string,
  connectionId: string,
  db: number,
  edit: KvEdit,
  limits: Limits,
): Promise<KvEditOutcome> {
  return invoke("history_redis_edit", { handleId, connectionId, db, edit, limits });
}

/** One Consul key-value action — mirrors Rust's `ConsulEdit`. */
export type ConsulEdit =
  | { op: "put"; key: string; value: string; cas?: number }
  | { op: "delete"; key: string; recurse: boolean }
  | { op: "move"; from: string; to: string; copy: boolean }
  | { op: "import"; items: { key: string; value: string; flags: number }[] };

/** Run one Consul key-value action and record what it changed. `dc` absent
 *  means the agent's own datacenter. */
export function historyConsulEdit(
  handleId: string,
  connectionId: string,
  dc: string | undefined,
  edit: ConsulEdit,
  limits: Limits,
): Promise<KvEditOutcome> {
  return invoke("history_consul_edit", { handleId, connectionId, dc, edit, limits });
}

/** A value ByteTable replaced for one Consul key. */
export interface ConsulEarlier {
  /** The history entry that replaced it. */
  entryId: string;
  /** Milliseconds since the epoch. */
  at: number;
  value: string;
}

/** The values ByteTable replaced for one Consul key, newest first. */
export function historyConsulEarlier(
  connectionId: string,
  dc: string,
  key: string,
): Promise<ConsulEarlier[]> {
  return invoke("history_consul_earlier", { connectionId, dc, key });
}

export function historyTypesenseUpsert(
  handleId: string,
  connectionId: string,
  collection: string,
  docs: unknown[],
  source: Source,
  limits: Limits,
): Promise<string | null> {
  return invoke("history_typesense_upsert", {
    handleId,
    connectionId,
    collection,
    docs,
    source,
    limits,
  });
}

export function historyTypesenseDelete(
  handleId: string,
  connectionId: string,
  collection: string,
  ids: string[],
  source: Source,
  limits: Limits,
): Promise<string | null> {
  return invoke("history_typesense_delete", {
    handleId,
    connectionId,
    collection,
    ids,
    source,
    limits,
  });
}

/** Truncate a table, recording its rows first. */
export function historyTruncate(
  handleId: string,
  connectionId: string,
  schema: string,
  table: string,
  force: boolean,
  limits: Limits,
): Promise<{ affected: number; entry: string | null }> {
  return invoke("history_truncate", { handleId, connectionId, schema, table, force, limits });
}

export function historyList(
  connectionId: string,
  filter?: { table: string; key?: CellValue[] | null } | null,
): Promise<Summary[]> {
  return invoke<Summary[]>("history_list", {
    connectionId,
    table: filter?.table ?? null,
    key: filter?.key ?? null,
  });
}

export function historyGet(id: string): Promise<Entry | null> {
  return invoke<Entry | null>("history_get", { id });
}

export function historyCheck(handleId: string, id: string): Promise<CheckView> {
  return invoke<CheckView>("history_check", { handleId, id });
}

/** Undo (or redo); refused with `changed` if a row moved since `reviewed`. */
export function historyApply(
  handleId: string,
  id: string,
  reviewed: RowState[],
): Promise<ApplyOutcome> {
  return invoke<ApplyOutcome>("history_apply", { handleId, id, reviewed });
}

export function historyClear(connectionId: string | null): Promise<void> {
  return invoke<void>("history_clear", { connectionId });
}

export function historyPrune(limits: Limits): Promise<void> {
  return invoke<void>("history_prune", { limits });
}

export function historyTotals(): Promise<Totals> {
  return invoke<Totals>("history_totals");
}

export function historySetRecording(connectionId: string, on: boolean): Promise<void> {
  return invoke<void>("history_set_recording", { connectionId, on });
}

export function historyRecording(connectionId: string): Promise<boolean> {
  return invoke<boolean>("history_recording", { connectionId });
}

// ---- Elasticsearch --------------------------------------------------------------

export interface ElasticSaved {
  /** How each document ended, in the order sent. */
  outcomes: SaveOutcome[];
  /** The entry written, or null when no document changed. */
  entry: string | null;
}

/** Save documents and record what each replaced. */
export function historyElasticsearchSave(
  handleId: string,
  connectionId: string,
  docs: DocSave[],
  source: Source,
  limits: Limits,
): Promise<ElasticSaved> {
  return invoke("history_elasticsearch_save", { handleId, connectionId, docs, source, limits });
}

/** Delete documents and record them as one entry. */
export function historyElasticsearchDelete(
  handleId: string,
  connectionId: string,
  docs: DocRef[],
  limits: Limits,
): Promise<{ outcomes: DeleteOutcome[]; entry: string | null }> {
  return invoke("history_elasticsearch_delete", { handleId, connectionId, docs, limits });
}
