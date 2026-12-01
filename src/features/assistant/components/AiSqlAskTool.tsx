// The Ask button for the SQL workspace's tab bar — first of its tools, as the
// NoSQL workspaces have theirs (AiAskTool). The SQL assistant belongs to a
// query tab (its drawer reads and writes that tab's editor), so this acts on
// the ACTIVE query tab:
//
// - its drawer open → close it;
// - the assistant off → AI settings, as everywhere;
// - otherwise → the same request the palette sends: the active query tab opens
//   its drawer, or a fresh query tab is opened to take it (a grid, the map or
//   no tab at all has no editor to ask about).
//
// ⌘I in a query tab still toggles the same drawer.

import { useT } from "../../../shared/i18n/useT";
import { Icon } from "../../../shared/ui/Icon";
import type { Workspace } from "../../workspaces/types";
import { useAssistant } from "../hooks/useAssistant";
import { openAiSettings } from "../openSettings";
import { useAssistantStore } from "../state";
import "./Assistant.css";

export function AiSqlAskTool({
  workspace,
  activeSqlTabId,
  onOpenSqlTab,
}: {
  workspace: Workspace;
  /** The active tab's id when it is a query tab, else null. */
  activeSqlTabId: string | null;
  /** Open a fresh query tab (it picks up the pending request). */
  onOpenSqlTab: () => void;
}) {
  const t = useT();
  const { state } = useAssistant({
    id: workspace.saved.id,
    env: workspace.saved.env,
    name: workspace.saved.name,
  });
  const open = useAssistantStore((s) => (activeSqlTabId ? !!s.open[activeSqlTabId] : false));
  const setOpen = useAssistantStore((s) => s.setOpen);
  const requestOpen = useAssistantStore((s) => s.requestOpen);

  const onClick = () => {
    if (open && activeSqlTabId) {
      setOpen(activeSqlTabId, false);
      return;
    }
    if (state === "off") {
      openAiSettings();
      return;
    }
    requestOpen("ask");
    if (!activeSqlTabId) onOpenSqlTab();
  };

  return (
    <button
      type="button"
      className={
        "tabbar-tool" + (open ? " active" : "") + (state === "locked" ? " ai-tool-locked" : "")
      }
      aria-pressed={open}
      onClick={onClick}
      title={
        state === "on"
          ? t("ai.ask.btnTitle")
          : state === "locked"
            ? t("ai.ask.btnLocked")
            : t("ai.ask.btnOff")
      }
    >
      <Icon name={state === "locked" ? "lock" : "auto_awesome"} size={15} /> {t("ai.ask.btn")}
    </button>
  );
}
