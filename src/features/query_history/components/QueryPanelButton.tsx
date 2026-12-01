// A tab-bar button for one of a NoSQL workspace's right-hand drawers — query
// history, saved queries, the snippet library: icon-only, after the shell
// button, as the SQL tab bar has them. Toggles its drawer and stays lit while
// that drawer is open.

import type { StringKey } from "../../../shared/i18n";
import { useT } from "../../../shared/i18n/useT";
import { Icon } from "../../../shared/ui/Icon";
import { useQueryPanelStore, type QueryPanel } from "../state";

const PANEL: Record<QueryPanel, { icon: string; label: StringKey }> = {
  history: { icon: "history", label: "menu.query.history" },
  saved: { icon: "bookmarks", label: "menu.query.saved" },
  snippets: { icon: "bolt", label: "ws.snip.manage" },
};

export function QueryPanelButton({
  workspaceId,
  panel,
  className = "tabbar-tool tabbar-tool-icon",
}: {
  workspaceId: string;
  panel: QueryPanel;
  /** The host tab bar's tool class (DynamoDB's bar has its own). */
  className?: string;
}) {
  const t = useT();
  const open = useQueryPanelStore((s) => s.open[workspaceId] === panel);
  const toggle = useQueryPanelStore((s) => s.toggle);
  const { icon, label } = PANEL[panel];
  return (
    <button
      type="button"
      className={className + (open ? " active" : "")}
      title={t(label)}
      aria-label={t(label)}
      aria-pressed={open}
      onClick={() => toggle(workspaceId, panel)}
    >
      <Icon name={icon} size={15} />
    </button>
  );
}
