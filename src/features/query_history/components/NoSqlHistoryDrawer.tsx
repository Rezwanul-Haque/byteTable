// The run-history drawer for the NoSQL workspaces (Mongo, DynamoDB, Cassandra,
// Redis, Typesense). The same drawer, list and cap as the SQL workspace's —
// only where a clicked entry lands differs, which the host decides: a shell
// entry goes back on the docked shell's prompt, a tab entry reopens its tab.
// Loading never runs anything.
//
// Claims Query ▸ History (`query-history`) for its workspace; the open state
// lives in `useHistoryDrawerStore`, shared with the tab bar's
// HistoryToolButton. Mount it inside the workspace's
// `.tab-content`, the drawer's positioning context.

import { useT } from "../../../shared/i18n/useT";
import { useBtCmd } from "../../../shared/ui/btCmd";
import { usePanelStore, shellLabel } from "../../console/state";
import { HistoryDrawer } from "../../workspaces/components/QueryDrawers";
import { sourceOf } from "../../workspaces/history";
import type { HistoryEntry, Workspace } from "../../workspaces/types";
import { useHistoryDrawerStore } from "../state";

export function NoSqlHistoryDrawer({
  workspace,
  onLoadTab,
}: {
  workspace: Workspace;
  /**
   * Reopen a query-tab entry (any source but `shell`). Returns false when it
   * cannot (no usable payload), and the entry's text goes to the shell
   * instead. Absent for a workspace whose only query surface is its shell
   * (Redis).
   */
  onLoadTab?: (entry: HistoryEntry) => boolean;
}) {
  const t = useT();
  const open = useHistoryDrawerStore((s) => !!s.open[workspace.id]);
  const toggle = useHistoryDrawerStore((s) => s.toggle);
  const closeDrawer = useHistoryDrawerStore((s) => s.close);
  const close = () => closeDrawer(workspace.id);
  const injectInput = usePanelStore((s) => s.injectInput);
  useBtCmd("query-history", () => toggle(workspace.id));

  const load = (entry: HistoryEntry) => {
    close();
    if (sourceOf(entry) !== "shell" && onLoadTab?.(entry)) return;
    // Opens the docked shell if it is closed and puts the text on its prompt.
    injectInput(workspace.id, shellLabel(workspace.saved.engine), entry.text);
  };

  return (
    <HistoryDrawer
      open={open}
      history={workspace.ui.history ?? []}
      onClose={close}
      onLoad={load}
      subtitle={t("qhist.nosqlSub")}
    />
  );
}
