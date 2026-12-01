// Run-history entries from the Mongo aggregation tab: what the drawer shows
// for a pipeline run, and what it needs to reopen the pipeline.

import type { HistoryEntry } from "../../workspaces/types";
import type { Stage } from "./pipeline";

/** Restores an aggregation tab: the database, collection, and the stage rail
 *  as the user had it (bodies as typed, not compiled). */
export interface MongoPipelinePayload {
  db: string;
  coll: string;
  stages: Stage[];
}

/** The drawer's line for a pipeline run — the call as mongosh would write it. */
export function pipelineHistoryText(coll: string, pipeline: unknown[]): string {
  return "db." + coll + ".aggregate(" + JSON.stringify(pipeline) + ")";
}

/** The payload of a `mongo-pipeline` entry, or null when it is missing or not
 *  the expected shape (an entry whose payload was dropped for size). */
export function pipelinePayloadOf(entry: HistoryEntry): MongoPipelinePayload | null {
  const p = entry.payload as Partial<MongoPipelinePayload> | undefined;
  if (!p || typeof p.db !== "string" || typeof p.coll !== "string" || !Array.isArray(p.stages)) {
    return null;
  }
  const stages = p.stages.filter(
    (s): s is Stage =>
      !!s && typeof (s as Stage).op === "string" && typeof (s as Stage).body === "string",
  );
  return { db: p.db, coll: p.coll, stages };
}
