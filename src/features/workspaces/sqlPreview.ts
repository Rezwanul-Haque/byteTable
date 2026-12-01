// SQL preview strings for the compact places that quote a query back at the
// user: the drawer rows (saved queries / history) and the failed-statement card
// in the SQL tab. Full multi-line, syntax-highlighted, but bounded — a 4000-line
// buffer must not blow up a 76px-tall list row.

import { highlightSql } from "../browse/shared/highlightSql";

/** Cap on the SQL shown in a preview (full multi-line, but bounded). */
const PREVIEW_MAX = 240;

/** Truncate (with ellipsis) to the preview cap, unhighlighted — for text that
 *  is not SQL (a Redis command, a mongosh call), which the SQL highlighter
 *  would colour wrongly. Rendered as a text node, so no escaping is needed. */
export function previewText(text: string): string {
  return text.length > PREVIEW_MAX ? text.slice(0, PREVIEW_MAX) + "…" : text;
}

/** Truncate (with ellipsis) then syntax-highlight SQL for a preview. */
export function previewHtml(sql: string): string {
  return highlightSql(previewText(sql));
}
