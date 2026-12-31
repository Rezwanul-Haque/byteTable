// Elasticsearch workspace shell — the sibling of the other engine workspaces
// the App routes to when a connection's kind is "elasticsearch". Same frame
// (sidebar | tab bar + content | status bar).
//
// Indices is the home tab: first, and never closed. A new workspace also opens
// on the index that holds the most. Every index, data stream and alias has one
// tab of its own; the cluster has one. The REST console docks below.
//
// Shortcuts: Ctrl/⌘+` toggles the console, ⌘F the filters, ⌘S saves staged
// edits, ⌘W closes the active tab (never the home tab), ⌘K opens the palette.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { appErrorMessage } from "../../../../shared/api/error";
import { usePalette } from "../../../../shared/hooks/usePalette";
import { useTabMenu } from "../../../../shared/hooks/useTabMenu";
import { useT } from "../../../../shared/i18n/useT";
import { Btn } from "../../../../shared/ui/Btn";
import { BuiltByCredit } from "../../../../shared/ui/BuiltByCredit";
import { ENV_COLOR } from "../../../../shared/ui/envColors";
import { Icon } from "../../../../shared/ui/Icon";
import { ReadOnlyTag } from "../../../../shared/ui/ReadOnlyTag";
import { SidebarResizer } from "../../../../shared/ui/SidebarResizer";
import { useToast } from "../../../../shared/ui/toastContext";
import { ResourceMeter } from "../../../app_metrics/components/ResourceMeter";
import { AiAskTool } from "../../../assistant/components/AiAskTool";
import { AgentStatusChip } from "../../../agent_access/components/AgentStatusChip";
import { AiStatusChip } from "../../../assistant/components/AiStatusChip";
import { AiWorkspaceHost } from "../../../assistant/components/AiWorkspaceHost";
import { HistoryStatusChip } from "../../../change_history/components/HistoryStatusChip";
import { useHistoryStore } from "../../../change_history/state";
import { connectionDetail } from "../../../connections/api";
import { TerminalPanel } from "../../../console/components/TerminalPanel";
import { shellLabel, usePanelStore } from "../../../console/state";
import { MaskStatusChip } from "../../../masking/components/MaskSwitches";
import { useAutoRefresh } from "../../../settings/hooks/useAutoRefresh";
import { PaletteDialog, type PaletteCommand } from "../../../workspaces/components/PaletteDialog";
import { agentCommands } from "../../../workspaces/nosqlPalette";
import { useHostedTabs } from "../../../workspaces/hooks/useHostedTabs";
import { useWorkspacesStore } from "../../../workspaces/state";
import type { Workspace } from "../../../workspaces/types";
import { MnModal } from "../../minio/components/MnBits";
import { esOverview, isDenied } from "../api";
import { EsContext, type Action, type EsContextValue } from "../context";
import { firstToOpen, infoOf, KIND_ICON, listed } from "../names";
import {
  closeTab as closeEsTab,
  HOME,
  initialEsState,
  openCluster,
  openName,
  useEsStore,
  type EsTab,
  type EsView,
} from "../workspaceTabs";
import { EsHealth } from "./EsBits";
import { EsClusterTab } from "./EsClusterTab";
import { EsNewIndex } from "./EsDialogs";
import { EsIndexTab } from "./EsIndexTab";
import { EsIndicesTab } from "./EsIndicesTab";
import { EsSidebar } from "./EsSidebar";
// Shared chrome this slice reuses, imported here so the workspace is styled on
// its own in `vite dev` and in the bundle alike.
import "../../../workspaces/components/WorkspaceContent.css";
import "../../../workspaces/components/Sidebar.css";
import "../../../workspaces/components/TabBar.css";
import "../../../workspaces/components/StatusBar.css";
import "../../../workspaces/components/TableTab.css"; // .table-toolbar / .seg / .col-pop
import "../../sql/components/FilterPanel.css"; // .filter-*
import "../../shared/styles/DataGrid.css"; // .save-bar
import "../../../settings/components/SettingsModal.css"; // .set-switch
import "../../shared/styles/CellEditors.css"; // .jx-* JSON colours
import "../../../workspaces/components/SqlEditorTab.css"; // .snippet-chip
import "../../../console/components/SqlTerminalTab.css"; // .rcli-* terminal chrome
import "../../../console/components/TerminalPanel.css";
import "../../typesense/components/Typesense.css"; // .ts-cluster-pill
import "../../consul/components/Consul.css"; // .ckv-* bar, footer, notes, fields; .cs-table
import "../../minio/components/Minio.css"; // .mn-* cards and rows
import "./Elasticsearch.css";

const INITIAL = initialEsState();

export function ElasticWorkspace({ workspace }: { workspace: Workspace }) {
  const t = useT();
  const toast = useToast();
  const [paletteOpen, setPaletteOpen] = usePalette();
  const closeWorkspace = useWorkspacesStore((s) => s.closeWorkspace);
  const openPanel = usePanelStore((s) => s.openPanel);
  const togglePanel = usePanelStore((s) => s.togglePanel);
  const termLabel = shellLabel("elasticsearch");
  const { id: wsId, handleId, readOnly } = workspace;
  const env = workspace.saved.env;
  const envColor = ENV_COLOR[env];
  const params = workspace.saved.params;
  const signIn = params.engine === "elasticsearch" ? params.auth.mode : "none";

  const ensure = useEsStore((s) => s.ensure);
  const patch = useEsStore((s) => s.patch);
  const st = useEsStore((s) => s.byWorkspace[wsId]) ?? INITIAL;
  const { tabs, activeId, overview: all, rev, denied, showHidden } = st;
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [newIndex, setNewIndex] = useState(false);
  /** What to do once the user agrees to lose staged edits. */
  const [leaving, setLeaving] = useState<{ count: number; go: () => void } | null>(null);

  const read = useCallback(async () => {
    const next = await esOverview(handleId);
    patch(wsId, (s) => {
      const first = s.started ? null : firstToOpen(next);
      return { overview: next, started: true, ...(first ? openName(s, first) : {}) };
    });
    setError(null);
  }, [handleId, wsId, patch]);
  useEffect(() => {
    ensure(wsId);
    let live = true;
    setLoading(true);
    read()
      .catch((e: unknown) => {
        if (live) setError(appErrorMessage(e, t("elastic.err.unreachable")));
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
    // `rev` asks for it again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [read, rev]);
  const changed = useCallback(() => patch(wsId, (s) => ({ rev: s.rev + 1 })), [patch, wsId]);
  // Settings → Auto-refresh. Only the lists: an open page of documents stays.
  const spinning = useAutoRefresh(() => void read().catch(() => {}));

  // An undo or redo on this connection wrote documents: read them again.
  const undone = useHistoryStore((s) => s.applied);
  useEffect(() => {
    if (undone?.connectionId === workspace.saved.id) changed();
    // Keyed on the nonce: each one refreshes once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [undone?.nonce]);

  // Drop this workspace's state when it is CLOSED, not on a mere switch.
  useEffect(
    () => () => {
      const open = useWorkspacesStore.getState().workspaces.some((w) => w.id === wsId);
      if (!open) useEsStore.getState().prune(wsId);
    },
    [wsId],
  );

  // -- tabs --------------------------------------------------------------------
  const setActiveId = (id: string) => patch(wsId, { activeId: id });
  const hosted = useHostedTabs({
    workspace,
    schema: "",
    activeId,
    setActiveId,
    onClosed: () => setActiveId(useEsStore.getState().byWorkspace[wsId]?.tabs.at(-1)?.id ?? HOME),
  });
  const open = useCallback(
    (name: string, view?: EsView) => patch(wsId, (s) => openName(s, name, view)),
    [patch, wsId],
  );
  const drop = (ids: string[]) => ids.forEach((id) => patch(wsId, (s) => closeEsTab(s, id)));
  /** Run `go`, asking first when these tabs hold edits that are not saved. */
  const leave = (ids: string[], go: () => void) => {
    const docs = useEsStore.getState().byWorkspace[wsId]?.docs ?? {};
    const count = ids.reduce((n, id) => n + Object.keys(docs[id]?.staged ?? {}).length, 0);
    if (count) setLeaving({ count, go });
    else go();
  };
  const closeTabs = (ids: string[]) => leave(ids, () => drop(ids));
  const close = () =>
    leave(
      tabs.map((x) => x.id),
      () => closeWorkspace(wsId),
    );
  const gone = (name: string) => {
    const tab = tabs.find((x) => x.target === name);
    if (tab) drop([tab.id]);
  };

  const ctx = useMemo<EsContextValue | null>(() => {
    if (!all) return null;
    const refuse = (action: Action, target: string, why: string) =>
      patch(wsId, (s) => ({ denied: { ...s.denied, [action + ":" + target]: why } }));
    return {
      workspaceId: wsId,
      handleId,
      production: env === "production",
      signIn,
      all,
      rev,
      blocked: (action, target = "") =>
        readOnly ? t("elastic.readOnly") : (denied[action + ":" + target] ?? null),
      refuse,
      attempt: async (action, target, change, said) => {
        try {
          await change();
          toast(said, "ok");
          changed();
          return true;
        } catch (e) {
          const why = appErrorMessage(e, t("elastic.err.failed"));
          if (isDenied(e)) refuse(action, target, why);
          toast(why, "err");
          return false;
        }
      },
      changed,
      open,
      copy: (text, said) =>
        void navigator.clipboard.writeText(text).then(
          () => toast(said, "ok"),
          () => toast(t("uix.copy.fail"), "err"),
        ),
    };
  }, [all, rev, denied, readOnly, wsId, handleId, env, signIn, patch, changed, open, toast, t]);

  // ⌘W reads the tabs through a ref, so the listener is added once.
  const closeActive = useRef(() => {});
  useEffect(() => {
    closeActive.current = () => {
      if (tabs.some((x) => x.id === activeId)) closeTabs([activeId]);
      else hosted.close(activeId);
    };
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "`") {
        e.preventDefault();
        togglePanel(wsId, termLabel);
      } else if (e.metaKey && e.key.toLowerCase() === "w") {
        if (useEsStore.getState().byWorkspace[wsId]?.activeId === HOME) return;
        e.preventDefault();
        closeActive.current();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [wsId, togglePanel, termLabel]);

  const tabMenu = useTabMenu({
    ids: [...tabs.map((x) => x.id), ...hosted.tabs.map((x) => x.id)],
    close: (ids) => {
      const own = ids.filter((id) => tabs.some((x) => x.id === id));
      const others = ids.filter((id) => !own.includes(id));
      if (own.length) closeTabs(own);
      if (others.length) hosted.close(others);
    },
    canClose: (id) => id !== HOME,
  });
  const titleOf = (tab: EsTab) =>
    tab.kind === "name"
      ? (tab.target ?? "")
      : t(tab.kind === "cluster" ? "elastic.cluster.title" : "elastic.indices");
  const iconOf = (tab: EsTab) => {
    if (tab.kind !== "name") return tab.kind === "cluster" ? "hub" : "view_list";
    const info = all && infoOf(all, tab.target ?? "");
    return KIND_ICON[info?.kind ?? "index"];
  };
  const strip = [
    ...tabs.map((x) => ({
      id: x.id,
      title: titleOf(x),
      icon: iconOf(x),
      close: x.id === HOME ? null : () => closeTabs([x.id]),
    })),
    ...hosted.tabs.map((x) => ({
      id: x.id,
      title: hosted.labelOf(x),
      icon: hosted.iconOf(x),
      close: () => hosted.close(x.id),
    })),
  ];
  const activeRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    activeRef.current?.scrollIntoView({ inline: "nearest", block: "nearest" });
  }, [activeId]);
  const active = tabs.find((x) => x.id === activeId);

  const showConsole = () => openPanel(wsId, termLabel);
  const showCluster = () => patch(wsId, openCluster);
  const setShowHidden = (show: boolean) => patch(wsId, { showHidden: show });
  const canCreate = readOnly ? t("elastic.readOnly") : (denied["create:"] ?? null);

  const commands = useMemo<PaletteCommand[]>(() => {
    if (!paletteOpen) return [];
    const lists = all ? listed(all, "", showHidden) : { streams: [], indices: [], aliases: [] };
    const go = (kind: "index" | "stream" | "alias", names: { name: string }[]) =>
      names.map((x) => ({
        id: kind + "-" + x.name,
        icon: KIND_ICON[kind],
        label: x.name,
        hint: t(`elastic.kind.${kind}`),
        run: () => open(x.name),
      }));
    return [
      ...go("stream", lists.streams),
      ...go("index", lists.indices),
      ...go("alias", lists.aliases),
      { id: "home", icon: "view_list", label: t("elastic.indices"), run: () => setActiveId(HOME) },
      { id: "cluster", icon: "hub", label: t("elastic.cluster.title"), run: showCluster },
      ...(canCreate === null
        ? [
            {
              id: "new-index",
              icon: "add",
              label: t("elastic.new.title"),
              run: () => setNewIndex(true),
            },
          ]
        : []),
      {
        id: "console",
        icon: "terminal",
        label: t("elastic.con.title"),
        hint: "Ctrl+`",
        run: showConsole,
      },
      ...agentCommands(),
      {
        id: "history",
        icon: "history",
        label: t("history.tabTitle"),
        run: () => useWorkspacesStore.getState().openHistoryTab({ focus: "latest" }),
      },
      {
        id: "close-workspace",
        icon: "power_settings_new",
        label: t("elastic.palette.close", { name: workspace.name }),
        run: close,
      },
    ];
    // Built when the palette opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paletteOpen]);

  const health = all?.health;
  const visible = all ? listed(all, "", false).indices.length : 0;
  const docs = all?.indices.reduce((n, i) => n + (i.system ? 0 : (i.docs ?? 0)), 0) ?? 0;
  return (
    <div className="workspace" data-screen-label={"Elasticsearch workspace: " + workspace.name}>
      <EsSidebar
        workspace={workspace}
        detail={connectionDetail(params)}
        all={all}
        current={active?.target ?? null}
        clusterOpen={active?.kind === "cluster"}
        showHidden={showHidden}
        canCreate={canCreate}
        refreshing={loading || spinning}
        onShowHidden={setShowHidden}
        onOpen={open}
        onOpenCluster={showCluster}
        onNewIndex={() => setNewIndex(true)}
        onRefresh={changed}
        onOpenConsole={showConsole}
        onClose={close}
      />
      <SidebarResizer />
      <div className="main-col">
        <div className="tabbar" data-screen-label="Elasticsearch tab bar">
          <div className="tabbar-tabs" role="tablist">
            {strip.map((x) => {
              const on = x.id === activeId;
              return (
                <div
                  key={x.id}
                  ref={on ? activeRef : undefined}
                  role="tab"
                  aria-selected={on}
                  tabIndex={on ? 0 : -1}
                  className={"tab" + (on ? " active" : "")}
                  title={x.title}
                  onClick={() => setActiveId(x.id)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") setActiveId(x.id);
                  }}
                  onMouseDown={(e) => {
                    if (e.button === 1 && x.close) {
                      e.preventDefault();
                      x.close();
                    }
                  }}
                  onContextMenu={(e) => tabMenu.onContextMenu(e, x.id)}
                >
                  <Icon
                    name={x.icon}
                    size={14}
                    style={{ color: on ? "var(--accent)" : "var(--text-faint)" }}
                  />
                  <span className="tab-title">{x.title}</span>
                  {x.close ? (
                    <button
                      type="button"
                      className="tab-close"
                      aria-label={t("elastic.tab.close", { name: x.title })}
                      onClick={(e) => {
                        e.stopPropagation();
                        x.close?.();
                      }}
                    >
                      <Icon name="close" size={12} />
                    </button>
                  ) : null}
                </div>
              );
            })}
          </div>
          <div className="tabbar-tools">
            <AiAskTool workspace={workspace} className="tabbar-tool" />
            <button
              type="button"
              className="tabbar-tool tabbar-tool-icon"
              onClick={() => togglePanel(wsId, termLabel)}
              title={t("elastic.con.toolTitle")}
              aria-label={t("elastic.con.toolTitle")}
            >
              <Icon name="terminal" size={15} />
            </button>
          </div>
          {tabMenu.element}
          {hosted.modal}
        </div>

        <div className="tab-content">
          {/* The assistant writes requests for the console below; it reads names
              and fields. */}
          <AiWorkspaceHost workspace={workspace} scope="" />
          {hosted.content}
          {ctx ? (
            <EsContext.Provider value={ctx}>
              {tabs.map((tab) => {
                const showing = tab.id === activeId;
                return (
                  <div
                    key={tab.id}
                    role="tabpanel"
                    style={{ display: showing ? "contents" : "none" }}
                  >
                    {tab.kind === "name" ? (
                      <EsIndexTab tab={tab} showing={showing} onGone={gone} />
                    ) : tab.kind === "cluster" ? (
                      <EsClusterTab showHidden={showHidden} />
                    ) : (
                      <EsIndicesTab
                        showHidden={showHidden}
                        onShowHidden={setShowHidden}
                        onNewIndex={() => setNewIndex(true)}
                        onGone={gone}
                      />
                    )}
                  </div>
                );
              })}
              {newIndex ? (
                <EsNewIndex
                  onClose={() => setNewIndex(false)}
                  onDone={(name) => {
                    setNewIndex(false);
                    // Its fields come first: a type cannot be changed later.
                    void read()
                      .catch(() => {})
                      .then(() => open(name, "mapping"));
                  }}
                />
              ) : null}
            </EsContext.Provider>
          ) : error ? (
            <div className="cs-denied" role="alert">
              <Icon name="error" size={26} style={{ color: "var(--danger)" }} />
              <b>{t("elastic.err.unreachable")}</b>
              <span>{error}</span>
              <Btn onClick={changed}>{t("elastic.retry")}</Btn>
            </div>
          ) : (
            <div className="cs-loading">{t("elastic.loading")}</div>
          )}
        </div>
        <TerminalPanel workspace={workspace} />
      </div>

      <div className="statusbar" data-screen-label="Elasticsearch status bar">
        <span className="ws-chip" style={{ background: workspace.color }} />
        <span className="status-strong">{workspace.name}</span>
        <span
          className="env-tag"
          style={{ color: envColor, borderColor: envColor + "66", background: envColor + "14" }}
        >
          {env}
        </span>
        {readOnly ? <ReadOnlyTag /> : null}
        {all ? <span className="status-dim">{all.cluster.name}</span> : null}
        {health ? (
          <>
            <span className="status-dim">
              <EsHealth health={health.status} label />
            </span>
            <span className="status-dim">
              <Icon name="dns" size={11} /> {t("elastic.count.nodes", { count: health.nodes })}
            </span>
          </>
        ) : null}
        {all ? (
          <>
            <span className="status-dim">
              <Icon name="table_rows" size={11} /> {t("elastic.count.indices", { count: visible })}
            </span>
            <span className="status-dim">
              <Icon name="description" size={11} /> {t("elastic.count.docs", { count: docs })}
            </span>
          </>
        ) : null}
        <div style={{ flex: 1 }} />
        {health?.unassignedShards ? (
          <span className="status-dim" style={{ color: "var(--warn)" }}>
            <Icon name="warning" size={11} />{" "}
            {t("elastic.count.unassigned", { count: health.unassignedShards })}
          </span>
        ) : null}
        {health ? (
          <span className="status-dim">
            {t("elastic.count.shards", { count: health.activeShards })}
          </span>
        ) : null}
        <span className="status-dim">Elasticsearch {workspace.info.serverVersion}</span>
        <AiStatusChip conn={{ id: workspace.saved.id, env, name: workspace.saved.name }} />
        <HistoryStatusChip connectionId={workspace.saved.id} />
        {/* Whether AI agents may read this connection; opens what they did. */}
        <AgentStatusChip connection={workspace.saved} />
        <MaskStatusChip />
        <ResourceMeter />
        <BuiltByCredit className="status-dim" />
      </div>

      {leaving ? (
        <MnModal title={t("elastic.leave.title")} onClose={() => setLeaving(null)} width={440}>
          <p className="cs-modal-p">{t("elastic.leave.text", { count: leaving.count })}</p>
          <div className="modal-actions">
            <Btn variant="text" onClick={() => setLeaving(null)}>
              {t("common.cancel")}
            </Btn>
            <Btn
              variant="filled"
              onClick={() => {
                const { go } = leaving;
                setLeaving(null);
                go();
              }}
            >
              {t("elastic.leave.go")}
            </Btn>
          </div>
        </MnModal>
      ) : null}
      {paletteOpen ? (
        <PaletteDialog
          commands={commands}
          placeholder={t("elastic.palette.placeholder")}
          onClose={() => setPaletteOpen(false)}
        />
      ) : null}
    </div>
  );
}
