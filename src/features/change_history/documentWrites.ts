// DynamoDB and MongoDB writes through the change history (when recording).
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
  type Source,
} from "./api";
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
