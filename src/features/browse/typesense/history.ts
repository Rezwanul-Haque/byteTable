// Run-history entries from the Typesense search playground. The playground
// searches as you type, so only a SETTLED search is recorded (see
// `SEARCH_SETTLE_MS`); loading one back reopens the collection's search tab
// with the query refilled.

import type { HistoryEntry } from "../../workspaces/types";

/** How long a search's parameters must stay unchanged before it is recorded —
 *  long enough that the keystrokes of one query do not each become an entry. */
export const SEARCH_SETTLE_MS = 2000;

export interface TsSearchPayload {
  coll: string;
  q: string;
}

/**
 * The drawer's line for a search, in the request's own terms:
 * `products ?q=shoe&filter_by=price:<100&sort_by=price:asc`. Relevance sort
 * (the default) is left out.
 */
export function tsSearchText(
  coll: string,
  params: { q: string; filterBy?: string; sortBy?: string },
): string {
  let text = coll + " ?q=" + params.q;
  if (params.filterBy) text += "&filter_by=" + params.filterBy;
  if (params.sortBy && params.sortBy !== "_text_match:desc") text += "&sort_by=" + params.sortBy;
  return text;
}

/** Whether a finished search is worth a history entry: it succeeded and asked
 *  for something (the empty `*` browse a fresh tab opens with is not a query). */
export function isRecordableSearch(q: string, failed: boolean): boolean {
  const query = q.trim();
  return !failed && query !== "" && query !== "*";
}

/** The payload of a `ts-search` entry, or null if missing or malformed. */
export function tsSearchPayloadOf(entry: HistoryEntry): TsSearchPayload | null {
  const p = entry.payload as Partial<TsSearchPayload> | undefined;
  if (!p || typeof p.coll !== "string" || !p.coll || typeof p.q !== "string") return null;
  return { coll: p.coll, q: p.q };
}
