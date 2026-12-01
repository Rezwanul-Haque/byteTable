// The right-hand drawers of a NoSQL workspace (MongoDB, DynamoDB, Cassandra,
// Redis, Typesense): query history, saved queries and the snippet library —
// the SQL workspace's three, sharing one slot as they do there. Each host mounts
// this once, inside its `.tab-content` (the drawers' positioning context), and
// says where a query lands; nothing here runs anything.
//
// - History: a shell entry goes back on the docked shell's prompt, a tab entry
//   reopens its tab (`onLoadTab`). Any entry can be kept as a saved query.
// - Saved queries: only this workspace's language is listed. A query loads
//   into the host's editor tab when it has one (`onLoadText`, Cassandra's CQL
//   tab), else onto the shell's prompt. "New" writes one from scratch.
// - Snippets: inserted at the caret of the editor on screen (a CQL tab, a
//   notebook cell) with live tab stops; with none on screen, onto the shell's
//   prompt as plain text.
//
// Claims Query ▸ History / Saved queries / Snippet library for the workspace;
// the open drawer lives in `useQueryPanelStore`, shared with the tab-bar
// QueryPanelButtons.

import { useState } from "react";

import { useT } from "../../../shared/i18n/useT";
import { insertSnippetIntoActiveEditor } from "../../../shared/ui/activeCodeEditor";
import { useBtCmd } from "../../../shared/ui/btCmd";
import { useToast } from "../../../shared/ui/toastContext";
import { usePanelStore, shellLabel } from "../../console/state";
import { cellLangFor } from "../../notebooks/nosqlCells";
import { SaveQueryModal } from "../../saved_queries/components/SaveQueryModal";
import type { Snippet } from "../../snippets/api";
import { SnippetsDrawer } from "../../snippets/components/SnippetsDrawer";
import { snippetPlainText } from "../../snippets/plainText";
import { HistoryDrawer, SavedQueriesDrawer } from "../../workspaces/components/QueryDrawers";
import { sourceOf } from "../../workspaces/history";
import type { HistoryEntry, Workspace } from "../../workspaces/types";
import { useQueryPanelStore } from "../state";

export function NoSqlQueryDrawers({
  workspace,
  onLoadTab,
  onLoadText,
}: {
  workspace: Workspace;
  /**
   * Reopen a query-tab history entry (any source but `shell`). Returns false
   * when it cannot (no usable payload), and the entry's text goes to the shell
   * instead. Absent for a workspace whose only query surface is its shell.
   */
  onLoadTab?: (entry: HistoryEntry) => boolean;
  /** Open a saved query's text in the host's editor tab (Cassandra's CQL tab).
   *  Absent: it goes onto the shell's prompt. */
  onLoadText?: (text: string) => void;
}) {
  const t = useT();
  const toast = useToast();
  const lang = cellLangFor(workspace.info.engine) ?? "sql";
  const panel = useQueryPanelStore((s) => s.open[workspace.id] ?? null);
  const toggle = useQueryPanelStore((s) => s.toggle);
  const closePanel = useQueryPanelStore((s) => s.close);
  const close = () => closePanel(workspace.id);
  const injectInput = usePanelStore((s) => s.injectInput);
  const toShell = (text: string) =>
    injectInput(workspace.id, shellLabel(workspace.saved.engine), text);
  // The save dialog, with the text it starts from ("" for New).
  const [saving, setSaving] = useState<string | null>(null);

  useBtCmd("query-history", () => toggle(workspace.id, "history"));
  useBtCmd("saved-queries", () => toggle(workspace.id, "saved"));
  useBtCmd("snippets", () => toggle(workspace.id, "snippets"));

  const loadHistory = (entry: HistoryEntry) => {
    close();
    if (sourceOf(entry) !== "shell" && onLoadTab?.(entry)) return;
    // Opens the docked shell if it is closed and puts the text on its prompt.
    toShell(entry.text);
  };

  const loadSaved = (text: string) => {
    close();
    if (onLoadText) onLoadText(text);
    else toShell(text);
  };

  const insertSnippet = (snippet: Snippet) => {
    // Into the editor on screen, tab stops and all; the drawer stays open, as a
    // snippet is often one of several. With none on screen (the hidden tabs
    // these workspaces keep mounted do not count), onto the shell's prompt.
    if (!insertSnippetIntoActiveEditor(snippet.body, { visibleOnly: true })) {
      close();
      toShell(snippetPlainText(snippet.body));
    }
    toast(t("ws.snip.inserted", { name: snippet.name }), "ok");
  };

  return (
    <>
      <HistoryDrawer
        open={panel === "history"}
        history={workspace.ui.history ?? []}
        onClose={close}
        onLoad={loadHistory}
        onSave={(entry) => setSaving(entry.text)}
        subtitle={t("qhist.nosqlSub")}
      />
      <SavedQueriesDrawer
        open={panel === "saved"}
        connectionId={workspace.saved.id}
        lang={lang}
        onClose={close}
        onLoad={(q) => loadSaved(q.sql)}
        onNew={() => setSaving("")}
      />
      <SnippetsDrawer
        open={panel === "snippets"}
        engine={workspace.info.engine}
        onClose={close}
        onInsert={insertSnippet}
      />
      {saving !== null ? (
        <SaveQueryModal
          workspace={workspace}
          lang={lang}
          initialText={saving}
          onClose={() => setSaving(null)}
        />
      ) : null}
    </>
  );
}
