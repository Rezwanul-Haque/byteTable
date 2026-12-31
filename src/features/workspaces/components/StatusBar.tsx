// Status bar — ported from the prototype's workspace.jsx `StatusBar`
// (spec §3.10). 28px strip across the bottom of the workspace grid:
// workspace color chip · name · env tag · server version · tunnel lock (when
// tunneled) · "schema: x" · spacer · context info (active tab rows/timing) ·
// "UTF-8".
//
// The prototype's "mock engine" tag is intentionally dropped (README
// fidelity note / spec §3.10). Tunnel lock is omitted for SQLite (never
// tunneled) and until ConnectionParams carries tunnel fields (M12) — the
// same deferral the sidebar documents.
//
// Context info reads the active tab's result meta from the Task-3 seam
// (tabMeta store): the grid reports totalRows + elapsedMs per fetch; until
// then it shows "— rows".

import { connectionIsTunneled, connectionUser, tunnelTitle } from "../../connections/api";
import { ResourceMeter } from "../../app_metrics/components/ResourceMeter";
import { EnvTag } from "../../../shared/ui/EnvTag";
import { ReadOnlyTag } from "../../../shared/ui/ReadOnlyTag";
import { BuiltByCredit } from "../../../shared/ui/BuiltByCredit";
import { Icon } from "../../../shared/ui/Icon";
import { useT } from "../../../shared/i18n/useT";
import { rowCountLabel, useTabMetaStore } from "../tabMeta";
import { useWorkspacesStore } from "../state";
import type { Workspace } from "../types";
import { homeSchema, isDataFileWorkspace } from "../types";
import { HistoryStatusChip } from "../../change_history/components/HistoryStatusChip";
import { MaskStatusChip } from "../../masking/components/MaskSwitches";
import { AgentStatusChip } from "../../agent_access/components/AgentStatusChip";
import { AiStatusChip } from "../../assistant/components/AiStatusChip";
import { isAssistantEngine } from "../../assistant/logic";
import "../../processes/components/ProcessList.css";
import "./StatusBar.css";

export function StatusBar({ workspace }: { workspace: Workspace }) {
  const t = useT();
  const openProcessesTab = useWorkspacesStore((state) => state.openProcessesTab);
  const tabs = workspace.ui.tabs ?? [];
  const activeTabId = workspace.ui.activeTabId ?? null;
  const activeTab = tabs.find((t) => t.id === activeTabId) ?? null;

  // Narrow selector: only the active tab's meta.
  const activeMeta = useTabMetaStore((state) =>
    activeTabId ? state.meta[activeTabId] : undefined,
  );

  const schemaName =
    activeTab?.kind === "table" || activeTab?.kind === "map"
      ? activeTab.schema
      : (workspace.ui.schemaName ?? homeSchema(workspace) ?? "main");

  // Context info: a table tab shows "N rows" (+ timing once the grid
  // reports it). Other tab kinds (sql/map placeholders this milestone) show
  // nothing.
  // The login this workspace was opened with. Absent for SQLite / DynamoDB and
  // for connections saved with a blank user, in which case no chip is shown at
  // all — so the chip's presence always means something.
  const user = connectionUser(workspace.saved.params);

  let context: string | null = null;
  if (activeTab?.kind === "table") {
    context = rowCountLabel(activeMeta);
    if (activeMeta?.elapsedMs !== undefined) {
      context += " · " + activeMeta.elapsedMs + " ms";
    }
  }

  return (
    <div className="statusbar" role="status">
      <span className="ws-chip" style={{ background: workspace.color }} />
      <span className="status-strong">{workspace.name}</span>
      <EnvTag env={workspace.saved.env} />
      {/* The persistent reminder: whatever tab you are on, the strip says
          whether this session can write. Sub-workspaces inherit the flag with
          the connection, so they badge themselves too. */}
      {workspace.readOnly ? <ReadOnlyTag /> : null}
      <span className="status-dim">{workspace.info.serverVersion}</span>
      {/* Tunnel lock (M12 Task 3): shown when the connection routes through an
          SSH bastion. SQLite never tunnels. */}
      {connectionIsTunneled(workspace.saved.params) ? (
        <span className="status-dim status-tunnel" title={tunnelTitle(workspace.saved.params)}>
          <Icon name="vpn_lock" size={13} style={{ color: "var(--accent)" }} />
        </span>
      ) : null}
      <span className="status-dim">{t("ws.status.schema", { schema: schemaName })}</span>
      {user ? (
        <span className="status-dim" title={t("ws.status.connectedAs", { user })}>
          {t("ws.status.user", { user })}
        </span>
      ) : null}
      <div style={{ flex: 1 }} />
      {context ? <span className="status-dim">{context}</span> : null}
      {isAssistantEngine(workspace.info.engine) ? (
        <AiStatusChip
          conn={{ id: workspace.saved.id, env: workspace.saved.env, name: workspace.saved.name }}
        />
      ) : null}
      {workspace.kind === "sql" && !isDataFileWorkspace(workspace) ? (
        <HistoryStatusChip connectionId={workspace.saved.id} />
      ) : null}
      {/* Agent access (ADR-0055): whether outside AI agents can use this
          connection. Saved connections only — a file opened ad hoc has no
          entry agents could name. */}
      {workspace.kind === "sql" && !isDataFileWorkspace(workspace) ? (
        <AgentStatusChip connection={workspace.saved} inTab />
      ) : null}
      {/* Data masking (M49): the switch, in every SQL workspace. */}
      {workspace.kind === "sql" ? <MaskStatusChip /> : null}
      <button
        type="button"
        className="status-btn"
        title={t("menu.view.processes")}
        onClick={() => openProcessesTab(schemaName)}
      >
        <Icon name="monitor_heart" size={13} /> {t("ws.status.processes")}
      </button>
      <ResourceMeter />
      <BuiltByCredit className="status-dim" />
      <span className="status-dim">UTF-8</span>
    </div>
  );
}
