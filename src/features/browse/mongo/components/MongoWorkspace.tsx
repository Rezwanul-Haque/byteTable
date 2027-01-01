// MongoDB workspace shell (M18) — the fourth sibling of WorkspaceShell /
// RedisWorkspace / DynamoWorkspace the App routes to when a connection's kind is
// "mongo". Same frame (sidebar | tab bar + content | status bar). Opens on the
// Dashboard tab (§18.1). Tab kinds: dashboard / collection / pipeline / map /
// shell (mongosh). The `+` opens a new aggregation pipeline; the mongosh button
// and Ctrl/⌘+` toggle the shell tab. Ported from the prototype's MongoWorkspace,
// with all data fetched from the backend.

import { useCallback, useEffect, useRef, useState } from "react";

import { isAppErrorPayload } from "../../../../shared/api/error";
import { useT } from "../../../../shared/i18n/useT";
import { ENV_COLOR } from "../../../../shared/ui/envColors";
import { ReadOnlyTag } from "../../../../shared/ui/ReadOnlyTag";
import { BuiltByCredit } from "../../../../shared/ui/BuiltByCredit";
import { Icon } from "../../../../shared/ui/Icon";
import { useBtCmd } from "../../../../shared/ui/btCmd";
import { ResourceMeter } from "../../../app_metrics/components/ResourceMeter";
import { ProcessesTab } from "../../../processes/components/ProcessesTab";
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
import { HistoryStatusChip } from "../../../change_history/components/HistoryStatusChip";
import { useHistoryStore } from "../../../change_history/state";
import { QueryPanelButton } from "../../../query_history/components/QueryPanelButton";
import { pipelinePayloadOf } from "../history";
import { mongoListCollections, mongoListDatabases, type CollectionDescriptor } from "../api";
import { MongoCollectionTab, type MongoTab } from "./MongoCollectionTab";
import { MongoDashboard } from "./MongoDashboard";
import { MongoExportModal, MongoImportModal } from "./MongoIoModals";
import { MongoPipelineTab, type MongoPipelineTabState } from "./MongoPipelineTab";
import { MongoSchemaMap } from "./MongoSchemaMap";
import { MongoSidebar } from "./MongoSidebar";
import {
  MongoCreateCollectionModal,
  MongoCreateDatabaseModal,
  MongoDropCollectionModal,
  MongoDropDatabaseModal,
  MongoEmptyDatabaseModal,
  MongoTruncateCollectionModal,
} from "./MongoDdlModals";
import { SidebarResizer } from "../../../../shared/ui/SidebarResizer";
import { useAutoRefresh } from "../../../settings/hooks/useAutoRefresh";
import { useMongoActiveDbStore, useMongoShellStore } from "../shellState";
import { useMongoTabsStore, mongoTabTitle, type MongoWorkspaceTab as Tab } from "../workspaceTabs";
// Shared chrome the Mongo slice REUSES (per MILESTONE_18: "do not re-style it").
// These classes live in other slices' CSS files; in a production build they're
// all bundled into one stylesheet, but `vite dev` only injects a file's CSS when
// its owning component mounts — so a Mongo-first session would be missing them
// (e.g. the Find tree's flex container collapses). Importing them here makes the
// Mongo workspace self-contained, like the Dynamo slice, in dev and prod alike.
import { AiAskTool } from "../../../assistant/components/AiAskTool";
import { AgentStatusChip } from "../../../agent_access/components/AgentStatusChip";
import { AiStatusChip } from "../../../assistant/components/AiStatusChip";
import { MaskStatusChip } from "../../../masking/components/MaskSwitches";
import { AiWorkspaceHost } from "../../../assistant/components/AiWorkspaceHost";
import type { AiAltAction } from "../../../assistant/components/AiPanel";
import { hostKey, useAssistantStore } from "../../../assistant/state";
import { stagesFromCommand } from "../pipeline";
import "../../../workspaces/components/WorkspaceContent.css"; // .tab-content, .empty-state
import "../../../workspaces/components/Sidebar.css"; // .sidebar, .schema-row/-btn/-pop, .table-item
import "../../../workspaces/components/TabBar.css"; // .tabbar, .tab, .tab-new
import "../../../workspaces/components/StatusBar.css"; // .statusbar, .ws-chip, .env-tag, .status-*
import "../../../workspaces/components/TableTab.css"; // .table-tab, .table-toolbar, .seg/.seg-btn
import "../../../workspaces/components/SqlEditorTab.css"; // .sql-error, .sql-hint, .sql-snippets, .snippet-chip
import "../../shared/styles/DataGrid.css"; // .datagrid, .dg-*, .cell-*
import "../../shared/styles/StructureView.css"; // .structure-table, .structure-card, .ddl-block, .tag
import "../../shared/styles/dashboard.css"; // .rdash-*
import "../../../console/components/SqlTerminalTab.css"; // .rcli-* terminal chrome
import "../../../export/components/ExportProgressModal.css"; // .export-*
import "../../../import/components/ImportModal.css"; // .import-*
import "../../shared/styles/dynamoShared.css"; // ddb grid family + dash-num/edit-dot/io shared with Dynamo
import "../../../console/components/TerminalPanel.css"; // docked mongosh panel chrome
// Mongo-specific (mg-*) styles load LAST so they win on any conflict.
import "./Mongo.css";
// Cross-engine mg-* + IO-modal overrides (shared with Cassandra) — load last.
import "../../shared/styles/mongoShared.css";
import { PaletteDialog } from "../../../workspaces/components/PaletteDialog";
import { nosqlCommands } from "../../../workspaces/nosqlPalette";
import { usePalette } from "../../../../shared/hooks/usePalette";

const TAB_ICON: Record<string, string> = {
  dashboard: "monitoring",
  collection: "folder_special",
  pipeline: "account_tree",
  map: "schema",
  processes: "monitor_heart",
  board: "draw",
};

// Unique per tab, not per module load — see the note in DynamoWorkspace: a
// restarting counter re-issues ids that open tabs still hold.
const nextId = (p: string) => "mg-" + p + "-" + crypto.randomUUID();

export function MongoWorkspace({ workspace }: { workspace: Workspace }) {
  const t = useT();
  // ⌘K / double-Shift / View → Command Palette.
  const [paletteOpen, setPaletteOpen] = usePalette();
  const setAiOpen = useAssistantStore((s) => s.setOpen);
  const closeWorkspace = useWorkspacesStore((state) => state.closeWorkspace);
  const handleId = workspace.handleId;
  const params = workspace.saved.params;
  const env = workspace.saved.env;
  const envColor = ENV_COLOR[env];
  const isProduction = env === "production";
  const detail = connectionDetail(params);
  const serverVersion = workspace.info.serverVersion;

  // mongosh docks as the shared bottom TerminalPanel (keyed by workspace id),
  // exactly like the SQL/Redis/Dynamo consoles — not a tab.
  const termLabel = shellLabel(workspace.saved.engine);
  const togglePanel = usePanelStore((s) => s.togglePanel);
  const setActiveDb = useMongoActiveDbStore((s) => s.setDb);

  // Tabs / active tab / selected db persist per-workspace (survive switching
  // away and back); collections/loading/version are transient and refetched on
  // mount.
  const ensureTabs = useMongoTabsStore((s) => s.ensure);
  const patchTabs = useMongoTabsStore((s) => s.patch);
  const tabState = useMongoTabsStore((s) => s.byWorkspace[workspace.id]);
  const tabs: Tab[] = tabState?.tabs ?? [{ id: "mg-dash", kind: "dashboard", title: "Dashboard" }];
  const activeId = tabState?.activeId ?? "mg-dash";
  const db = tabState?.db ?? "";

  const peekTabs = () => useMongoTabsStore.getState().byWorkspace[workspace.id]?.tabs ?? tabs;
  const setTabs = (next: Tab[] | ((ts: Tab[]) => Tab[])) =>
    patchTabs(workspace.id, { tabs: typeof next === "function" ? next(peekTabs()) : next });
  const setActiveId = (id: string) => patchTabs(workspace.id, { activeId: id });
  const setDb = (d: string) => patchTabs(workspace.id, { db: d });

  // Notebooks (mongosh cells), hosted in the workspace's `ui.tabs` and shown
  // after this workspace's own tabs. They run in the database they were opened on.
  const hosted = useHostedTabs({
    workspace,
    schema: db,
    activeId,
    setActiveId,
    onClosed: () => setActiveId(peekTabs()[peekTabs().length - 1]?.id ?? "mg-dash"),
  });

  // M33: database sub-workspaces, the Mongo counterpart of the SQL schema split.
  const { openedScopes, openScope } = useScopeWorkspaces(workspace);

  const [dbNames, setDbNames] = useState<string[]>([]);
  const [collections, setCollections] = useState<CollectionDescriptor[]>([]);
  // Collection lifecycle dialogs. Each holds its own target so the menu that
  // opened it can close immediately.
  const [createDb, setCreateDb] = useState(false);
  const [createColl, setCreateColl] = useState(false);
  const [emptyDb, setEmptyDb] = useState(false);
  const [dropDb, setDropDb] = useState(false);
  const [truncateColl, setTruncateColl] = useState<string | null>(null);
  const [dropColl, setDropColl] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  // An undo / redo on this connection wrote documents back: the open collection
  // tabs re-run their find, and the sidebar's counts reload (silently).
  const applied = useHistoryStore((s) => s.applied);

  const [exportJob, setExportJob] = useState<{ scope: "collection" | "all"; coll?: string } | null>(
    null,
  );
  const [importTarget, setImportTarget] = useState<{ coll: string | null } | null>(null);

  const loadCollections = useCallback(
    async (database: string, opts?: { silent?: boolean }) => {
      // A background refresh (auto-refresh timer, post-write, import) must NOT
      // flip `loading`: doing so swaps the sidebar list to a "Loading…" banner
      // and the dashboard to its placeholder on every tick, which reads as a
      // flicker. Only a foreground load (initial mount, db switch) shows the
      // loading state; a silent refresh swaps the data in place, keeping the
      // last-known collections visible until the new list arrives.
      const silent = opts?.silent ?? false;
      if (!silent) setLoading(true);
      setError(null);
      try {
        const list = await mongoListCollections(handleId, database);
        setCollections(list);
      } catch (e) {
        setError(isAppErrorPayload(e) ? e.message : t("mongo.listCollFail"));
        // Keep the last-known collections on a silent-refresh failure so the UI
        // shows stale data instead of blanking.
        if (!silent) setCollections([]);
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [handleId, t],
  );

  useEffect(() => {
    if (applied?.connectionId !== workspace.saved.id) return;
    setVersion((v) => v + 1);
    if (db) void loadCollections(db, { silent: true });
    // Keyed on the nonce: each apply refreshes once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [applied?.nonce]);

  // Initial load: databases → (persisted or default) db → its collections.
  // Reuses the persisted db when returning to a workspace so tabs + selection
  // are restored rather than reset.
  useEffect(() => {
    ensureTabs(workspace.id);
    let live = true;
    (async () => {
      try {
        const names = await mongoListDatabases(handleId);
        if (!live) return;
        setDbNames(names);
        const stored = useMongoTabsStore.getState().byWorkspace[workspace.id]?.db ?? "";
        // M33: a database sub-workspace opens ON its database. `stored` still
        // wins — the switcher stays enabled inside a sub-workspace and
        // switching must stick; this only places a freshly opened or restored
        // child, exactly like `homeSchema` does for SQL.
        const own = workspace.schema;
        const target = stored || (own && names.includes(own) ? own : "") || names[0] || "";
        if (!stored && target) setDb(target);
        if (target) void loadCollections(target);
        else setLoading(false);
      } catch (e) {
        if (!live) return;
        setError(isAppErrorPayload(e) ? e.message : t("mongo.listDbFail"));
        setLoading(false);
      }
    })();
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [handleId, loadCollections, workspace.id]);

  // Publish the selected database so the docked mongosh session seeds its prompt
  // with the db the user actually picked (not a re-derived first-listed one).
  useEffect(() => {
    if (db) setActiveDb(workspace.id, db);
  }, [db, workspace.id, setActiveDb]);

  // Drop this workspace's persisted state when it is CLOSED (not on a mere
  // switch): on unmount, prune only if the workspace is gone from the store.
  useEffect(() => {
    const wsId = workspace.id;
    return () => {
      const stillOpen = useWorkspacesStore.getState().workspaces.some((w) => w.id === wsId);
      if (stillOpen) return;
      useMongoTabsStore.getState().prune(wsId);
      useMongoActiveDbStore.getState().prune(wsId);
      const sessions = usePanelStore.getState().byWorkspace[wsId]?.sessions ?? [];
      useMongoShellStore.getState().pruneSessions(sessions.map((s) => s.id));
    };
  }, [workspace.id]);

  const collNames = collections.map((c) => c.name);
  const descOf = (name?: string) => collections.find((c) => c.name === name);
  const activeTab = tabs.find((t) => t.id === activeId);

  const openColl = (name: string) => {
    const ex = tabs.find((t) => t.kind === "collection" && (t as MongoTab).coll === name);
    if (ex) {
      setActiveId(ex.id);
      return;
    }
    const tab: MongoTab = {
      id: nextId(name),
      kind: "collection",
      coll: name,
      title: name,
      mode: "find",
      view: "tree",
    };
    setTabs((ts) => [...ts, tab]);
    setActiveId(tab.id);
  };
  const openSingleton = (kind: "dashboard" | "map" | "processes" | "board", title: string) => {
    const ex = tabs.find((t) => t.kind === kind);
    if (ex) {
      setActiveId(ex.id);
      return ex.id;
    }
    const tab = { id: nextId(kind), kind, title } as Tab;
    setTabs((ts) => [...ts, tab]);
    setActiveId(tab.id);
    return tab.id;
  };
  const openPipeline = () => {
    const cur = tabs.find((t) => t.id === activeId);
    const coll =
      cur && (cur.kind === "collection" || cur.kind === "pipeline")
        ? (cur as MongoTab | MongoPipelineTabState).coll
        : collNames[0];
    const tab: MongoPipelineTabState = {
      id: nextId("pipeline"),
      kind: "pipeline",
      title: "Aggregation" + (coll ? " · " + coll : ""),
      coll,
    };
    setTabs((ts) => [...ts, tab]);
    setActiveId(tab.id);
  };
  // The assistant's aggregate answer, opened as a new Aggregation tab with one
  // stage per pipeline entry — editable and run from the rail like any other.
  const aggregateAction: AiAltAction = {
    label: t("ai.mongo.buildPipeline"),
    icon: "account_tree",
    applies: (code) => stagesFromCommand(code) !== null,
    run: (code) => {
      const built = stagesFromCommand(code);
      if (!built) return;
      const tab: MongoPipelineTabState = {
        id: nextId("pipeline"),
        kind: "pipeline",
        title: "Aggregation · " + built.coll,
        coll: built.coll,
        stages: built.stages,
      };
      setTabs((ts) => [...ts, tab]);
      setActiveId(tab.id);
      setAiOpen(hostKey(workspace.id), false);
    },
  };
  // A pipeline from the run history reopens as a new Aggregation tab, on its
  // own database (switching to it first, which resets the tabs like any db
  // switch). Without a usable payload the drawer falls back to mongosh, whose
  // syntax the entry's text already is.
  const loadHistoryTab = (entry: HistoryEntry): boolean => {
    const p = pipelinePayloadOf(entry);
    if (!p) return false;
    if (p.db && p.db !== db) switchDb(p.db);
    const tab: MongoPipelineTabState = {
      id: nextId("pipeline"),
      kind: "pipeline",
      title: "Aggregation · " + p.coll,
      coll: p.coll,
      stages: p.stages,
    };
    setTabs((ts) => [...ts, tab]);
    setActiveId(tab.id);
    return true;
  };
  const toggleShell = () => togglePanel(workspace.id, termLabel);
  const updateTab = (id: string, patch: Partial<Tab>) =>
    setTabs((ts) => ts.map((t) => (t.id === id ? ({ ...t, ...patch } as Tab) : t)));
  const closeTab = (id: string) =>
    setTabs((ts) => {
      const idx = ts.findIndex((t) => t.id === id);
      const next = ts.filter((t) => t.id !== id);
      const fallback = next[Math.max(0, idx - 1)];
      if (id === activeId && fallback) setActiveId(fallback.id);
      return next;
    });

  /**
   * Close every tab showing `coll` — after a drop, those tabs point at a
   * collection the server no longer has, and leaving them open means the next
   * query fails with a driver error instead of the tab simply being gone.
   */
  const closeCollectionTabs = (coll: string) =>
    setTabs((ts) => {
      const next = ts.filter((t) => !(t.kind === "collection" && t.coll === coll));
      if (next.length === ts.length) return ts;
      // If the active tab was one of them, fall back to whatever remains
      // (the dashboard is never closable, so `next` is never empty).
      if (!next.some((t) => t.id === activeId)) setActiveId(next[next.length - 1]!.id);
      return next;
    });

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

  const switchDb = (d: string) => {
    setDb(d);
    setTabs([{ id: "mg-dash", kind: "dashboard", title: "Dashboard" }]);
    setActiveId("mg-dash");
    void loadCollections(d);
  };
  const refresh = () => {
    setVersion((v) => v + 1);
    // Manual refresh is user-initiated: show the loading state as click feedback.
    // Only the automatic/background paths (auto-refresh timer, post-write,
    // import) load silently to avoid the per-tick flicker.
    return loadCollections(db);
  };

  // Settings-driven auto-refresh: reload only the sidebar collection list (not
  // the version bump — that would re-run the active query/grid). The returned
  // flag spins the sidebar's refresh icon once per tick.
  const refreshSpinning = useAutoRefresh(() => void loadCollections(db, { silent: true }));

  // Title-bar View menu → "Running Processes" opens the operations tab (M26).
  useBtCmd("processes", () => openSingleton("processes", "Processes"));

  // Ctrl/⌘+` toggles the docked mongosh panel (VS Code convention, like the
  // other engines' consoles).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "`" && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        togglePanel(workspace.id, termLabel);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [togglePanel, workspace.id, termLabel]);

  // Scroll the active tab into view when it changes (newly-opened tabs past the
  // scrolled edge stay hidden otherwise).
  const activeTabRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    activeTabRef.current?.scrollIntoView({ inline: "nearest", block: "nearest" });
  }, [activeId]);

  return (
    <div className="workspace" data-screen-label={"MongoDB workspace: " + workspace.name}>
      <MongoSidebar
        workspaceName={workspace.name}
        workspaceColor={workspace.color}
        env={env}
        detail={detail}
        db={db}
        dbNames={dbNames}
        collections={collections}
        loading={loading}
        activeColl={activeTab?.kind === "collection" ? (activeTab as MongoTab).coll : null}
        onDbChange={switchDb}
        openedScopes={openedScopes}
        onOpenScopeWorkspace={openScope}
        onOpenColl={openColl}
        onOpenDashboard={() => openSingleton("dashboard", "Dashboard")}
        onOpenMap={() => openSingleton("map", "Schema map")}
        onOpenBoard={() => openSingleton("board", db)}
        onNewPipeline={openPipeline}
        onExportColl={(c) => setExportJob({ scope: "collection", coll: c })}
        onImportColl={(c) => setImportTarget({ coll: c })}
        onExportAll={() => setExportJob({ scope: "all" })}
        onCreateDb={() => setCreateDb(true)}
        onCreateColl={() => setCreateColl(true)}
        onEmptyDb={() => setEmptyDb(true)}
        onDropDb={() => setDropDb(true)}
        onTruncateColl={(c) => setTruncateColl(c)}
        onDropColl={(c) => setDropColl(c)}
        onRefresh={refresh}
        refreshing={refreshSpinning}
        onCloseWorkspace={() => closeWorkspace(workspace.id)}
      />
      <SidebarResizer />
      <div className="main-col">
        <div className="tabbar" data-screen-label="MongoDB tab bar">
          <div className="tabbar-tabs">
            {tabs.map((tab) => (
              <div
                key={tab.id}
                ref={tab.id === activeId ? activeTabRef : undefined}
                className={"tab" + (tab.id === activeId ? " active" : "")}
                onClick={() => setActiveId(tab.id)}
                onMouseDown={(e) => {
                  if (e.button === 1) {
                    e.preventDefault();
                    closeTab(tab.id);
                  }
                }}
                onContextMenu={(e) => tabMenu.onContextMenu(e, tab.id)}
                title={mongoTabTitle(tab)}
              >
                <Icon
                  name={TAB_ICON[tab.kind] ?? "circle"}
                  size={14}
                  style={{ color: tab.id === activeId ? "var(--accent)" : "var(--text-faint)" }}
                />
                <span className="tab-title">{mongoTabTitle(tab)}</span>
                {tab.kind !== "dashboard" ? (
                  <button
                    className="tab-close"
                    onClick={(e) => {
                      e.stopPropagation();
                      closeTab(tab.id);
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
          <button className="tab-new" onClick={openPipeline} title={t("mongo.newPipeline")}>
            <Icon name="add" size={16} />
          </button>
          <div className="tabbar-tools">
            <AiAskTool workspace={workspace} className="tabbar-tool" />
            {/* Icon-only, like the SQL tab bar's Terminal; the tooltip names it. */}
            <button
              type="button"
              className="tabbar-tool tabbar-tool-icon"
              onClick={toggleShell}
              title="mongosh (⌘` / Ctrl+`)"
              aria-label="mongosh"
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
            {/* Icon-only, immediately after mongosh — the slot the SQL, Redis
                and Cassandra tab bars give their processes toggle. */}
            <button
              type="button"
              className="tabbar-tool tabbar-tool-icon"
              title={t("mongo.processesTitle")}
              aria-label={t("mongo.processesTitle")}
              onClick={() => openSingleton("processes", "Processes")}
            >
              <Icon name="monitor_heart" size={15} />
            </button>
          </div>
          {tabMenu.element}
          {hosted.modal}
        </div>

        <div className="tab-content">
          <AiWorkspaceHost workspace={workspace} scope={db} altAction={aggregateAction} />
          <NoSqlQueryDrawers workspace={workspace} onLoadTab={loadHistoryTab} />
          {hosted.content}
          {tabs.map((tab) => (
            <div key={tab.id} style={{ display: tab.id === activeId ? "contents" : "none" }}>
              {tab.kind === "dashboard" ? (
                <MongoDashboard
                  db={db}
                  collections={collections}
                  serverVersion={serverVersion}
                  loading={loading}
                  error={error}
                />
              ) : tab.kind === "map" ? (
                <MongoSchemaMap
                  handleId={handleId}
                  db={db}
                  collections={collections}
                  onOpenColl={openColl}
                />
              ) : tab.kind === "board" ? (
                <SketchBoardTab
                  workspace={workspace}
                  tabId={tab.id}
                  scope={db}
                  isActive={tab.id === activeId}
                  onNameChange={(name) => {
                    if (tab.name !== name) updateTab(tab.id, { name } as Partial<Tab>);
                  }}
                />
              ) : tab.kind === "processes" ? (
                <ProcessesTab
                  handleId={handleId}
                  engine="mongodb"
                  env={env}
                  schemaName={db}
                  isActive={tab.id === activeId}
                />
              ) : tab.kind === "pipeline" ? (
                <MongoPipelineTab
                  workspaceId={workspace.id}
                  tab={tab as MongoPipelineTabState}
                  db={db}
                  handleId={handleId}
                  collNames={collNames}
                  isProduction={isProduction}
                  onUpdateTab={(p) => updateTab(tab.id, p as Partial<Tab>)}
                />
              ) : (
                <MongoCollectionTab
                  tab={tab as MongoTab}
                  db={db}
                  handleId={handleId}
                  descriptor={descOf((tab as MongoTab).coll)}
                  isProduction={isProduction}
                  version={version}
                  onUpdateTab={(p) => updateTab(tab.id, p as Partial<Tab>)}
                  onExport={(c) => setExportJob({ scope: "collection", coll: c })}
                  onImport={(c) => setImportTarget({ coll: c })}
                  onTruncate={(c) => setTruncateColl(c)}
                  onDrop={(c) => setDropColl(c)}
                  onDataChanged={() => void loadCollections(db, { silent: true })}
                />
              )}
            </div>
          ))}
        </div>
        {/* mongosh docks here (above the status bar), like the SQL/Redis/Dynamo
            consoles — only when open. */}
        <TerminalPanel workspace={workspace} />
      </div>

      <div className="statusbar" data-screen-label="MongoDB status bar">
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
          <Icon name="database" size={11} /> {db}
        </span>
        <div style={{ flex: 1 }} />
        {activeTab?.kind === "collection" && descOf((activeTab as MongoTab).coll) ? (
          <span className="status-dim">
            {t("mongo.statusDocs", {
              count: descOf((activeTab as MongoTab).coll)?.count.toLocaleString() ?? "0",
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
        <button
          type="button"
          className="status-btn"
          title="db.currentOp()"
          onClick={() => openSingleton("processes", "Processes")}
        >
          <Icon name="monitor_heart" size={13} /> {t("mongo.processesLabel")}
        </button>
        <ResourceMeter />
        <BuiltByCredit className="status-dim" />
      </div>

      {exportJob ? (
        <MongoExportModal
          scope={exportJob.scope}
          db={db}
          coll={exportJob.coll}
          handleId={handleId}
          collections={collections}
          env={env}
          onClose={() => setExportJob(null)}
        />
      ) : null}
      {importTarget ? (
        <MongoImportModal
          db={db}
          coll={importTarget.coll}
          handleId={handleId}
          collNames={collNames}
          onClose={() => setImportTarget(null)}
          onDone={() => {
            setImportTarget(null);
            void loadCollections(db, { silent: true });
          }}
        />
      ) : null}

      {/* Collection lifecycle. Each reloads the sidebar list on success; a drop
          also closes any tab still showing the collection that no longer
          exists. */}
      {createDb ? (
        <MongoCreateDatabaseModal
          handleId={handleId}
          existing={dbNames}
          onClose={() => setCreateDb(false)}
          onCreated={(name) => {
            // Add it to the switcher and go there: a database you just made
            // is the one you want to be in. Appended locally rather than
            // re-listing — `listDatabases` on some deployments lags a moment
            // behind a fresh create, and the name is already known.
            setDbNames((names) => (names.includes(name) ? names : [...names, name].sort()));
            switchDb(name);
          }}
        />
      ) : null}

      {createColl ? (
        <MongoCreateCollectionModal
          handleId={handleId}
          db={db}
          existing={collections.map((c) => c.name)}
          onClose={() => setCreateColl(false)}
          onCreated={(coll) => {
            void loadCollections(db, { silent: true });
            openColl(coll);
          }}
        />
      ) : null}

      {truncateColl ? (
        <MongoTruncateCollectionModal
          handleId={handleId}
          db={db}
          coll={truncateColl}
          count={collections.find((c) => c.name === truncateColl)?.count ?? null}
          env={env}
          onClose={() => setTruncateColl(null)}
          onTruncated={() => void loadCollections(db, { silent: true })}
        />
      ) : null}

      {dropColl ? (
        <MongoDropCollectionModal
          handleId={handleId}
          db={db}
          coll={dropColl}
          env={env}
          onClose={() => setDropColl(null)}
          onDropped={(coll) => {
            closeCollectionTabs(coll);
            void loadCollections(db, { silent: true });
          }}
        />
      ) : null}

      {dropDb ? (
        <MongoDropDatabaseModal
          handleId={handleId}
          db={db}
          collections={collections.map((c) => c.name)}
          env={env}
          onClose={() => setDropDb(false)}
          onDropped={(name) => {
            // The database this workspace was on no longer exists: drop it from
            // the switcher and move to whatever is left, so nothing keeps
            // querying a namespace the server has forgotten.
            const rest = dbNames.filter((n) => n !== name);
            setDbNames(rest);
            if (rest[0]) switchDb(rest[0]);
          }}
        />
      ) : null}

      {emptyDb ? (
        <MongoEmptyDatabaseModal
          handleId={handleId}
          db={db}
          collections={collections.map((c) => c.name)}
          env={env}
          onClose={() => setEmptyDb(false)}
          onEmptied={() => {
            collections.forEach((c) => closeCollectionTabs(c.name));
            void loadCollections(db, { silent: true });
          }}
        />
      ) : null}
      {paletteOpen ? (
        <PaletteDialog
          placeholder={t("ws.palette.placeholder")}
          onClose={() => setPaletteOpen(false)}
          commands={nosqlCommands(
            collections.map((c) => ({
              id: "coll-" + c.name,
              icon: "folder",
              label: c.name,
              hint: t("ws.palette.collection"),
              run: () => openColl(c.name),
            })),
            {
              shell: termLabel,
              openShell: () => usePanelStore.getState().openPanel(workspace.id, termLabel),
              extra: [
                {
                  id: "new-aggregation",
                  icon: "account_tree",
                  label: t("mongo.newAggregation"),
                  run: openPipeline,
                },
                {
                  id: "dashboard",
                  icon: "monitoring",
                  label: t("ws.palette.dashboard"),
                  run: () => openSingleton("dashboard", "Dashboard"),
                },
                {
                  id: "map",
                  icon: "schema",
                  label: t("menu.view.schemaMap"),
                  run: () => openSingleton("map", "Schema map"),
                },
                {
                  id: "board",
                  icon: "draw",
                  label: t("menu.file.brainstormBoard"),
                  run: () => openSingleton("board", db),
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
