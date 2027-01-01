// Consul workspace shell — the sibling of the other engine workspaces the App
// routes to when a connection's kind is "consul". Same frame (sidebar | tab
// bar + content | status bar).
//
// Key-value is the home of the workspace: its tab is created first, sits
// first and cannot be closed, and the sidebar is the key tree. Services,
// nodes, health, intentions, sessions and ACL are singleton tabs opened from
// the sidebar; a service opens in a tab of its own.
//
// Shortcuts: Ctrl/⌘+` toggles the HTTP API console, ⌘⇧K shows key-value,
// ⌘W closes the active tab (never the home tab).

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useT } from "../../../../shared/i18n/useT";
import { Btn } from "../../../../shared/ui/Btn";
import { BuiltByCredit } from "../../../../shared/ui/BuiltByCredit";
import { ENV_COLOR } from "../../../../shared/ui/envColors";
import { Icon } from "../../../../shared/ui/Icon";
import { ReadOnlyTag } from "../../../../shared/ui/ReadOnlyTag";
import { SidebarResizer } from "../../../../shared/ui/SidebarResizer";
import { useToast } from "../../../../shared/ui/toastContext";
import { usePalette } from "../../../../shared/hooks/usePalette";
import { useTabMenu } from "../../../../shared/hooks/useTabMenu";
import { ResourceMeter } from "../../../app_metrics/components/ResourceMeter";
import { HistoryStatusChip } from "../../../change_history/components/HistoryStatusChip";
import { useHistoryStore } from "../../../change_history/state";
import { connectionDetail } from "../../../connections/api";
import { TerminalPanel } from "../../../console/components/TerminalPanel";
import { shellLabel, usePanelStore } from "../../../console/state";
import { useAutoRefresh } from "../../../settings/hooks/useAutoRefresh";
import { PaletteDialog, type PaletteCommand } from "../../../workspaces/components/PaletteDialog";
import { useHostedTabs } from "../../../workspaces/hooks/useHostedTabs";
import { useWorkspacesStore } from "../../../workspaces/state";
import type { Workspace } from "../../../workspaces/types";
import {
  consulAclTokens,
  consulAgent,
  consulChecks,
  consulDatacenters,
  consulIntentions,
  consulKvCanWrite,
  consulNodes,
  consulServices,
  consulSessions,
  isUnsupported,
  type AgentInfo,
} from "../api";
import { useKvData } from "../hooks/useKvData";
import { isMarker, kvCount, kvTarget, leafOf } from "../kv";
import {
  closeCsTab,
  KV_TAB_ID,
  TAB_ICON,
  TAB_TITLE,
  useCsTabsStore,
  type CsTab,
  type CsTabKind,
} from "../workspaceTabs";
import { CkvModal } from "./CkvBits";
import {
  ConsulAclTab,
  ConsulHealthTab,
  ConsulIntentionsTab,
  ConsulNodesTab,
  ConsulSessionsTab,
} from "./CsClusterTabs";
import { ConsulDashboard, ConsulServiceTab } from "./CsServiceTabs";
import { ConsulKvTab } from "./ConsulKvTab";
import { ConsulSidebar, type NavCounts } from "./ConsulSidebar";
// Shared chrome the Consul slice REUSES (importing the owning components' CSS
// keeps the workspace self-contained in `vite dev` and prod alike).
import "../../../workspaces/components/WorkspaceContent.css";
import "../../../workspaces/components/Sidebar.css";
import "../../../workspaces/components/TabBar.css";
import "../../../workspaces/components/StatusBar.css";
import "../../../workspaces/components/TableTab.css"; // .seg / .seg-btn
import "../../../workspaces/components/SqlEditorTab.css"; // .snippet-chip
import "../../shared/styles/dashboard.css"; // .rdash-*
import "../../shared/styles/CellEditors.css"; // .jx-* JSON colours
import "../../../console/components/SqlTerminalTab.css"; // .rcli-* terminal chrome
import "../../../console/components/TerminalPanel.css";
import "./Consul.css";
import { AiAskTool } from "../../../assistant/components/AiAskTool";
import { AiStatusChip } from "../../../assistant/components/AiStatusChip";
import { AiWorkspaceHost } from "../../../assistant/components/AiWorkspaceHost";

type SingletonKind = Exclude<CsTabKind, "kv" | "service">;

/** A count, or null when the ACL token may not read it. Any other failure
 *  leaves the count blank rather than claiming zero. */
const countOf = async <T,>(load: Promise<T[]>): Promise<number | null | undefined> => {
  try {
    return (await load).length;
  } catch (e) {
    return isUnsupported(e) ? null : undefined;
  }
};

export function ConsulWorkspace({ workspace }: { workspace: Workspace }) {
  const t = useT();
  const toast = useToast();
  const [paletteOpen, setPaletteOpen] = usePalette();
  const closeWorkspace = useWorkspacesStore((s) => s.closeWorkspace);
  const openPanel = usePanelStore((s) => s.openPanel);
  const togglePanel = usePanelStore((s) => s.togglePanel);
  const termLabel = shellLabel("consul");
  const handleId = workspace.handleId;
  const env = workspace.saved.env;
  const envColor = ENV_COLOR[env];
  const params = workspace.saved.params;
  const detail = connectionDetail(params);
  const configuredDc = params.engine === "consul" ? (params.datacenter ?? "") : "";

  const ensureTabs = useCsTabsStore((s) => s.ensure);
  const patchTabs = useCsTabsStore((s) => s.patch);
  const tabState = useCsTabsStore((s) => s.byWorkspace[workspace.id]);
  const tabs: CsTab[] = tabState?.tabs ?? [{ id: KV_TAB_ID, kind: "kv" }];
  const activeId = tabState?.activeId ?? KV_TAB_ID;
  const dcName = tabState?.dc ?? "";
  const kvPath = tabState?.kvPath ?? "";
  const kvSel = tabState?.kvSel ?? null;
  const kvNonce = tabState?.kvNonce ?? 0;
  const peek = () => useCsTabsStore.getState().byWorkspace[workspace.id];

  const [agent, setAgent] = useState<AgentInfo | null>(null);
  const [datacenters, setDatacenters] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [counts, setCounts] = useState<NavCounts>({});
  const [reloadKey, setReloadKey] = useState(0);
  const [newKeyNonce, setNewKeyNonce] = useState(0);
  // Whether the ACL token may write the open key or folder. `null`: not known yet.
  const [tokenCanWrite, setTokenCanWrite] = useState<boolean | null>(null);

  // The agent, and the datacenter the workspace opens on: the one it was on
  // last, else the one named on the connection, else the agent's own.
  useEffect(() => {
    ensureTabs(workspace.id);
    let live = true;
    void (async () => {
      try {
        const info = await consulAgent(handleId);
        if (!live) return;
        setAgent(info);
        const stored = useCsTabsStore.getState().byWorkspace[workspace.id]?.dc ?? "";
        if (!stored) patchTabs(workspace.id, { dc: configuredDc || info.datacenter });
        const list = await consulDatacenters(handleId).catch(() => [info.datacenter]);
        if (live) setDatacenters(list.length ? list : [info.datacenter]);
      } catch (e) {
        if (live) setError(isAppError(e) ? e.message : t("consul.ws.unreachable"));
      }
    })();
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [handleId, workspace.id]);

  // Drop this workspace's persisted tab state when it is CLOSED (not on a mere
  // switch): on unmount, prune only if the workspace is gone from the store.
  useEffect(() => {
    const wsId = workspace.id;
    return () => {
      const stillOpen = useWorkspacesStore.getState().workspaces.some((w) => w.id === wsId);
      if (!stillOpen) useCsTabsStore.getState().prune(wsId);
    };
  }, [workspace.id]);

  // `undefined` asks for the agent's own datacenter, which saves Consul a
  // forward when that is the one in view.
  const dc = dcName && agent && dcName !== agent.datacenter ? dcName : undefined;
  const ready = !!agent && !!dcName;
  const kv = useKvData(handleId, dc, ready);
  const { refresh: refreshKeys } = kv;

  // Keys changed outside the key-value tab (the API console): read them again.
  const seenNonce = useRef(kvNonce);
  useEffect(() => {
    if (kvNonce === seenNonce.current) return;
    seenNonce.current = kvNonce;
    void refreshKeys();
    setReloadKey((k) => k + 1);
  }, [kvNonce, refreshKeys]);

  const loadCounts = useCallback(async () => {
    if (!ready) return;
    const [services, nodes, checks, intentions, sessions, tokens] = await Promise.all([
      countOf(consulServices(handleId, dc)),
      countOf(consulNodes(handleId, dc)),
      consulChecks(handleId, dc)
        .then((list) => list.filter((c) => c.status !== "passing").length)
        .catch((e: unknown) => (isUnsupported(e) ? null : undefined)),
      countOf(consulIntentions(handleId, dc)),
      countOf(consulSessions(handleId, dc)),
      countOf(consulAclTokens(handleId, dc)),
    ]);
    setCounts({ services, nodes, failing: checks, intentions, sessions, tokens });
  }, [ready, handleId, dc]);
  useEffect(() => {
    setCounts({});
    void loadCounts();
  }, [loadCounts]);

  // Whether the token may write here. Asked for the open key, or the open
  // folder: a policy can grant one prefix and not another.
  const writeTarget = kvSel ?? kvPath;
  useEffect(() => {
    if (!ready) return;
    let live = true;
    consulKvCanWrite(handleId, dc, writeTarget)
      .then((ok) => {
        if (live) setTokenCanWrite(ok);
      })
      .catch(() => {
        // Not known: the write itself is then the test.
        if (live) setTokenCanWrite(true);
      });
    return () => {
      live = false;
    };
  }, [ready, handleId, dc, writeTarget]);

  const readOnlyReason = workspace.readOnly
    ? t("consul.kv.ro.workspace")
    : tokenCanWrite === false
      ? t("consul.kv.ro.token")
      : null;

  // -- navigation ------------------------------------------------------------
  const setActiveId = (id: string) => patchTabs(workspace.id, { activeId: id });

  // The Change history tab, hosted in the workspace's `ui.tabs` and shown
  // after this workspace's own tabs, as in the other engine workspaces.
  const hosted = useHostedTabs({
    workspace,
    schema: "",
    activeId,
    setActiveId,
    onClosed: () => setActiveId(KV_TAB_ID),
  });
  // An undo or redo on this connection wrote keys back: read them again.
  const applied = useHistoryStore((s) => s.applied);
  useEffect(() => {
    if (applied?.connectionId !== workspace.saved.id) return;
    void refreshKeys();
    setReloadKey((k) => k + 1);
    // Keyed on the nonce: each apply refreshes once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [applied?.nonce]);
  // An edit that has not been written. Leaving the key asks first.
  const kvDirty = useRef(false);
  const onDirty = useCallback((dirty: boolean) => {
    kvDirty.current = dirty;
  }, []);
  const [pendingNav, setPendingNav] = useState<(() => void) | null>(null);
  /** Run `go` now, or after the user agrees to drop an unsaved edit. */
  const guarded = (go: () => void, leavesKey: boolean) => {
    if (kvDirty.current && leavesKey) setPendingNav(() => go);
    else go();
  };

  const navKv = (path: string, key: string | null) =>
    guarded(
      () => patchTabs(workspace.id, { kvPath: path, kvSel: key, activeId: KV_TAB_ID }),
      key !== (peek()?.kvSel ?? null),
    );
  /** Show key-value; with a target, at that folder ("a/b/") or key ("a/b/key"). */
  const openKv = (target?: string) => {
    if (target === undefined) {
      setActiveId(KV_TAB_ID);
      return;
    }
    const { path, sel } = kvTarget(target);
    navKv(path, sel);
  };

  const openKind = (kind: SingletonKind, focus?: string) => {
    const cur = peek()?.tabs ?? tabs;
    const existing = cur.find((x) => x.kind === kind);
    if (existing) {
      patchTabs(workspace.id, {
        tabs: focus ? cur.map((x) => (x.id === existing.id ? { ...x, focus } : x)) : cur,
        activeId: existing.id,
      });
      return;
    }
    const tab: CsTab = {
      id: "cs-" + kind + "-" + crypto.randomUUID(),
      kind,
      ...(focus ? { focus } : {}),
    };
    patchTabs(workspace.id, { tabs: [...cur, tab], activeId: tab.id });
  };
  const openService = (name: string) => {
    const cur = peek()?.tabs ?? tabs;
    const existing = cur.find((x) => x.kind === "service" && x.service === name);
    if (existing) {
      setActiveId(existing.id);
      return;
    }
    const tab: CsTab = { id: "cs-svc-" + crypto.randomUUID(), kind: "service", service: name };
    patchTabs(workspace.id, { tabs: [...cur, tab], activeId: tab.id });
  };
  const closeTab = (id: string) => {
    const cur = peek();
    if (!cur) return;
    patchTabs(workspace.id, closeCsTab(cur.tabs, cur.activeId, id));
  };

  const switchDc = (next: string) =>
    guarded(() => {
      // Keys are not shared between datacenters: start again from the top.
      setTokenCanWrite(null);
      patchTabs(workspace.id, { dc: next, kvPath: "", kvSel: null });
      toast(t("consul.ws.switched", { dc: next }), "ok");
    }, true);

  const refresh = () => {
    const done = Promise.all([refreshKeys(), loadCounts()]);
    setReloadKey((k) => k + 1);
    toast(t("consul.ws.refreshed", { dc: dcName }), "ok");
    return done;
  };
  const refreshSpinning = useAutoRefresh(() => {
    // Not while an edit is open: the editor re-reads its own key, and the
    // folder list underneath is not showing.
    if (kvDirty.current) return;
    void refreshKeys();
    void loadCounts();
  });

  const openShell = () => openPanel(workspace.id, termLabel);
  const toggleShell = () => togglePanel(workspace.id, termLabel);

  const tabMenu = useTabMenu({
    ids: [...tabs.map((x) => x.id), ...hosted.tabs.map((x) => x.id)],
    close: (ids) => {
      const hostedIds = new Set(hosted.tabs.map((x) => x.id));
      ids.filter((id) => !hostedIds.has(id)).forEach(closeTab);
      const closing = ids.filter((id) => hostedIds.has(id));
      if (closing.length) hosted.close(closing);
    },
    canClose: (id) => id !== KV_TAB_ID,
  });

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (e.key === "`" && mod) {
        e.preventDefault();
        toggleShell();
      }
      if (e.key.toLowerCase() === "k" && mod && e.shiftKey) {
        e.preventDefault();
        setActiveId(KV_TAB_ID);
      }
      if (e.metaKey && e.key.toLowerCase() === "w") {
        const cur = peek();
        if (cur && cur.activeId !== KV_TAB_ID) {
          e.preventDefault();
          closeTab(cur.activeId);
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspace.id]);

  // Scroll the active tab into view when it changes.
  const activeTabRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    activeTabRef.current?.scrollIntoView({ inline: "nearest", block: "nearest" });
  }, [activeId]);

  const activeTab = tabs.find((x) => x.id === activeId);
  const keyCount = kv.keys ? kvCount(kv.keys) : null;
  const titleOf = (tab: CsTab) =>
    tab.kind === "service" ? (tab.service ?? "") : t(TAB_TITLE[tab.kind]);
  const baseUrl = agent?.baseUrl ?? "";
  const version = agent?.version || workspace.info.serverVersion;

  const commands = useMemo<PaletteCommand[]>(() => {
    if (!paletteOpen) return [];
    const sections: { kind: SingletonKind; icon: string }[] = [
      { kind: "dashboard", icon: "lan" },
      { kind: "nodes", icon: "dns" },
      { kind: "health", icon: "monitor_heart" },
      { kind: "intentions", icon: "shield" },
      { kind: "sessions", icon: "lock" },
      { kind: "acl", icon: "badge" },
    ];
    return [
      ...(kv.keys ?? [])
        .filter((k) => !isMarker(k))
        .slice(0, 400)
        .map((k) => ({
          id: "key-" + k,
          icon: "key",
          label: k,
          hint: t("consul.palette.key"),
          run: () => openKv(k),
        })),
      {
        id: "kv",
        icon: "key",
        label: t("consul.tab.kv"),
        hint: "⌘⇧K",
        run: () => openKv(),
      },
      ...sections.map((s) => ({
        id: "open-" + s.kind,
        icon: s.icon,
        label: t(TAB_TITLE[s.kind]),
        run: () => openKind(s.kind),
      })),
      {
        id: "shell",
        icon: "terminal",
        label: t("consul.sidebar.console"),
        hint: "Ctrl+`",
        run: openShell,
      },
      {
        id: "close-workspace",
        icon: "power_settings_new",
        label: t("consul.palette.close", { name: workspace.name }),
        run: () => closeWorkspace(workspace.id),
      },
    ];
    // Built when the palette opens; the keys are a snapshot of that moment.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paletteOpen]);

  return (
    <div className="workspace" data-screen-label={"Consul workspace: " + workspace.name}>
      <ConsulSidebar
        handleId={handleId}
        workspaceName={workspace.name}
        workspaceColor={workspace.color}
        env={env}
        envColor={envColor}
        detail={detail}
        dcName={dcName}
        agentDc={agent?.datacenter ?? ""}
        datacenters={datacenters}
        onDcChange={switchDc}
        keys={kv.keys}
        values={kv.values}
        kvPath={kvPath}
        kvSel={kvSel}
        activeKind={activeTab?.kind ?? null}
        counts={counts}
        canWrite={readOnlyReason === null}
        onOpenKv={navKv}
        onOpenKind={openKind}
        onNewKey={() => {
          setActiveId(KV_TAB_ID);
          setNewKeyNonce((n) => n + 1);
        }}
        onOpenConsole={openShell}
        onRefresh={refresh}
        refreshing={refreshSpinning || kv.loading}
        onCloseWorkspace={() => closeWorkspace(workspace.id)}
      />
      <SidebarResizer />
      <div className="main-col">
        <div className="tabbar" data-screen-label="Consul tab bar">
          <div className="tabbar-tabs" role="tablist">
            {tabs.map((tab) => {
              const active = tab.id === activeId;
              const closable = tab.id !== KV_TAB_ID;
              return (
                <div
                  key={tab.id}
                  ref={active ? activeTabRef : undefined}
                  role="tab"
                  aria-selected={active}
                  tabIndex={active ? 0 : -1}
                  className={"tab" + (active ? " active" : "")}
                  onClick={() => setActiveId(tab.id)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") setActiveId(tab.id);
                  }}
                  onMouseDown={(e) => {
                    if (e.button === 1 && closable) {
                      e.preventDefault();
                      closeTab(tab.id);
                    }
                  }}
                  onContextMenu={(e) => tabMenu.onContextMenu(e, tab.id)}
                  title={titleOf(tab)}
                >
                  <Icon
                    name={TAB_ICON[tab.kind]}
                    size={14}
                    style={{ color: active ? "var(--accent)" : "var(--text-faint)" }}
                  />
                  <span className="tab-title">{titleOf(tab)}</span>
                  {closable ? (
                    <button
                      className="tab-close"
                      aria-label={t("consul.ws.closeTab", { name: titleOf(tab) })}
                      onClick={(e) => {
                        e.stopPropagation();
                        closeTab(tab.id);
                      }}
                    >
                      <Icon name="close" size={12} />
                    </button>
                  ) : null}
                </div>
              );
            })}
            {hosted.tabs.map((tab) => {
              const active = tab.id === activeId;
              return (
                <div
                  key={tab.id}
                  ref={active ? activeTabRef : undefined}
                  role="tab"
                  aria-selected={active}
                  tabIndex={active ? 0 : -1}
                  className={"tab" + (active ? " active" : "")}
                  onClick={() => setActiveId(tab.id)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") setActiveId(tab.id);
                  }}
                  onMouseDown={(e) => {
                    if (e.button === 1) {
                      e.preventDefault();
                      hosted.close(tab.id);
                    }
                  }}
                  onContextMenu={(e) => tabMenu.onContextMenu(e, tab.id)}
                  title={hosted.labelOf(tab)}
                >
                  <Icon
                    name={hosted.iconOf(tab)}
                    size={14}
                    style={{ color: active ? "var(--accent)" : "var(--text-faint)" }}
                  />
                  <span className="tab-title">{hosted.labelOf(tab)}</span>
                  <button
                    className="tab-close"
                    aria-label={t("consul.ws.closeTab", { name: hosted.labelOf(tab) })}
                    onClick={(e) => {
                      e.stopPropagation();
                      hosted.close(tab.id);
                    }}
                  >
                    <Icon name="close" size={12} />
                  </button>
                </div>
              );
            })}
          </div>
          <div className="tabbar-tools">
            <AiAskTool workspace={workspace} className="tabbar-tool" />
            <button
              type="button"
              className="tabbar-tool tabbar-tool-icon"
              onClick={toggleShell}
              title={t("consul.ws.consoleTitle")}
              aria-label={t("consul.ws.consoleTitle")}
            >
              <Icon name="terminal" size={15} />
            </button>
          </div>
          {tabMenu.element}
          {hosted.modal}
        </div>

        <div className="tab-content">
          {/* The assistant writes Consul HTTP requests for the console below;
              it reads key names and service names, never a value. */}
          <AiWorkspaceHost workspace={workspace} scope={dc ?? ""} />
          {hosted.content}
          {error ? (
            <div className="cs-denied" role="alert">
              <Icon name="error" size={26} style={{ color: "var(--danger)" }} />
              <b>{t("consul.ws.unreachable")}</b>
              <span>{error}</span>
            </div>
          ) : !ready ? (
            <div className="cs-loading">{t("consul.loading")}</div>
          ) : (
            tabs.map((tab) => (
              <div
                key={tab.id}
                role="tabpanel"
                style={{ display: tab.id === activeId ? "contents" : "none" }}
              >
                {tab.kind === "kv" ? (
                  <ConsulKvTab
                    // A datacenter is its own store: start the tab afresh.
                    key={dcName}
                    handleId={handleId}
                    dc={dc}
                    dcName={dcName}
                    baseUrl={baseUrl}
                    kv={kv}
                    datacenters={datacenters}
                    path={kvPath}
                    sel={kvSel}
                    onNav={navKv}
                    readOnlyReason={readOnlyReason}
                    onOpenSessions={() => openKind("sessions")}
                    onDirty={onDirty}
                    newKeyNonce={newKeyNonce}
                    reloadKey={reloadKey}
                  />
                ) : tab.kind === "service" ? (
                  <ConsulServiceTab
                    handleId={handleId}
                    dc={dc}
                    dcName={dcName}
                    service={tab.service ?? ""}
                    keys={kv.keys ?? []}
                    reloadKey={reloadKey}
                    onOpenKind={openKind}
                    onOpenKv={openKv}
                  />
                ) : tab.kind === "nodes" ? (
                  <ConsulNodesTab
                    handleId={handleId}
                    dc={dc}
                    dcName={dcName}
                    reloadKey={reloadKey}
                  />
                ) : tab.kind === "health" ? (
                  <ConsulHealthTab
                    key={tab.focus ?? ""}
                    handleId={handleId}
                    dc={dc}
                    dcName={dcName}
                    reloadKey={reloadKey}
                    focus={tab.focus}
                  />
                ) : tab.kind === "intentions" ? (
                  <ConsulIntentionsTab
                    key={tab.focus ?? ""}
                    handleId={handleId}
                    dc={dc}
                    dcName={dcName}
                    reloadKey={reloadKey}
                    focus={tab.focus}
                    onOpenService={openService}
                  />
                ) : tab.kind === "sessions" ? (
                  <ConsulSessionsTab
                    handleId={handleId}
                    dc={dc}
                    dcName={dcName}
                    reloadKey={reloadKey}
                    onOpenKv={openKv}
                  />
                ) : tab.kind === "acl" ? (
                  <ConsulAclTab handleId={handleId} dc={dc} dcName={dcName} reloadKey={reloadKey} />
                ) : (
                  <ConsulDashboard
                    handleId={handleId}
                    dc={dc}
                    dcName={dcName}
                    version={version}
                    keyCount={keyCount}
                    reloadKey={reloadKey}
                    onOpenService={openService}
                    onOpenKind={openKind}
                    onOpenKv={() => openKv()}
                  />
                )}
              </div>
            ))
          )}
        </div>

        {/* The HTTP API console docks here (above the status bar), like the
            other engines' REPLs. */}
        <TerminalPanel workspace={workspace} />
      </div>

      <div className="statusbar" data-screen-label="Consul status bar">
        <span className="ws-chip" style={{ background: workspace.color }} />
        <span className="status-strong">{workspace.name}</span>
        <span
          className="env-tag"
          style={{ color: envColor, borderColor: envColor + "66", background: envColor + "14" }}
        >
          {env}
        </span>
        {workspace.readOnly ? <ReadOnlyTag /> : null}
        <span className="status-dim">Consul {version}</span>
        {dcName ? (
          <span className="status-dim">
            <Icon name="public" size={11} /> {dcName}
          </span>
        ) : null}
        {keyCount !== null ? (
          <span className="status-dim">
            <Icon name="key" size={11} /> {t("consul.kv.count.keys", { count: keyCount })}
          </span>
        ) : null}
        {typeof counts.services === "number" ? (
          <span className="status-dim">
            <Icon name="lan" size={11} /> {t("consul.status.services", { count: counts.services })}
          </span>
        ) : null}
        {typeof counts.nodes === "number" ? (
          <span className="status-dim">
            <Icon name="dns" size={11} /> {t("consul.status.nodes", { count: counts.nodes })}
          </span>
        ) : null}
        <div style={{ flex: 1 }} />
        {!workspace.readOnly && tokenCanWrite === false ? (
          <span className="status-dim">{t("consul.status.tokenReadOnly")}</span>
        ) : null}
        {typeof counts.failing === "number" ? (
          counts.failing ? (
            <span className="status-dim" style={{ color: "var(--warn)" }}>
              <Icon name="warning" size={11} />{" "}
              {t("consul.status.failing", { count: counts.failing })}
            </span>
          ) : (
            <span className="status-dim" style={{ color: "var(--accent)" }}>
              <Icon name="check" size={11} /> {t("consul.status.healthy")}
            </span>
          )
        ) : null}
        <AiStatusChip
          conn={{ id: workspace.saved.id, env: workspace.saved.env, name: workspace.saved.name }}
        />
        {/* Undoable changes on this connection, or "history paused" — opens
            the Change history tab, as in every other workspace. */}
        <HistoryStatusChip connectionId={workspace.saved.id} />
        <ResourceMeter />
        <BuiltByCredit className="status-dim" />
      </div>

      {pendingNav ? (
        <CkvModal
          title={t("consul.kv.leave.title")}
          onClose={() => setPendingNav(null)}
          width={440}
        >
          <p className="cs-modal-p">
            {t("consul.kv.leave.body", { key: kvSel ? leafOf(kvSel) : "" })}
          </p>
          <div className="modal-actions">
            <Btn variant="text" onClick={() => setPendingNav(null)}>
              {t("consul.kv.leave.stay")}
            </Btn>
            <Btn
              variant="filled"
              onClick={() => {
                const go = pendingNav;
                kvDirty.current = false;
                setPendingNav(null);
                go();
              }}
            >
              {t("consul.kv.leave.discard")}
            </Btn>
          </div>
        </CkvModal>
      ) : null}
      {paletteOpen ? (
        <PaletteDialog
          placeholder={t("ws.palette.placeholder")}
          onClose={() => setPaletteOpen(false)}
          commands={commands}
        />
      ) : null}
    </div>
  );
}

function isAppError(e: unknown): e is { message: string } {
  return typeof e === "object" && e !== null && "message" in e && typeof e.message === "string";
}
