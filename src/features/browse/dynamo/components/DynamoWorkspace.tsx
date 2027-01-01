// DynamoDB workspace shell (M17) — the third sibling of WorkspaceShell /
// RedisWorkspace the App routes to when a connection's kind is "document". Same
// frame (sidebar | tab bar + content | status bar) but every inner piece is
// document-store shaped. Opens on the Dashboard tab (§17.1). Tab kinds:
// dashboard / table / map. PartiQL is NOT a tab — it docks as the shared bottom
// TerminalPanel (like the SQL/Redis console), per dynamo-shell.jsx.

import { useCallback, useEffect, useRef, useState } from "react";

import { isAppErrorPayload } from "../../../../shared/api/error";
import { useT } from "../../../../shared/i18n/useT";
import { useToast } from "../../../../shared/ui/toastContext";
import { connectionDetail } from "../../../connections/api";
import { TerminalPanel } from "../../../console/components/TerminalPanel";
import { shellLabel, usePanelStore } from "../../../console/state";
import { ENV_COLOR } from "../../../../shared/ui/envColors";
import { ReadOnlyTag } from "../../../../shared/ui/ReadOnlyTag";
import { BuiltByCredit } from "../../../../shared/ui/BuiltByCredit";
import { ResourceMeter } from "../../../app_metrics/components/ResourceMeter";
import { Icon } from "../../../../shared/ui/Icon";
import { useTabMenu } from "../../../../shared/hooks/useTabMenu";
import { useWorkspacesStore } from "../../../workspaces/state";
import { useAutoRefresh } from "../../../settings/hooks/useAutoRefresh";
import type { HistoryEntry, Workspace } from "../../../workspaces/types";
import { NoSqlQueryDrawers } from "../../../query_history/components/NoSqlQueryDrawers";
import { SketchBoardTab } from "../../../brainstorm_board/components/SketchBoardTab";
import { useHostedTabs } from "../../../workspaces/hooks/useHostedTabs";
import { HistoryStatusChip } from "../../../change_history/components/HistoryStatusChip";
import { useHistoryStore } from "../../../change_history/state";
import { QueryPanelButton } from "../../../query_history/components/QueryPanelButton";
import { dynamoQueryPayloadOf } from "../history";
import {
  dynamoDescribeTable,
  dynamoListTableNames,
  dynamoListTables,
  type TableDescriptor,
} from "../api";
import { dynamoTabTitles, useDynamoTabsStore, type DynamoWorkspaceTab } from "../workspaceTabs";
import { DynamoDashboard } from "./DynamoDashboard";
import {
  DynamoBulkTableModal,
  DynamoCreateTableModal,
  DynamoDeleteTableModal,
  DynamoTruncateTableModal,
} from "./DynamoDdlModals";
import { DynamoExportModal, DynamoImportModal } from "./DynamoIoModals";
import { DynamoQueryTab } from "./DynamoQueryTab";
import { DynamoSchemaMap } from "./DynamoSchemaMap";
import { DynamoSidebar } from "./DynamoSidebar";
import { SidebarResizer } from "../../../../shared/ui/SidebarResizer";
import { DynamoTableTab } from "./DynamoTableTab";
import { AiAskTool } from "../../../assistant/components/AiAskTool";
import { AgentStatusChip } from "../../../agent_access/components/AgentStatusChip";
import { AiStatusChip } from "../../../assistant/components/AiStatusChip";
import { MaskStatusChip } from "../../../masking/components/MaskSwitches";
import { AiWorkspaceHost } from "../../../assistant/components/AiWorkspaceHost";
import "./Dynamo.css";
// The shared menus: .ctx-menu / .ctx-item / .ctx-sep, and the table-actions
// dropdown anchoring — so the glass themes style them like every engine's.
import "../../../workspaces/components/Sidebar.css";
import "../../../workspaces/components/TableTab.css";
// Grid family + shared ddb bits (reused by Mongo/Cassandra) — load last to keep
// the datagrid cascade order it had as one file.
import "../../shared/styles/dynamoShared.css";
import { PaletteDialog } from "../../../workspaces/components/PaletteDialog";
import { nosqlCommands } from "../../../workspaces/nosqlPalette";
import { usePalette } from "../../../../shared/hooks/usePalette";

type TabKind = "dashboard" | "table" | "map" | "query" | "board";
type Tab = DynamoWorkspaceTab;

const TAB_ICON: Record<TabKind, string> = {
  table: "table_chart",
  dashboard: "monitoring",
  map: "schema",
  query: "search",
  board: "draw",
};

// Tab ids must be unique against the tabs that ALREADY exist, and those live
// in a separate store that outlives this module: a module-level counter assumes
// it is the only allocator and hands out an id an open tab already holds the
// moment it restarts (a dev hot-reload is enough). Two tabs sharing an id both
// match `activeId`, so both bodies render at once, React sees duplicate keys,
// and closing one takes the other with it. A random id has no such assumption —
// the SQL and Redis shells key their tabs the same way.
const nextId = () => "ddb-" + crypto.randomUUID();

export function DynamoWorkspace({ workspace }: { workspace: Workspace }) {
  const tr = useT();
  const toast = useToast();
  // ⌘K / double-Shift / View → Command Palette.
  const [paletteOpen, setPaletteOpen] = usePalette();
  const closeWorkspace = useWorkspacesStore((state) => state.closeWorkspace);
  const handleId = workspace.handleId;
  const params = workspace.saved.params;
  const region = params.engine === "dynamodb" ? params.region : "";
  const env = workspace.saved.env;
  const envColor = ENV_COLOR[env];
  const isProduction = env === "production";
  const isLocal = params.engine === "dynamodb" && "endpoint" in params;

  const [tables, setTables] = useState<TableDescriptor[]>([]);
  const [tablesLoading, setTablesLoading] = useState(true);
  const [tablesError, setTablesError] = useState<string | null>(null);
  const [dataVersion, setDataVersion] = useState(0);
  // An undo / redo on this connection wrote items back: the open grids re-read
  // (page 1 of their scan or query), as after an import.
  const applied = useHistoryStore((s) => s.applied);
  useEffect(() => {
    if (applied?.connectionId === workspace.saved.id) setDataVersion((v) => v + 1);
    // Keyed on the nonce: each apply refreshes once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [applied?.nonce]);

  // Tabs / active tab persist per-workspace (survive switching away and back);
  // the table list is transient and refetched on mount.
  const ensureTabs = useDynamoTabsStore((s) => s.ensure);
  const patchTabs = useDynamoTabsStore((s) => s.patch);
  const tabState = useDynamoTabsStore((s) => s.byWorkspace[workspace.id]);
  const tabs: Tab[] =
    tabState?.tabs ?? (isLocal ? [{ id: "ddb-dash", kind: "dashboard", title: "Dashboard" }] : []);
  const activeId = tabState?.activeId ?? (isLocal ? "ddb-dash" : "");
  const peekTabs = () => useDynamoTabsStore.getState().byWorkspace[workspace.id]?.tabs ?? tabs;
  const setTabs = (next: Tab[] | ((ts: Tab[]) => Tab[])) =>
    patchTabs(workspace.id, { tabs: typeof next === "function" ? next(peekTabs()) : next });
  const setActiveId = (id: string) => patchTabs(workspace.id, { activeId: id });

  // Notebooks (PartiQL cells), hosted in the workspace's `ui.tabs` and shown
  // after this workspace's own tabs. DynamoDB has no schema level.
  const hosted = useHostedTabs({
    workspace,
    schema: "",
    activeId,
    setActiveId,
    onClosed: () => setActiveId(peekTabs()[peekTabs().length - 1]?.id ?? ""),
  });

  useEffect(() => {
    if (isLocal) {
      ensureTabs(workspace.id);
    } else {
      patchTabs(workspace.id, { tabs: [], activeId: "" });
    }
  }, [ensureTabs, workspace.id, patchTabs, isLocal]);

  // Drop this workspace's persisted tabs when it is CLOSED (not on a mere
  // switch): on unmount, prune only if the workspace is gone from the store.
  useEffect(() => {
    const wsId = workspace.id;
    return () => {
      const stillOpen = useWorkspacesStore.getState().workspaces.some((w) => w.id === wsId);
      if (!stillOpen) useDynamoTabsStore.getState().prune(wsId);
    };
  }, [workspace.id]);

  const [exportJob, setExportJob] = useState<{ scope: "table" | "all"; table?: string } | null>(
    null,
  );
  const [importTarget, setImportTarget] = useState<string | null>(null);
  // Table DDL: the create form, and the two destructive confirms keyed by the
  // table they act on.
  const [creatingTable, setCreatingTable] = useState(false);
  // Region-wide destructive run: empty every table, or drop every table.
  const [bulkAction, setBulkAction] = useState<"empty" | "drop" | null>(null);
  const [truncateTarget, setTruncateTarget] = useState<string | null>(null);
  /** Query tab whose table picker should open on mount (the one just created). */
  const [pickTableFor, setPickTableFor] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);

  // PartiQL docks as the shared bottom terminal panel (keyed by workspace id).
  const termLabel = shellLabel(workspace.saved.engine);
  const openPanel = usePanelStore((s) => s.openPanel);
  const togglePanel = usePanelStore((s) => s.togglePanel);
  const openPartiql = useCallback(
    () => openPanel(workspace.id, termLabel),
    [openPanel, workspace.id, termLabel],
  );

  /** Read the table list. Returns how many there are, or why it failed. */
  const refreshTables = useCallback(async (): Promise<number | string> => {
    setTablesLoading(true);
    setTablesError(null);
    try {
      if (isLocal) {
        const list = await dynamoListTables(handleId);
        setTables(list);
        return list.length;
      } else {
        const names = await dynamoListTableNames(handleId);
        setTables(
          names.map((n) => ({
            name: n,
            keySchema: { pk: "" },
            attrTypes: {},
            gsis: [],
            lsis: [],
            billing: "",
            itemCount: 0,
            sizeBytes: 0,
            status: "",
          })),
        );
        return names.length;
      }
    } catch (e) {
      const message = isAppErrorPayload(e) ? e.message : tr("dyn.ws.listFail");
      setTablesError(message);
      return message;
    } finally {
      setTablesLoading(false);
    }
  }, [handleId, isLocal, tr]);

  useEffect(() => {
    void refreshTables();
  }, [refreshTables]);

  // The sync button says what it found: the list itself often looks the same.
  const syncTables = async () => {
    const found = await refreshTables();
    if (typeof found === "number") toast(tr("dyn.ws.refreshed", { count: found }), "ok");
    else toast(found, "err");
  };

  // Settings-driven auto-refresh of the sidebar table list. The returned flag
  // spins the sidebar's refresh icon once per tick.
  const refreshSpinning = useAutoRefresh(() => void refreshTables());

  const activeTab = tabs.find((t) => t.id === activeId);
  // Two tabs on the same table would otherwise render the same label; repeats
  // are numbered, so "Open in new tab" stays legible. The store keeps canonical
  // English titles — the dashboard/map/query kinds translate at render time.
  const dynTabLabel = (tab: Tab): string => {
    if (tab.kind === "dashboard") return tr("dyn.tab.dashboard");
    if (tab.kind === "map") return tr("dyn.tab.map");
    if (tab.kind === "board") return tr("ws.tabTitle.board", { name: tab.name || tab.title });
    if (tab.kind === "query") {
      const m = /^Query (\d+)$/.exec(tab.title);
      return m ? tr("dyn.tab.query", { n: m[1] ?? "" }) : tab.title;
    }
    return tab.title;
  };
  const tabTitles = dynamoTabTitles(tabs, dynTabLabel);

  /**
   * Open a table's data tab. `newTab` opens a SECOND tab for a table that
   * already has one instead of focusing the existing tab — the sidebar's "Open
   * in new tab" (and ⌘/middle-click), so one table can be read under two
   * different scans, queries or projections at once. Mirrors the SQL sidebar's
   * `openTableInNewTab`.
   */
  const openTable = async (name: string, newTab = false) => {
    const existing = tables.find((t) => t.name === name);
    if (!isLocal && existing && !existing.keySchema.pk) {
      try {
        const full = await dynamoDescribeTable(handleId, name);
        setTables((prev) => prev.map((t) => (t.name === name ? full : t)));
      } catch {
        // stay with the partial descriptor
      }
    }
    const ex = newTab ? undefined : tabs.find((t) => t.kind === "table" && t.table === name);
    if (ex) {
      setActiveId(ex.id);
      return;
    }
    const tab: Tab = { id: nextId(), kind: "table", table: name, title: name, mode: "scan" };
    setTabs((ts) => [...ts, tab]);
    setActiveId(tab.id);
  };
  const openQuery = () => {
    const n = peekTabs().filter((t) => t.kind === "query").length + 1;
    const tab: Tab = { id: nextId(), kind: "query", title: `Query ${n}`, mode: "query" };
    setTabs((ts) => [...ts, tab]);
    setActiveId(tab.id);
    // A fresh query tab can do nothing until a table is chosen, so drop the
    // user straight into the picker. Component state, so it is gone by the time
    // the tab is ever re-mounted (a workspace switch) — the picker only opens
    // for the tab the user just asked for.
    setPickTableFor(tab.id);
  };
  // A Query from the run history reopens as a new Query tab on its table with
  // the bar refilled — not run: a Query is billed, so running stays the
  // user's call. A table that is gone shows the tab's usual empty state.
  const loadHistoryTab = (entry: HistoryEntry): boolean => {
    const p = dynamoQueryPayloadOf(entry);
    if (!p) return false;
    const n = peekTabs().filter((t) => t.kind === "query").length + 1;
    const tab: Tab = {
      id: nextId(),
      kind: "query",
      title: `Query ${n}`,
      mode: "query",
      table: p.table,
      seed: p,
    };
    setTabs((ts) => [...ts, tab]);
    setActiveId(tab.id);
    return true;
  };
  const openSingleton = (kind: "dashboard" | "map" | "board", title: string) => {
    // Fresh store state, like the other openers: `tabs` is this render's copy,
    // so two opens in the same tick would both miss the existing tab and stack
    // up a second Dashboard/Schema map.
    const ex = peekTabs().find((t) => t.kind === kind);
    if (ex) {
      setActiveId(ex.id);
      return;
    }
    const tab: Tab = { id: nextId(), kind, title };
    setTabs((ts) => [...ts, tab]);
    setActiveId(tab.id);
  };
  const updateTab = (id: string, patch: Partial<Tab>) =>
    setTabs((ts) => ts.map((t) => (t.id === id ? { ...t, ...patch } : t)));
  const closeTab = (id: string) =>
    setTabs((ts) => {
      const idx = ts.findIndex((t) => t.id === id);
      const next = ts.filter((t) => t.id !== id);
      const fallback = next[Math.max(0, idx - 1)];
      if (id === activeId && fallback) setActiveId(fallback.id);
      return next;
    });

  // Ctrl+` (and ⌘+` on macOS) toggles the PartiQL panel — the VS Code
  // convention, plus the Mac modifier users expect.
  // ⌘W on macOS: close the active tab; if no tabs, let the OS handle it (hide
  // the app) instead of the window-leaking-close-to-tray bug.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "`") {
        e.preventDefault();
        togglePanel(workspace.id, termLabel);
        return;
      }
      if (e.metaKey && e.key.toLowerCase() === "w") {
        const st = useDynamoTabsStore.getState().byWorkspace[workspace.id];
        if (st?.tabs.length && st.activeId) {
          e.preventDefault();
          const idx = st.tabs.findIndex((t) => t.id === st.activeId);
          const next = st.tabs.filter((t) => t.id !== st.activeId);
          const fallback = next[Math.max(0, idx - 1)];
          const activeId = fallback?.id ?? next[0]?.id ?? "";
          patchTabs(workspace.id, { tabs: next, activeId });
        }
        // No tabs → let the OS handle it (hide app on macOS).
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [togglePanel, workspace.id, termLabel, patchTabs]);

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

  const detail = connectionDetail(params);
  const descOf = (name?: string) => tables.find((t) => t.name === name);

  // Scroll the active tab into view when it changes so a newly-opened tab past
  // the scrolled edge isn't left hidden.
  const activeTabRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    activeTabRef.current?.scrollIntoView({ inline: "nearest", block: "nearest" });
  }, [activeId]);

  return (
    <div
      className="workspace ddb-workspace"
      data-screen-label={"DynamoDB workspace: " + workspace.name}
    >
      <DynamoSidebar
        workspaceColor={workspace.color}
        workspaceName={workspace.name}
        envColor={envColor}
        envLabel={env}
        region={region}
        tables={tables}
        loading={tablesLoading}
        activeTable={activeTab?.kind === "table" ? (activeTab.table ?? null) : null}
        onOpenTable={openTable}
        onOpenTableInNewTab={(name) => void openTable(name, true)}
        onNewQuery={openQuery}
        showDashboard={isLocal}
        onOpenDashboard={() => openSingleton("dashboard", "Dashboard")}
        onOpenMap={() => openSingleton("map", "Schema map")}
        onOpenBoard={() => openSingleton("board", workspace.name)}
        onExportTable={(t) => setExportJob({ scope: "table", table: t })}
        onImportTable={(t) => setImportTarget(t)}
        onExportAll={() => setExportJob({ scope: "all" })}
        onCreateTable={() => setCreatingTable(true)}
        onEmptyAllTables={() => setBulkAction("empty")}
        onDropAllTables={() => setBulkAction("drop")}
        onTruncateTable={(t) => setTruncateTarget(t)}
        onDeleteTable={(t) => setDeleteTarget(t)}
        onRefresh={syncTables}
        refreshing={refreshSpinning}
        onCloseWorkspace={() => closeWorkspace(workspace.id)}
      />
      <SidebarResizer />
      <main className="main-col ddb-main">
        <div className="ddb-tabbar">
          <div className="ddb-tabbar-tabs">
            {tabs.map((t, i) => (
              <div
                key={t.id}
                ref={t.id === activeId ? activeTabRef : undefined}
                className={"ddb-tab" + (t.id === activeId ? " active" : "")}
                onClick={() => setActiveId(t.id)}
                onMouseDown={(e) => {
                  if (e.button === 1) {
                    e.preventDefault();
                    closeTab(t.id);
                  }
                }}
                onContextMenu={(e) => tabMenu.onContextMenu(e, t.id)}
                title={tabTitles[i]}
              >
                <Icon
                  name={TAB_ICON[t.kind]}
                  size={14}
                  style={{ color: t.id === activeId ? "var(--accent)" : "var(--text-faint)" }}
                />
                <span className="ddb-tab-title">{tabTitles[i]}</span>
                {t.kind !== "dashboard" ? (
                  <button
                    type="button"
                    className="ddb-tab-close"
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
                className={"ddb-tab" + (nb.id === activeId ? " active" : "")}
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
                <span className="ddb-tab-title">{hosted.labelOf(nb)}</span>
                <button
                  type="button"
                  className="ddb-tab-close"
                  onClick={(e) => {
                    e.stopPropagation();
                    hosted.close(nb.id);
                  }}
                >
                  <Icon name="close" size={12} />
                </button>
              </div>
            ))}
            <button
              type="button"
              className="ddb-tab-add"
              onClick={openQuery}
              title={tr("dyn.ws.newQueryTitle")}
            >
              <Icon name="add" size={16} />
            </button>
          </div>
          <div className="ddb-tabbar-tools">
            <AiAskTool workspace={workspace} className="ddb-tabbar-tool" />
            {/* Icon-only, like the SQL tab bar's Terminal; the tooltip names it. */}
            <button
              type="button"
              className="ddb-tabbar-tool"
              onClick={openPartiql}
              title={tr("dyn.ws.partiqlTitle")}
              aria-label={tr("dyn.ws.partiqlTitle")}
            >
              <Icon name="terminal" size={15} />
            </button>
            {/* After the shell, as in the SQL tab bar. */}
            <button
              type="button"
              className="ddb-tabbar-tool"
              title={tr("notebook.newTitle")}
              aria-label={tr("notebook.newTitle")}
              onClick={hosted.newNotebook}
            >
              <Icon name="menu_book" size={14} />
            </button>
            <QueryPanelButton
              workspaceId={workspace.id}
              panel="saved"
              className="ddb-tabbar-tool"
            />
            <QueryPanelButton
              workspaceId={workspace.id}
              panel="snippets"
              className="ddb-tabbar-tool"
            />
            <QueryPanelButton
              workspaceId={workspace.id}
              panel="history"
              className="ddb-tabbar-tool"
            />
          </div>
          {tabMenu.element}
          {hosted.modal}
        </div>

        <div className="ddb-tab-content">
          <AiWorkspaceHost workspace={workspace} scope={""} />
          <NoSqlQueryDrawers workspace={workspace} onLoadTab={loadHistoryTab} />
          {hosted.content}
          {tabs.map((t) => (
            <div key={t.id} style={{ display: t.id === activeId ? "contents" : "none" }}>
              {t.kind === "dashboard" ? (
                <DynamoDashboard
                  tables={tables}
                  region={region}
                  loading={tablesLoading}
                  error={tablesError}
                />
              ) : t.kind === "map" ? (
                <DynamoSchemaMap handleId={handleId} tables={tables} onOpenTable={openTable} />
              ) : t.kind === "board" ? (
                <SketchBoardTab
                  workspace={workspace}
                  tabId={t.id}
                  scope=""
                  isActive={t.id === activeId}
                  onNameChange={(name) => {
                    if (t.name !== name) updateTab(t.id, { name });
                  }}
                />
              ) : t.kind === "query" ? (
                <DynamoQueryTab
                  workspaceId={workspace.id}
                  seed={t.seed && t.seed.table === t.table ? t.seed.seed : undefined}
                  tables={tables}
                  handleId={handleId}
                  isProduction={isProduction}
                  active={t.id === activeId}
                  version={dataVersion}
                  table={t.table ?? ""}
                  pickTable={pickTableFor === t.id}
                  onTableChange={(name) => {
                    setPickTableFor(null);
                    updateTab(t.id, { table: name });
                  }}
                  mode={t.mode ?? "query"}
                  onModeChange={(mode) => updateTab(t.id, { mode })}
                  onExport={(tbl) => setExportJob({ scope: "table", table: tbl })}
                  onImport={(tbl) => setImportTarget(tbl)}
                  onTruncate={(tbl) => setTruncateTarget(tbl)}
                  onDelete={(tbl) => setDeleteTarget(tbl)}
                />
              ) : t.table && descOf(t.table) ? (
                <DynamoTableTab
                  workspaceId={workspace.id}
                  table={descOf(t.table) as TableDescriptor}
                  handleId={handleId}
                  isProduction={isProduction}
                  active={t.id === activeId}
                  mode={t.mode ?? "scan"}
                  onModeChange={(mode) => updateTab(t.id, { mode })}
                  version={dataVersion}
                  onExport={(tbl) => setExportJob({ scope: "table", table: tbl })}
                  onImport={(tbl) => setImportTarget(tbl)}
                  onTruncate={(tbl) => setTruncateTarget(tbl)}
                  onDelete={(tbl) => setDeleteTarget(tbl)}
                />
              ) : (
                <div className="ddb-dash-empty">
                  {tr("dyn.ws.tableGone", { table: t.table ?? "" })}
                </div>
              )}
            </div>
          ))}
        </div>
        {/* PartiQL docks here (above the status bar), only when open. */}
        <TerminalPanel workspace={workspace} />
      </main>

      <div className="ddb-statusbar">
        <span className="ws-chip" style={{ background: workspace.color }} />
        <span className="ddb-status-strong">{workspace.name}</span>
        <span
          className="env-tag"
          style={{ color: envColor, borderColor: envColor + "66", background: envColor + "14" }}
        >
          {env}
        </span>
        {workspace.readOnly ? <ReadOnlyTag /> : null}
        <span className="ddb-status-dim">{workspace.info.serverVersion}</span>
        <span className="ddb-status-dim">
          <Icon name="public" size={11} /> {detail}
        </span>
        <div style={{ flex: 1 }} />
        {activeTab?.kind === "table" && descOf(activeTab.table) ? (
          <span className="ddb-status-dim">
            {tr("dyn.statusItems", {
              count: descOf(activeTab.table)?.itemCount.toLocaleString() ?? "",
            })}
          </span>
        ) : null}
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
        <ResourceMeter className="ddb-status-dim" />
        <BuiltByCredit className="ddb-status-dim" />
      </div>

      {exportJob ? (
        <DynamoExportModal
          scope={exportJob.scope}
          table={exportJob.table}
          handleId={handleId}
          tables={tables}
          region={region}
          env={env}
          onClose={() => setExportJob(null)}
        />
      ) : null}
      {importTarget && descOf(importTarget) ? (
        <DynamoImportModal
          table={importTarget}
          tableDescriptor={descOf(importTarget) as TableDescriptor}
          handleId={handleId}
          onClose={() => setImportTarget(null)}
          onDone={() => {
            setImportTarget(null);
            setDataVersion((v) => v + 1);
            void refreshTables();
          }}
        />
      ) : null}
      {bulkAction ? (
        <DynamoBulkTableModal
          handleId={handleId}
          action={bulkAction}
          region={region}
          tables={tables}
          env={env}
          onClose={() => setBulkAction(null)}
          onDone={() => {
            // A drop removes the tables the open tabs point at, so close those
            // rather than leave "no longer available" placeholders behind.
            if (bulkAction === "drop") {
              setTabs((ts) => ts.filter((t) => t.kind !== "table"));
              setTables([]);
            }
            setDataVersion((v) => v + 1);
            void refreshTables();
          }}
        />
      ) : null}

      {creatingTable ? (
        <DynamoCreateTableModal
          handleId={handleId}
          existing={tables.map((t) => t.name)}
          onClose={() => setCreatingTable(false)}
          onCreated={(desc) => {
            // Seed the list from the descriptor we already have so the new
            // table is there to open immediately, then refresh for real.
            setTables((prev) => [...prev, desc].sort((a, b) => a.name.localeCompare(b.name)));
            void refreshTables();
            void openTable(desc.name);
          }}
        />
      ) : null}
      {truncateTarget ? (
        <DynamoTruncateTableModal
          handleId={handleId}
          table={truncateTarget}
          count={descOf(truncateTarget)?.itemCount ?? null}
          env={env}
          onClose={() => setTruncateTarget(null)}
          onTruncated={() => {
            setDataVersion((v) => v + 1);
            void refreshTables();
          }}
        />
      ) : null}
      {deleteTarget ? (
        <DynamoDeleteTableModal
          handleId={handleId}
          table={deleteTarget}
          count={descOf(deleteTarget)?.itemCount ?? null}
          indexes={[
            ...(descOf(deleteTarget)?.gsis ?? []).map((g) => g.name),
            ...(descOf(deleteTarget)?.lsis ?? []).map((l) => l.name),
          ]}
          env={env}
          onClose={() => setDeleteTarget(null)}
          onDeleted={(name) => {
            // Its tabs point at a table that no longer exists — close them
            // rather than leave the "no longer available" placeholder behind.
            setTabs((ts) => {
              const next = ts.filter((t) => !(t.kind === "table" && t.table === name));
              if (next.length !== ts.length && !next.some((t) => t.id === activeId)) {
                setActiveId(next[next.length - 1]?.id ?? "");
              }
              return next;
            });
            setTables((prev) => prev.filter((t) => t.name !== name));
            void refreshTables();
          }}
        />
      ) : null}
      {paletteOpen ? (
        <PaletteDialog
          placeholder={tr("ws.palette.placeholder")}
          onClose={() => setPaletteOpen(false)}
          commands={nosqlCommands(
            tables.map((d) => ({
              id: "table-" + d.name,
              icon: "table",
              label: d.name,
              hint: tr("ws.palette.table"),
              run: () => void openTable(d.name),
            })),
            {
              shell: termLabel,
              openShell: openPartiql,
              extra: [
                {
                  id: "new-query",
                  icon: "add",
                  label: tr("dyn.ws.newQueryTitle"),
                  run: openQuery,
                },
                {
                  id: "dashboard",
                  icon: "monitoring",
                  label: tr("ws.palette.dashboard"),
                  run: () => openSingleton("dashboard", "Dashboard"),
                },
                {
                  id: "map",
                  icon: "schema",
                  label: tr("menu.view.schemaMap"),
                  run: () => openSingleton("map", "Schema map"),
                },
                {
                  id: "board",
                  icon: "draw",
                  label: tr("menu.file.brainstormBoard"),
                  run: () => openSingleton("board", workspace.name),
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
