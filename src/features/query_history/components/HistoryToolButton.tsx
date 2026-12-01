// The tab-bar History button of the NoSQL workspaces: icon-only, right after
// the shell button — the place the SQL tab bar gives its own. Toggles the
// workspace's run-history drawer and stays lit while it is open.

import { useT } from "../../../shared/i18n/useT";
import { Icon } from "../../../shared/ui/Icon";
import { useHistoryDrawerStore } from "../state";

export function HistoryToolButton({
  workspaceId,
  className = "tabbar-tool tabbar-tool-icon",
}: {
  workspaceId: string;
  /** The host tab bar's tool class (DynamoDB's bar has its own). */
  className?: string;
}) {
  const t = useT();
  const open = useHistoryDrawerStore((s) => !!s.open[workspaceId]);
  const toggle = useHistoryDrawerStore((s) => s.toggle);
  return (
    <button
      type="button"
      className={className + (open ? " active" : "")}
      title={t("menu.query.history")}
      aria-label={t("menu.query.history")}
      aria-pressed={open}
      onClick={() => toggle(workspaceId)}
    >
      <Icon name="history" size={15} />
    </button>
  );
}
