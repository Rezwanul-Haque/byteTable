// The search a data view sends, and the same request as a curl command. One
// place builds it, so "Show query" shows exactly what is sent. Pure.

import type { FieldInfo, JsonObject } from "./api";
import { sortKey } from "./fields";

/** Rows per page, as in the SQL data view. */
export const PAGE_SIZES = [50, 100, 300, 1000] as const;
/** `from + size` cannot go past this (`index.max_result_window`). */
export const WINDOW = 10_000;

export interface Sort {
  /** The field's own path, without `.keyword`. */
  path: string;
  dir: "asc" | "desc";
}

export function searchBody(
  query: JsonObject | null,
  sort: Sort | null,
  from: number,
  size: number,
  fields: readonly FieldInfo[],
  /** An alias or a data stream: some index behind it may not have the field. */
  several: boolean,
): JsonObject {
  const f = sort && fields.find((x) => x.path === sort.path);
  return {
    ...(query ? { query } : {}),
    from,
    // The last page stops at the window rather than being refused.
    size: Math.min(size, WINDOW - from),
    ...(sort && f
      ? {
          sort: [
            {
              [sortKey(f)]: {
                order: sort.dir,
                ...(several ? { unmapped_type: sortKey(f) === f.path ? f.type : "keyword" } : {}),
              },
            },
          ],
        }
      : {}),
    // What an edit needs to be refused when the document changed since.
    version: true,
    seq_no_primary_term: true,
    track_total_hits: true,
  };
}

export const searchPath = (name: string, skipClosed: boolean): string =>
  "/" + encodeURIComponent(name) + "/_search" + (skipClosed ? "?ignore_unavailable=true" : "");

export type SignIn = "apiKey" | "basic" | "none";

/** A request as a curl command. The key or password is left out, by a variable. */
export function curl(
  baseUrl: string,
  signIn: SignIn,
  method: string,
  path: string,
  body?: JsonObject,
): string {
  const quoted = (s: string) => "'" + s.replace(/'/g, "'\\''") + "'";
  const auth =
    signIn === "apiKey"
      ? ' -H "Authorization: ApiKey $ES_API_KEY"'
      : signIn === "basic"
        ? ' -u "$ES_USER:$ES_PASSWORD"'
        : "";
  return (
    "curl -X " +
    method +
    " " +
    quoted(baseUrl + path) +
    auth +
    (body ? " -H 'Content-Type: application/json' -d " + quoted(JSON.stringify(body)) : "")
  );
}
