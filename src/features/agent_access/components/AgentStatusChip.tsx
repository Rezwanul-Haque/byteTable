// Status bar: whether agents can use this connection, and at what level
// (ADR-0055). "agents off" opens Settings; a level opens the activity tab.
// While a change an agent proposed waits for an answer here, the chip turns
// amber and brings the approval dialog back.

import { useEffect } from "react";

import { useT } from "../../../shared/i18n/useT";
import type { Engine, Env } from "../../../shared/types";
import { useBtCmd } from "../../../shared/ui/btCmd";
import { Icon } from "../../../shared/ui/Icon";
import { useSettingsStore } from "../../settings/state";
import { useWorkspacesStore } from "../../workspaces/state";
import { effectiveLevel, LEVEL_LABEL } from "../levels";
import { useAgentAccessStore } from "../state";
// `.status-btn` lives with the processes list.
import "../../processes/components/ProcessList.css";
import "./AgentAccess.css";

export function AgentStatusChip({
  connection,
  inTab = false,
}: {
  connection: { id: string; env: Env; engine: Engine; readOnly?: boolean };
  /** The workspace has an activity tab (SQL). Elsewhere it opens a dialog. */
  inTab?: boolean;
}) {
  const t = useT();
  const mcpOn = useSettingsStore((s) => s.settings.mcpOn);
  const mcpWrites = useSettingsStore((s) => s.settings.mcpWrites);
  const openSettings = useSettingsStore((s) => s.openSettings);
  const stored = useAgentAccessStore((s) => s.levels[connection.id]);
  const loadLevels = useAgentAccessStore((s) => s.loadLevels);
  const openAgentsTab = useWorkspacesStore((s) => s.openAgentsTab);
  const waiting = useAgentAccessStore(
    (s) => s.pending.filter((p) => p.connectionId === connection.id).length,
  );
  const showPending = useAgentAccessStore((s) => s.showPending);
  const openActivity = useAgentAccessStore((s) => s.openActivity);
  // View → Agent Activity and the palette. With a tab, the shell answers.
  useBtCmd("agents", () => {
    if (!inTab) openActivity(connection.id);
  });

  useEffect(() => {
    void loadLevels();
  }, [loadLevels, connection.id]);

  if (!mcpOn) {
    return (
      <button
        type="button"
        className="status-btn"
        title={t("agents.chip.offHint")}
        onClick={() => openSettings("agents")}
      >
        <Icon name="smart_toy" size={13} /> {t("agents.chip.off")}
      </button>
    );
  }
  if (waiting > 0 && mcpWrites) {
    return (
      <button
        type="button"
        className="status-btn agt-chip-waiting"
        title={t("agents.chip.waitingHint")}
        onClick={showPending}
      >
        <Icon name="pending_actions" size={13} /> {t("agents.chip.waiting", { count: waiting })}
      </button>
    );
  }
  const level = effectiveLevel(
    stored,
    connection.env,
    connection.engine,
    { mcpOn, mcpWrites },
    connection.readOnly,
  );
  const shared = level !== "off";
  return (
    <button
      type="button"
      className={"status-btn" + (shared ? " agt-chip-on" : "")}
      title={t(shared ? "agents.chip.sharedHint" : "agents.chip.notSharedHint")}
      onClick={() => (inTab ? openAgentsTab() : openActivity(connection.id))}
    >
      <Icon name="smart_toy" size={13} />{" "}
      {t("agents.chip", { level: t(LEVEL_LABEL[level]).toLowerCase() })}
    </button>
  );
}
