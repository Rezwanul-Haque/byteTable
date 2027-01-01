// Cassandra workspace shell (M19) — the fifth sibling of WorkspaceShell /
// RedisWorkspace / DynamoWorkspace / MongoWorkspace the App routes to when a
// connection's kind is "cassandra". Same frame (sidebar | tab bar + content |
// status bar). Opens on the Dashboard tab (§19.1). Tab kinds: dashboard / table
// / cql / map; the cqlsh terminal docks as the shared bottom panel (§19.5).
//
// Schema (keyspaces, table descriptors) + cluster status are fetched from the
// backend on mount and on keyspace switch / refresh. No COUNT(*) is ever issued.

import { useCallback, useEffect, useRef, useState } from "react";

import { isAppErrorPayload } from "../../../../shared/api/error";
import { useT } from "../../../../shared/i18n/useT";
import { ENV_COLOR } from "../../../../shared/ui/envColors";
import { ReadOnlyTag } from "../../../../shared/ui/ReadOnlyTag";
import { BuiltByCredit } from "../../../../shared/ui/BuiltByCredit";
import { ResourceMeter } from "../../../app_metrics/components/ResourceMeter";
import { Icon } from "../../../../shared/ui/Icon";
import { useToast } from "../../../../shared/ui/toastContext";
import { useTabMenu } from "../../../../shared/hooks/useTabMenu";
import { connectionDetail } from "../../../connections/api";
import { TerminalPanel } from "../../../console/components/TerminalPanel";
import { shellLabel, usePanelStore } from "../../../console/state";
import { useWorkspacesStore } from "../../../workspaces/state";
import { useScopeWorkspaces } from "../../../workspaces/scopes";
import type { HistoryEntry, Workspace } from "../../../workspaces/types";
import { NoSqlQueryDrawers } from "../../../query_history/components/NoSqlQueryDrawers";
import { SketchBoardTab } from "../../../brainstorm_board/components/SketchBoardTab";
import { useHostedTabs } from "../../../workspaces/hooks/useHostedTabs";
import { SaveQueryModal } from "../../../saved_queries/components/SaveQueryModal";
import { QueryPanelButton } from "../../../query_history/components/QueryPanelButton";
import { cqlKeyspaceOf } from "../history";
import {
  cassClusterStatus,
  cassListKeyspaces,
  cassListTables,
  type ClusterStatus,
  type KeyspaceInfo,
  type TableDescriptor,
} from "../api";
import {
  CassAddIndexModal,
  CassCreateKeyspaceModal,
  CassCreateTableModal,
} from "./CassCreateModals";
import { CassandraDashboard } from "./CassandraDashboard";
import {
  CassDropKeyspaceModal,
  CassDropTableModal,
  CassEmptyKeyspaceModal,
  CassTruncateTableModal,
} from "./CassDropModals";
import { CassExportModal, CassImportModal } from "./CassIoModals";
import { CassandraQueryTab } from "./CassandraQueryTab";
import { CassandraSchemaMap } from "./CassandraSchemaMap";
import { CassandraSidebar } from "./CassandraSidebar";
import { SidebarResizer } from "../../../../shared/ui/SidebarResizer";
import { useAutoRefresh } from "../../../settings/hooks/useAutoRefresh";
import { CassandraTableTab } from "./CassandraTableTab";
import { useCassTabsStore } from "../workspaceTabs";
// Shared chrome the Cassandra slice REUSES (importing the owning components' CSS
// keeps the workspace self-contained in `vite dev` and prod alike).
import { AiAskTool } from "../../../assistant/components/AiAskTool";
import { AgentStatusChip } from "../../../agent_access/components/AgentStatusChip";
import { AiStatusChip } from "../../../assistant/components/AiStatusChip";
import { MaskStatusChip } from "../../../masking/components/MaskSwitches";
import { AiWorkspaceHost } from "../../../assistant/components/AiWorkspaceHost";
import "../../../workspaces/components/WorkspaceContent.css";
import "../../../workspaces/components/Sidebar.css";
import "../../../workspaces/components/TabBar.css";
import "../../../workspaces/components/StatusBar.css";
import "../../../workspaces/components/TableTab.css";
import "../../../workspaces/components/SqlEditorTab.css";
import "../../shared/styles/DataGrid.css";
import "../../shared/styles/StructureView.css";
import "../../shared/styles/dashboard.css";
import "../../../console/components/SqlTerminalTab.css"; // .rcli-* terminal chrome
import "../../../console/components/TerminalPanel.css"; // docked terminal panel chrome
import "../../../export/components/ExportProgressModal.css"; // .export-progress-modal
import "../../../import/components/ImportModal.css"; // import modal chrome
import "../../shared/styles/dynamoShared.css"; // ddb grid family + io-seg labels shared with Dynamo
import "../../shared/styles/mongoShared.css"; // mg-* + IO-modal bits shared with Mongo
import "./Cassandra.css";
import { HistoryStatusChip } from "../../../change_history/components/HistoryStatusChip";
import { useHistoryStore } from "../../../change_history/state";
import { PaletteDialog } from "../../../workspaces/components/PaletteDialog";
import { nosqlCommands } from "../../../workspaces/nosqlPalette";
import { usePalette } from "../../../../shared/hooks/usePalette";

const TAB_ICON: Record<string, string> = {
  dashboard: "monitoring",
  table: "table_chart",
  cql: "code",
  map: "schema",
  board: "draw",
};

export interface CassTab {
  id: string;
  kind: "dashboard" | "table" | "cql" | "map" | "board";
  title: string;
  table?: string;
  mode?: "query" | "structure";
  /** A CQL tab opened from the run history starts with this text. */
  seedText?: string;
}

// Unique per tab, not per module load — see the note in DynamoWorkspace: a
// restarting counter re-issues ids that open tabs still hold.
const nextId = (p: string) => "cs-" + p + "-" + crypto.randomUUID();

export function CassandraWorkspace({ workspace }: { workspace: Workspace }) {
  const t = useT();
  // ⌘K / double-Shift / View → Command Palette.
  const [paletteOpen, setPaletteOpen] = usePalette();
  const closeWorkspace = useWorkspacesStore((state) => state.closeWorkspace);
  const toast = useToast();
  const openPanel = usePanelStore((s) => s.openPanel);
  const togglePanel = usePanelStore((s) => s.togglePanel);
  const termLabel = shellLabel("cassandra");
  const handleId = workspace.handleId;
  const env = workspace.saved.env;
  const envColor = ENV_COLOR[env];
  const detail = connectionDetail(workspace.saved.params);
  const serverVersion = workspace.info.serverVersion;

  // Tabs / active tab / selected keyspace persist per-workspace (survive
  // switching away and back); only dropped when the workspace is closed.
  // Keyspaces / tables / cluster are transient and refetched on mount.
  const ensureTabs = useCassTabsStore((s) => s.ensure);
  const patchTabs = useCassTabsStore((s) => s.patch);
  const tabState = useCassTabsStore((s) => s.byWorkspace[workspace.id]);
  const tabs: CassTab[] = tabState?.tabs ?? [
    { id: "cs-dash", kind: "dashboard", title: t("cass.ws.dashboardTab") },
  ];
  const activeId = tabState?.activeId ?? "cs-dash";
  const ks = tabState?.ks ?? "";

  const peekTabs = () => useCassTabsStore.getState().byWorkspace[workspace.id]?.tabs ?? tabs;
  const setTabs = (next: CassTab[] | ((ts: CassTab[]) => CassTab[])) =>
    patchTabs(workspace.id, { tabs: typeof next === "function" ? next(peekTabs()) : next });
  const setActiveId = (id: string) => patchTabs(workspace.id, { activeId: id });
  const setKs = (k: string) => patchTabs(workspace.id, { ks: k });

  // Notebooks (CQL cells), hosted in the workspace's `ui.tabs` and shown after
  // this workspace's own tabs. They run in the keyspace they were opened on.
  // The CQL tab's ⌘S / Save: the dialog, with the CQL it starts from.
  const [savingCql, setSavingCql] = useState<string | null>(null);

  const hosted = useHostedTabs({
    workspace,
    schema: ks,
    activeId,
    setActiveId,
    onClosed: () => setActiveId(peekTabs()[peekTabs().length - 1]?.id ?? "cs-dash"),
  });

  // M33: keyspace sub-workspaces, the Cassandra counterpart of the SQL shell's
  // schema split.
  const { openedScopes, openScope } = useScopeWorkspaces(workspace);

  const [keyspaces, setKeyspaces] = useState<KeyspaceInfo[]>([]);
  const [tables, setTables] = useState<TableDescriptor[]>([]);
  const [cluster, setCluster] = useState<ClusterStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [createKs, setCreateKs] = useState(false);
  const [createTbl, setCreateTbl] = useState(false);
  const [addIdxTable, setAddIdxTable] = useState<string | null>(null);
  const [truncTblName, setTruncTblName] = useState<string | null>(null);
  // Bumped per table after a truncate: the table tab loads its rows once on
  // mount, so remounting it (via the key below) is what makes the grid show
  // the now-empty table instead of the rows it read before.
  const [reloaded, setReloaded] = useState<Record<string, number>>({});
  // An undo / redo on this connection wrote rows back: open table tabs re-run.
  const [dataVersion, setDataVersion] = useState(0);
  const applied = useHistoryStore((s) => s.applied);
  useEffect(() => {
    if (applied?.connectionId === workspace.saved.id) setDataVersion((v) => v + 1);
    // Keyed on the nonce: each apply refreshes once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [applied?.nonce]);
  const [dropTblName, setDropTblName] = useState<string | null>(null);
  const [dropKsOpen, setDropKsOpen] = useState(false);
  const [emptyKsOpen, setEmptyKsOpen] = useState(false);
  const [exportJob, setExportJob] = useState<{ scope: "table" | "all"; table?: string } | null>(
    null,
  );
  const [importTarget, setImportTarget] = useState<{ table: string | null } | null>(null);

  /**
   * Re-list the keyspace's tables.
   *
   * `silent` is the auto-refresh path: it leaves `loading` / `error` alone and
   * only swaps the data in. Toggling `loading` on a background tick made the
   * dashboard flicker — its "No tables in this keyspace." row is gated on
   * `!loading`, so it blinked out and back every few seconds — and a failed
   * tick would have wiped a good table list to an error screen under the user.
   * A tick that fails keeps the last good data; the manual sync button (and
   * `refresh`) is the loud path that reports problems.
   */
  const loadTables = useCallback(
    async (keyspace: string, opts?: { silent?: boolean }) => {
      const silent = opts?.silent ?? false;
      if (!silent) {
        setLoading(true);
        setError(null);
      }
      try {
        const list = await cassListTables(handleId, keyspace);
        setTables(list);
        // A tick that succeeds clears a stale error from an earlier failure.
        if (silent) setError(null);
      } catch (e) {
        if (silent) return;
        setError(isAppErrorPayload(e) ? e.message : t("cass.ws.listTablesFailed"));
        setTables([]);
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [handleId, t],
  );

  // Initial load: keyspaces → (persisted or default) keyspace → its tables +
  // cluster status. Reuses the persisted keyspace when returning to a workspace
  // so the selected keyspace + tabs are restored rather than reset.
  useEffect(() => {
    ensureTabs(workspace.id);
    let live = true;
    (async () => {
      try {
        const [kss, ring] = await Promise.all([
          cassListKeyspaces(handleId),
          cassClusterStatus(handleId).catch(() => null),
        ]);
        if (!live) return;
        setKeyspaces(kss);
        setCluster(ring);
        const stored = useCassTabsStore.getState().byWorkspace[workspace.id]?.ks ?? "";
        const fromConn =
          workspace.saved.params.engine === "cassandra"
            ? workspace.saved.params.keyspace
            : undefined;
        // M33: a keyspace sub-workspace opens ON its keyspace. `stored` still
        // wins, because the switcher stays enabled inside a sub-workspace and
        // switching must stick — this only decides where a freshly opened (or
        // restored) child lands, exactly like `homeSchema` does for SQL.
        const own = workspace.schema;
        const target =
          stored ||
          (own && kss.some((k) => k.name === own) ? own : "") ||
          (fromConn && kss.some((k) => k.name === fromConn) ? fromConn : kss[0]?.name) ||
          "";
        if (!stored && target) setKs(target);
        if (target) void loadTables(target);
        else setLoading(false);
      } catch (e) {
        if (!live) return;
        setError(isAppErrorPayload(e) ? e.message : t("cass.ws.listKeyspacesFailed"));
        setLoading(false);
      }
    })();
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [handleId, loadTables, workspace.id]);

  // Drop this workspace's persisted tab state when it is CLOSED (not on a mere
  // switch): on unmount, prune only if the workspace is gone from the store.
  useEffect(() => {
    const wsId = workspace.id;
    return () => {
      const stillOpen = useWorkspacesStore.getState().workspaces.some((w) => w.id === wsId);
      if (!stillOpen) useCassTabsStore.getState().prune(wsId);
    };
  }, [workspace.id]);

  const activeTab = tabs.find((t) => t.id === activeId);
  const keyspaceInfo = keyspaces.find((k) => k.name === ks) ?? null;

  const openTable = (name: string) => {
    const ex = tabs.find((t) => t.kind === "table" && t.table === name);
    if (ex) {
      setActiveId(ex.id);
      return;
    }
    const tab: CassTab = {
      id: nextId(name),
      kind: "table",
      table: name,
      title: name,
      mode: "query",
    };
    setTabs((ts) => [...ts, tab]);
    setActiveId(tab.id);
  };
  const openKind = (kind: "dashboard" | "map" | "board", title: string) => {
    const ex = tabs.find((t) => t.kind === kind);
    if (ex) {
      setActiveId(ex.id);
      return;
    }
    const tab: CassTab = { id: nextId(kind), kind, title };
    setTabs((ts) => [...ts, tab]);
    setActiveId(tab.id);
  };
  const openQuery = (seedText?: string) => {
    const n = peekTabs().filter((t) => t.kind === "cql").length + 1;
    const tab: CassTab = {
      id: nextId("cql"),
      kind: "cql",
      title: t("cass.ws.queryTab", { n }),
      ...(seedText !== undefined ? { seedText } : {}),
    };
    setTabs((ts) => [...ts, tab]);
    setActiveId(tab.id);
  };
  const updateTab = (id: string, patch: Partial<CassTab>) =>
    setTabs((ts) => ts.map((t) => (t.id === id ? { ...t, ...patch } : t)));
  const closeTab = (id: string) =>
    setTabs((ts) => {
      const idx = ts.findIndex((t) => t.id === id);
      const next = ts.filter((t) => t.id !== id);
      const fallback = next[Math.max(0, idx - 1)];
      if (id === activeId && fallback) setActiveId(fallback.id);
      return next;
    });

  // A CQL-tab entry from the run history reopens in a new CQL tab, in the
  // keyspace it ran in (switching first, which resets the tabs like any
  // keyspace switch). Loading never runs it.
  const loadHistoryTab = (entry: HistoryEntry): boolean => {
    const target = cqlKeyspaceOf(entry);
    if (target && target !== ks && keyspaces.some((k) => k.name === target)) switchKs(target);
    openQuery(entry.text);
    return true;
  };

  const switchKs = (d: string) => {
    setKs(d);
    setTabs([{ id: "cs-dash", kind: "dashboard", title: t("cass.ws.dashboardTab") }]);
    setActiveId("cs-dash");
    void loadTables(d);
  };
  const refresh = () => {
    const done = Promise.all([
      cassListKeyspaces(handleId)
        .then(setKeyspaces)
        .catch(() => {}),
      ks ? loadTables(ks) : Promise.resolve(),
    ]);
    toast(t("cass.ws.schemaRefreshed"), "ok");
    return done;
  };

  // Settings-driven auto-refresh of the sidebar table list (silent — no toast,
  // no loading state). The returned flag spins the sidebar's refresh icon once
  // per tick; that is the only visible sign a tick happened.
  const refreshSpinning = useAutoRefresh(() => {
    if (ks) void loadTables(ks, { silent: true });
  });

  const openShell = () => openPanel(workspace.id, termLabel);
  const toggleShell = () => togglePanel(workspace.id, termLabel);

  // The strip's right-click menu: this workspace's tabs, then its notebook
  // tabs (as the strip shows them), so Close others / all reach both. Notebook
  // ids go to the notebooks' own close, which asks about unsaved changes.
  const tabMenu = useTabMenu({
    ids: [...tabs.map((t) => t.id), ...hosted.tabs.map((nb) => nb.id)],
    close: (ids) => {
      const nbIds = new Set(hosted.tabs.map((nb) => nb.id));
      ids.filter((id) => !nbIds.has(id)).forEach(closeTab);
      const closing = ids.filter((id) => nbIds.has(id));
      if (closing.length) hosted.close(closing);
    },
    canClose: (id) => tabs.find((t) => t.id === id)?.kind !== "dashboard",
  });

  // ⌘T opens a new CQL query tab; Ctrl/⌘+` toggles the docked cqlsh terminal.
  // ⌘W on macOS: close the active tab; if no tabs, let the OS handle it.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() === "t" && (e.ctrlKey || e.metaKey) && !e.shiftKey) {
        e.preventDefault();
        openQuery();
      }
      if (e.key === "`" && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        toggleShell();
      }
      if (e.metaKey && e.key.toLowerCase() === "w") {
        const st = useCassTabsStore.getState().byWorkspace[workspace.id];
        if (st?.tabs.length && st.activeId) {
          e.preventDefault();
          const idx = st.tabs.findIndex((t) => t.id === st.activeId);
          const next = st.tabs.filter((t) => t.id !== st.activeId);
          const fallback = next[Math.max(0, idx - 1)];
          const activeId = fallback?.id ?? next[0]?.id ?? "";
          useCassTabsStore.getState().patch(workspace.id, { tabs: next, activeId });
        }
        // No tabs → let the OS handle it (hide app on macOS).
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabs]);

  // Scroll the active tab into view when it changes so a newly-opened tab past
  // the scrolled edge isn't left hidden.
  const activeTabRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    activeTabRef.current?.scrollIntoView({ inline: "nearest", block: "nearest" });
  }, [activeId]);

  return (
    <div className="workspace" data-screen-label={"Cassandra workspace: " + workspace.name}>
      <CassandraSidebar
        workspaceName={workspace.name}
        workspaceColor={workspace.color}
        env={env}
        envColor={envColor}
        detail={detail}
        ks={ks}
        keyspaces={keyspaces.map((k) => k.name)}
        tables={tables}
        activeTable={activeTab?.kind === "table" ? (activeTab.table ?? null) : null}
        onKsChange={switchKs}
        openedScopes={openedScopes}
        onOpenScopeWorkspace={openScope}
        onOpenTable={openTable}
        onOpenShell={openShell}
        onOpenDashboard={() => openKind("dashboard", t("cass.ws.dashboardTab"))}
        onOpenMap={() => openKind("map", t("cass.ws.mapTab"))}
        onOpenBoard={() => openKind("board", t("ws.tabTitle.board", { name: ks }))}
        onExportTable={(t) => setExportJob({ scope: "table", table: t })}
        onImportTable={(t) => setImportTarget({ table: t })}
        onExportAll={() => setExportJob({ scope: "all" })}
        onCreateKeyspace={() => setCreateKs(true)}
        onCreateTable={() => setCreateTbl(true)}
        onAddIndex={(table) => setAddIdxTable(table)}
        onTruncateTable={(table) => setTruncTblName(table)}
        onDropTable={(table) => setDropTblName(table)}
        onEmptyKeyspace={() => setEmptyKsOpen(true)}
        onDropKeyspace={() => setDropKsOpen(true)}
        onRefresh={refresh}
        refreshing={refreshSpinning}
        onCloseWorkspace={() => closeWorkspace(workspace.id)}
      />
      <SidebarResizer />
      <div className="main-col">
        <div className="tabbar" data-screen-label="Cassandra tab bar">
          <div className="tabbar-tabs">
            {tabs.map((t) => (
              <div
                key={t.id}
                ref={t.id === activeId ? activeTabRef : undefined}
                className={"tab" + (t.id === activeId ? " active" : "")}
                onClick={() => setActiveId(t.id)}
                onMouseDown={(e) => {
                  if (e.button === 1) {
                    e.preventDefault();
                    closeTab(t.id);
                  }
                }}
                onContextMenu={(e) => tabMenu.onContextMenu(e, t.id)}
                title={t.title}
              >
                <Icon
                  name={TAB_ICON[t.kind] ?? "circle"}
                  size={14}
                  style={{ color: t.id === activeId ? "var(--accent)" : "var(--text-faint)" }}
                />
                <span className="tab-title">{t.title}</span>
                {t.kind !== "dashboard" ? (
                  <button
                    className="tab-close"
                    onClick={(e) => {
                      e.stopPropagation();
                      closeTab(t.id);
                    }}
                  >
                    <Icon name="close" size={12} />
                  </button>
                ) : null}
              </div>
            ))}
            {hosted.tabs.map((nb) => (
              <div
                key={nb.id}
                ref={nb.id === activeId ? activeTabRef : undefined}
                className={"tab" + (nb.id === activeId ? " active" : "")}
                onClick={() => setActiveId(nb.id)}
                onMouseDown={(e) => {
                  if (e.button === 1) {
                    e.preventDefault();
                    hosted.close(nb.id);
                  }
                }}
                onContextMenu={(e) => tabMenu.onContextMenu(e, nb.id)}
                title={hosted.labelOf(nb)}
              >
                <Icon
                  name={hosted.iconOf(nb)}
                  size={14}
                  style={{ color: nb.id === activeId ? "var(--accent)" : "var(--text-faint)" }}
                />
                <span className="tab-title">{hosted.labelOf(nb)}</span>
                <button
                  className="tab-close"
                  onClick={(e) => {
                    e.stopPropagation();
                    hosted.close(nb.id);
                  }}
                >
                  <Icon name="close" size={12} />
                </button>
              </div>
            ))}
          </div>
          <button className="tab-new" onClick={() => openQuery()} title={t("cass.ws.newQuery")}>
            <Icon name="add" size={16} />
          </button>
          <div className="tabbar-tools">
            <AiAskTool workspace={workspace} className="tabbar-tool" />
            {/* Icon-only, like the SQL tab bar's Terminal; the tooltip names it. */}
            <button
              type="button"
              className="tabbar-tool tabbar-tool-icon"
              onClick={toggleShell}
              title={t("cass.ws.cqlsh")}
              aria-label={t("cass.ws.cqlsh")}
            >
              <Icon name="terminal" size={15} />
            </button>
            {/* After the shell, as in the SQL tab bar. `menu_book` draws wider
                than `terminal`, so 14 matches the other 15px icons. */}
            <button
              type="button"
              className="tabbar-tool tabbar-tool-icon"
              title={t("notebook.newTitle")}
              aria-label={t("notebook.newTitle")}
              onClick={hosted.newNotebook}
            >
              <Icon name="menu_book" size={14} />
            </button>
            <QueryPanelButton workspaceId={workspace.id} panel="saved" />
            <QueryPanelButton workspaceId={workspace.id} panel="snippets" />
            <QueryPanelButton workspaceId={workspace.id} panel="history" />
          </div>
          {tabMenu.element}
          {hosted.modal}
          {savingCql !== null ? (
            <SaveQueryModal
              workspace={workspace}
              lang="cql"
              initialText={savingCql}
              onClose={() => setSavingCql(null)}
            />
          ) : null}
        </div>

        <div className="tab-content">
          <AiWorkspaceHost workspace={workspace} scope={ks} />
          <NoSqlQueryDrawers
            workspace={workspace}
            onLoadTab={loadHistoryTab}
            onLoadText={(text) => openQuery(text)}
          />
          {hosted.content}
          {tabs.map((tab) => (
            <div key={tab.id} style={{ display: tab.id === activeId ? "contents" : "none" }}>
              {tab.kind === "dashboard" ? (
                <CassandraDashboard
                  ks={ks}
                  keyspace={keyspaceInfo}
                  tables={tables}
                  cluster={cluster}
                  loading={loading}
                  error={error}
                />
              ) : tab.kind === "board" ? (
                <SketchBoardTab
                  workspace={workspace}
                  tabId={tab.id}
                  scope={ks}
                  isActive={tab.id === activeId}
                  onNameChange={(name) => {
                    // Titles are stored translated here; the board's name is
                    // the title's only moving part.
                    const title = t("ws.tabTitle.board", { name });
                    if (tab.title !== title) updateTab(tab.id, { title });
                  }}
                />
              ) : tab.kind === "table" ? (
                (() => {
                  const descriptor = tables.find((d) => d.name === tab.table);
                  return descriptor ? (
                    <CassandraTableTab
                      // The nonce remounts the tab after a truncate so its
                      // one-shot initial query runs again against the now-empty
                      // table; without it the grid keeps the rows it first read.
                      key={tab.id + ":" + (reloaded[descriptor.name] ?? 0)}
                      handleId={handleId}
                      ks={ks}
                      descriptor={descriptor}
                      mode={tab.mode ?? "query"}
                      isProduction={env === "production"}
                      active={tab.id === activeId}
                      onModeChange={(m) => updateTab(tab.id, { mode: m })}
                      onExport={(tb) => setExportJob({ scope: "table", table: tb })}
                      onImport={(tb) => setImportTarget({ table: tb })}
                      onSchemaChanged={() => ks && void loadTables(ks)}
                      dataVersion={dataVersion}
                    />
                  ) : (
                    <div className="empty-state">
                      <Icon name="table_chart" size={28} />
                      <p>{tab.title}</p>
                      <span>{t("cass.ws.loadingTable")}</span>
                    </div>
                  );
                })()
              ) : tab.kind === "cql" ? (
                <CassandraQueryTab
                  workspaceId={workspace.id}
                  onSave={(cql) => setSavingCql(cql)}
                  handleId={handleId}
                  ks={ks}
                  tables={tables}
                  initialText={tab.seedText}
                />
              ) : (
                <CassandraSchemaMap ks={ks} tables={tables} onOpenTable={openTable} />
              )}
            </div>
          ))}
        </div>
        {/* cqlsh docks here (above the status bar), like the other engines. */}
        <TerminalPanel workspace={workspace} />
      </div>

      <div className="statusbar" data-screen-label="Cassandra status bar">
        <span className="ws-chip" style={{ background: workspace.color }} />
        <span className="status-strong">{workspace.name}</span>
        <span
          className="env-tag"
          style={{ color: envColor, borderColor: envColor + "66", background: envColor + "14" }}
        >
          {env}
        </span>
        {workspace.readOnly ? <ReadOnlyTag /> : null}
        <span className="status-dim">{serverVersion}</span>
        <span className="status-dim">
          <Icon name="hub" size={11} /> {ks}
        </span>
        <div style={{ flex: 1 }} />
        {activeTab?.kind === "table" ? <span className="status-dim">{activeTab.table}</span> : null}
        <AiStatusChip
          conn={{ id: workspace.saved.id, env: workspace.saved.env, name: workspace.saved.name }}
        />
        {/* Undoable changes on this connection, or "history paused" — opens
            the Change history tab, as in the SQL status bar. */}
        <HistoryStatusChip connectionId={workspace.saved.id} />
        {/* Whether AI agents may read this connection; opens what they did. */}
        <AgentStatusChip connection={workspace.saved} />
        {/* Data masking: the switch, in every workspace (as in SQL). */}
        <MaskStatusChip />
        <ResourceMeter />
        <BuiltByCredit className="status-dim" />
      </div>

      {createKs ? (
        <CassCreateKeyspaceModal
          handleId={handleId}
          existing={keyspaces.map((k) => k.name)}
          onClose={() => setCreateKs(false)}
          onCreated={(nm) => {
            setCreateKs(false);
            void cassListKeyspaces(handleId)
              .then(setKeyspaces)
              .catch(() => {});
            switchKs(nm);
          }}
        />
      ) : null}
      {createTbl ? (
        <CassCreateTableModal
          handleId={handleId}
          ks={ks}
          existing={tables.map((d) => d.name)}
          onClose={() => setCreateTbl(false)}
          onCreated={(nm) => {
            setCreateTbl(false);
            if (ks) void loadTables(ks);
            openTable(nm);
          }}
        />
      ) : null}
      {addIdxTable
        ? (() => {
            const descriptor = tables.find((d) => d.name === addIdxTable);
            return descriptor ? (
              <CassAddIndexModal
                handleId={handleId}
                ks={ks}
                table={descriptor}
                onClose={() => setAddIdxTable(null)}
                onDone={() => {
                  setAddIdxTable(null);
                  if (ks) void loadTables(ks);
                }}
              />
            ) : null;
          })()
        : null}
      {truncTblName
        ? (() => {
            const descriptor = tables.find((d) => d.name === truncTblName);
            return descriptor ? (
              <CassTruncateTableModal
                handleId={handleId}
                ks={ks}
                table={descriptor}
                env={env}
                onClose={() => setTruncTblName(null)}
                onTruncated={(name) => {
                  setTruncTblName(null);
                  setReloaded((r) => ({ ...r, [name]: (r[name] ?? 0) + 1 }));
                }}
              />
            ) : null;
          })()
        : null}
      {dropTblName
        ? (() => {
            const descriptor = tables.find((d) => d.name === dropTblName);
            return descriptor ? (
              <CassDropTableModal
                handleId={handleId}
                ks={ks}
                table={descriptor}
                env={env}
                onClose={() => setDropTblName(null)}
                onDropped={(dropped) => {
                  setDropTblName(null);
                  // Any tab open on the table now points at nothing.
                  for (const tab of peekTabs()) {
                    if (tab.kind === "table" && tab.table === dropped) closeTab(tab.id);
                  }
                  if (ks) void loadTables(ks);
                }}
              />
            ) : null;
          })()
        : null}
      {emptyKsOpen ? (
        <CassEmptyKeyspaceModal
          handleId={handleId}
          ks={ks}
          tables={tables}
          env={env}
          onClose={() => setEmptyKsOpen(false)}
          onEmptied={() => {
            setEmptyKsOpen(false);
            // Every table tab now points at something that no longer exists.
            for (const tab of peekTabs()) {
              if (tab.kind === "table") closeTab(tab.id);
            }
            if (ks) void loadTables(ks);
          }}
        />
      ) : null}
      {dropKsOpen ? (
        <CassDropKeyspaceModal
          handleId={handleId}
          ks={ks}
          tables={tables}
          env={env}
          onClose={() => setDropKsOpen(false)}
          onDropped={(dropped) => {
            setDropKsOpen(false);
            // The workspace cannot be left pointing at a keyspace that no
            // longer exists — re-list and move to a survivor (or to nothing,
            // which shows the empty state rather than a broken table list).
            void cassListKeyspaces(handleId)
              .then((list) => {
                setKeyspaces(list);
                const survivor = list.find((k) => k.name !== dropped);
                switchKs(survivor?.name ?? "");
              })
              .catch(() => switchKs(""));
          }}
        />
      ) : null}
      {exportJob ? (
        <CassExportModal
          scope={exportJob.scope}
          ks={ks}
          keyspaceInfo={keyspaceInfo}
          table={exportJob.table}
          tables={tables}
          handleId={handleId}
          env={env}
          onClose={() => setExportJob(null)}
        />
      ) : null}
      {importTarget ? (
        <CassImportModal
          ks={ks}
          table={importTarget.table}
          tables={tables}
          handleId={handleId}
          onClose={() => setImportTarget(null)}
          onDone={() => {
            setImportTarget(null);
            if (ks) void loadTables(ks);
          }}
        />
      ) : null}
      {paletteOpen ? (
        <PaletteDialog
          placeholder={t("ws.palette.placeholder")}
          onClose={() => setPaletteOpen(false)}
          commands={nosqlCommands(
            tables.map((d) => ({
              id: "table-" + d.name,
              icon: "table",
              label: d.name,
              hint: t("ws.palette.table"),
              run: () => openTable(d.name),
            })),
            {
              shell: termLabel,
              openShell: openShell,
              extra: [
                {
                  id: "new-query",
                  icon: "add",
                  label: t("cass.ws.newQuery"),
                  run: () => openQuery(),
                },
                {
                  id: "dashboard",
                  icon: "monitoring",
                  label: t("ws.palette.dashboard"),
                  run: () => openKind("dashboard", t("cass.ws.dashboardTab")),
                },
                {
                  id: "map",
                  icon: "schema",
                  label: t("menu.view.schemaMap"),
                  run: () => openKind("map", t("cass.ws.mapTab")),
                },
                {
                  id: "board",
                  icon: "draw",
                  label: t("menu.file.brainstormBoard"),
                  run: () => openKind("board", t("ws.tabTitle.board", { name: ks })),
                },
              ],
              history: true,
              agents: true,
              workspaceName: workspace.name,
              onCloseWorkspace: () => closeWorkspace(workspace.id),
            },
          )}
        />
      ) : null}
    </div>
  );
}
