// DynamoDB, MongoDB, Cassandra, Redis, Typesense, Consul and Elasticsearch writes
// through the change history (when recording).
//
// The same contract as `recordIfOn` for SQL: each helper writes through the
// recorder when the handle's workspace records, refreshes the history views,
// and resolves to `{ recorded }`; it resolves to null when the workspace does
// NOT record, and the caller makes its usual write. So a call site reads:
//
//   if (!(await dynamoPutIfOn(handleId, table, items, "grid"))) {
//     await dynamoPutItem(handleId, table, item);
//   }

import {
  historyDynamoDelete,
  historyDynamoNote,
  historyDynamoPut,
  historyMongoDelete,
  historyMongoInsert,
  historyMongoReplace,
  historyCassandraDelete,
  historyCassandraInsert,
  historyCassandraUpdate,
  historyConsulEdit,
  historyElasticsearchDelete,
  historyElasticsearchSave,
  historyNote,
  historyRedisEdit,
  historyTypesenseDelete,
  historyTypesenseUpsert,
  type CassRowMap,
  type CassRowUpdate,
  type ConsulEdit,
  type ElasticSaved,
  type KvEdit,
  type Source,
} from "./api";
import type { DeleteOutcome, DocRef, DocSave } from "../browse/elasticsearch/api";
import { currentLimits, recordingOn, workspaceForHandle } from "./recording";
import { useHistoryStore } from "./state";

/** The recording workspace's saved connection id, or null when not recording. */
async function recording(handleId: string): Promise<string | null> {
  const ws = workspaceForHandle(handleId);
  return ws && (await recordingOn(ws)) ? ws.saved.id : null;
}

function done(entry: string | null): { recorded: boolean } {
  if (entry) useHistoryStore.getState().bump();
  return { recorded: entry !== null };
}

/** DynamoDB: write whole items (grid save, drawer save, import). */
export async function dynamoPutIfOn(
  handleId: string,
  table: string,
  items: unknown[],
  source: Source,
): Promise<{ recorded: boolean } | null> {
  const conn = await recording(handleId);
  if (!conn) return null;
  return done(await historyDynamoPut(handleId, conn, table, items, source, currentLimits()));
}

/** DynamoDB: delete items by key (drawer delete, "delete selected"). */
export async function dynamoDeleteIfOn(
  handleId: string,
  table: string,
  keys: unknown[],
  source: Source,
): Promise<{ recorded: boolean } | null> {
  const conn = await recording(handleId);
  if (!conn) return null;
  return done(await historyDynamoDelete(handleId, conn, table, keys, source, currentLimits()));
}

/** DynamoDB: list a PartiQL write that already ran (it cannot be undone).
 *  Fire-and-forget: the statement ran either way. */
export async function dynamoNoteIfOn(handleId: string, statement: string): Promise<void> {
  const conn = await recording(handleId);
  if (!conn) return;
  try {
    done(await historyDynamoNote(conn, statement, currentLimits()));
  } catch {
    // The history is bookkeeping: a failure to list it must not fail the run.
  }
}

/** MongoDB: insert documents (new document, import). */
export async function mongoInsertIfOn(
  handleId: string,
  db: string,
  coll: string,
  docs: unknown[],
  source: Source,
): Promise<{ recorded: boolean } | null> {
  const conn = await recording(handleId);
  if (!conn) return null;
  return done(await historyMongoInsert(handleId, conn, db, coll, docs, source, currentLimits()));
}

/** MongoDB: replace a document by `_id` (document editor Save). */
export async function mongoReplaceIfOn(
  handleId: string,
  db: string,
  coll: string,
  id: unknown,
  doc: unknown,
): Promise<{ recorded: boolean } | null> {
  const conn = await recording(handleId);
  if (!conn) return null;
  return done(await historyMongoReplace(handleId, conn, db, coll, id, doc, currentLimits()));
}

/** MongoDB: delete documents by `_id` (single delete, "delete selected"). */
export async function mongoDeleteIfOn(
  handleId: string,
  db: string,
  coll: string,
  ids: unknown[],
  source: Source,
): Promise<{ recorded: boolean } | null> {
  const conn = await recording(handleId);
  if (!conn) return null;
  return done(await historyMongoDelete(handleId, conn, db, coll, ids, source, currentLimits()));
}

/** Any engine: list a write typed in a shell or query tab (it cannot be
 *  undone). Fire-and-forget: the write ran either way. */
export async function noteIfOn(handleId: string, statement: string): Promise<void> {
  const conn = await recording(handleId);
  if (!conn) return;
  try {
    done(await historyNote(conn, statement, currentLimits()));
  } catch {
    // The history is bookkeeping: a failure to list it must not fail the run.
  }
}

/** Cassandra: insert whole rows (new row, import). */
export async function cassInsertIfOn(
  handleId: string,
  keyspace: string,
  table: string,
  rows: CassRowMap[],
  source: Source,
): Promise<{ recorded: boolean } | null> {
  const conn = await recording(handleId);
  if (!conn) return null;
  return done(
    await historyCassandraInsert(handleId, conn, keyspace, table, rows, source, currentLimits()),
  );
}

/** Cassandra: update rows' columns — a grid Save's staged edits (one entry)
 *  or the row editor's Save. */
export async function cassUpdateIfOn(
  handleId: string,
  keyspace: string,
  table: string,
  updates: CassRowUpdate[],
  source: Source,
): Promise<{ recorded: boolean } | null> {
  const conn = await recording(handleId);
  if (!conn) return null;
  return done(
    await historyCassandraUpdate(handleId, conn, keyspace, table, updates, source, currentLimits()),
  );
}

/** Cassandra: delete rows by full primary key. */
export async function cassDeleteIfOn(
  handleId: string,
  keyspace: string,
  table: string,
  keys: CassRowMap[],
  source: Source,
): Promise<{ recorded: boolean } | null> {
  const conn = await recording(handleId);
  if (!conn) return null;
  return done(
    await historyCassandraDelete(handleId, conn, keyspace, table, keys, source, currentLimits()),
  );
}

/**
 * Redis: run one key-viewer edit through the history. Resolves to the
 * command's own reply (what the plain wrapper would have returned), or null
 * when not recording — the caller then runs its plain wrapper.
 */
export async function redisEditIfOn(
  handleId: string,
  db: number,
  edit: KvEdit,
): Promise<{ result: unknown } | null> {
  const conn = await recording(handleId);
  if (!conn) return null;
  const out = await historyRedisEdit(handleId, conn, db, edit, currentLimits());
  done(out.entry);
  return { result: out.result };
}

/**
 * Consul: run one key-value action through the history. Resolves to the
 * action's own result (what the plain wrapper would have returned), or null
 * when not recording — the caller then runs its plain wrapper.
 */
export async function consulEditIfOn(
  handleId: string,
  dc: string | undefined,
  edit: ConsulEdit,
): Promise<{ result: unknown } | null> {
  const conn = await recording(handleId);
  if (!conn) return null;
  const out = await historyConsulEdit(handleId, conn, dc, edit, currentLimits());
  done(out.entry);
  return { result: out.result };
}

/** Typesense: upsert documents (drawer Save, import). */
export async function tsUpsertIfOn(
  handleId: string,
  collection: string,
  docs: unknown[],
  source: Source,
): Promise<{ recorded: boolean } | null> {
  const conn = await recording(handleId);
  if (!conn) return null;
  return done(
    await historyTypesenseUpsert(handleId, conn, collection, docs, source, currentLimits()),
  );
}

/** Typesense: delete documents by id. */
export async function tsDeleteIfOn(
  handleId: string,
  collection: string,
  ids: string[],
  source: Source,
): Promise<{ recorded: boolean } | null> {
  const conn = await recording(handleId);
  if (!conn) return null;
  return done(
    await historyTypesenseDelete(handleId, conn, collection, ids, source, currentLimits()),
  );
}

/** Elasticsearch: save documents (the save bar, the JSON editor). Each one's
 *  outcome comes back: a refused document does not hold back the rest. */
export async function esSaveIfOn(
  handleId: string,
  docs: DocSave[],
  source: Source,
): Promise<ElasticSaved | null> {
  const conn = await recording(handleId);
  if (!conn) return null;
  const out = await historyElasticsearchSave(handleId, conn, docs, source, currentLimits());
  done(out.entry);
  return out;
}

/** Elasticsearch: delete documents ("delete selected"), as one entry. */
export async function esDeleteIfOn(
  handleId: string,
  docs: DocRef[],
): Promise<{ outcomes: DeleteOutcome[]; entry: string | null } | null> {
  const conn = await recording(handleId);
  if (!conn) return null;
  const out = await historyElasticsearchDelete(handleId, conn, docs, currentLimits());
  done(out.entry);
  return out;
}
