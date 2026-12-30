// MinIO workspace shell — the sibling of the other engine workspaces the App
// routes to when a connection's kind is "minio". Same frame (sidebar | tab bar
// + content | status bar).
//
// Objects is the home tab: first, and never closed. A bucket's settings and
// Storage use open in tabs of their own. The docked console
// only reads. There is no change history: what undoes a write here is the bucket's
// own versioning.
//
// Shortcuts: Ctrl/⌘+` toggles the console, ⌘⇧J toggles Transfers, ⌘W closes the active tab (never the home
// tab), ⌘K opens the palette.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { appErrorMessage } from "../../../../shared/api/error";
import { fmtNumber } from "../../../../shared/i18n";
import { usePalette } from "../../../../shared/hooks/usePalette";
import { useTabMenu } from "../../../../shared/hooks/useTabMenu";
import { useT } from "../../../../shared/i18n/useT";
import { Btn } from "../../../../shared/ui/Btn";
import { BuiltByCredit } from "../../../../shared/ui/BuiltByCredit";
import { engineLabel } from "../../../../shared/ui/engineMeta";
import { ENV_COLOR } from "../../../../shared/ui/envColors";
import { Icon } from "../../../../shared/ui/Icon";
import { ReadOnlyTag } from "../../../../shared/ui/ReadOnlyTag";
import { SidebarResizer } from "../../../../shared/ui/SidebarResizer";
import { useToast } from "../../../../shared/ui/toastContext";
import { ResourceMeter } from "../../../app_metrics/components/ResourceMeter";
import { AiAskTool } from "../../../assistant/components/AiAskTool";
import { AiStatusChip } from "../../../assistant/components/AiStatusChip";
import { AiWorkspaceHost } from "../../../assistant/components/AiWorkspaceHost";
import { connectionDetail } from "../../../connections/api";
import { TerminalPanel } from "../../../console/components/TerminalPanel";
import { shellLabel, usePanelStore } from "../../../console/state";
import { guardWorkspaceClose } from "../../../notebooks/state";
import { PaletteDialog, type PaletteCommand } from "../../../workspaces/components/PaletteDialog";
import { useAutoRefresh } from "../../../settings/hooks/useAutoRefresh";
import { useWorkspacesStore } from "../../../workspaces/state";
import type { Workspace } from "../../../workspaces/types";
import {
  isDenied,
  isPublic,
  minioBucketNames,
  minioListBuckets,
  minioServerUsage,
  type Bucket,
  type ServerUsage,
} from "../api";
import { MnContext, type MnContextValue } from "../context";
import { dirOf, fmtBytes, leaf } from "../objects";
import { followTransfers, isOpen, useTransfers } from "../transfers";
import {
  closeMnTab,
  forgetBucket,
  initialMnState,
  OBJECTS_TAB_ID,
  openMnTab,
  TAB_ICON,
  useMnStore,
  type MnTab,
} from "../workspaceTabs";
import { MinioBrowser } from "./MinioBrowser";
import { MinioBucketTab } from "./MinioBucketTab";
import { MinioSidebar } from "./MinioSidebar";
import { MinioUsageTab } from "./MinioUsageTab";
import { MnAccess, MnNewBucket } from "./MnBucketDialogs";
import { MnTransfers } from "./MnTransfers";
// Shared chrome this slice reuses, imported here so the workspace is styled on
// its own in `vite dev` and in the bundle alike.
import "../../../workspaces/components/WorkspaceContent.css";
import "../../../workspaces/components/Sidebar.css";
import "../../../workspaces/components/TabBar.css";
import "../../../workspaces/components/StatusBar.css";
import "../../../settings/components/SettingsModal.css"; // .set-seg / .set-switch
import "../../shared/styles/CellEditors.css"; // .jx-* JSON colours
import "../../../workspaces/components/SqlEditorTab.css"; // .snippet-chip
import "../../../console/components/SqlTerminalTab.css"; // .rcli-* terminal chrome
import "../../../console/components/TerminalPanel.css";
import "../../consul/components/Consul.css"; // .ckv-* bar, footer, notes, fields
import "./Minio.css";

const INITIAL = initialMnState();

export function MinioWorkspace({ workspace }: { workspace: Workspace }) {
  const t = useT();
  const toast = useToast();
  const [paletteOpen, setPaletteOpen] = usePalette();
  const closeWorkspace = useWorkspacesStore((s) => s.closeWorkspace);
  const openPanel = usePanelStore((s) => s.openPanel);
  const togglePanel = usePanelStore((s) => s.togglePanel);
  const termLabel = shellLabel(workspace.saved.engine);
  const { id: wsId, handleId } = workspace;
  // Every object-store connection comes with one.
  const store = workspace.store!;
  const env = workspace.saved.env;
  const envColor = ENV_COLOR[env];
  const detail = connectionDetail(workspace.saved.params);

  const ensure = useMnStore((s) => s.ensure);
  const patch = useMnStore((s) => s.patch);
  const st = useMnStore((s) => s.byWorkspace[wsId]) ?? INITIAL;
  const [buckets, setBuckets] = useState<Bucket[] | null>(null);
  const [usage, setUsage] = useState<ServerUsage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [newBucket, setNewBucket] = useState(false);
  const [access, setAccess] = useState<Bucket | null>(null);

  const transfers = useTransfers(handleId);
  const running = transfers.filter(isOpen).length;

  const reloadBuckets = useCallback(async () => {
    setLoading(true);
    try {
      const list = await minioListBuckets(handleId);
      setBuckets(list);
      setError(null);
      // Open on a bucket that is there: the last one, else the first.
      patch(wsId, (s) =>
        s.bucket && list.some((b) => b.name === s.bucket)
          ? {}
          : { bucket: list[0]?.name ?? null, folder: "", sel: null },
      );
    } catch (e) {
      setError(appErrorMessage(e, t("minio.err.buckets")));
    }
    setLoading(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [handleId, wsId, patch]);
  const reloadUsage = useCallback(async () => {
    const next = await minioServerUsage(handleId).catch(() => null);
    // One missed answer does not take the sizes away.
    setUsage((prev) => next ?? prev);
  }, [handleId]);

  useEffect(() => {
    ensure(wsId);
    followTransfers(handleId);
    void reloadBuckets();
    void reloadUsage();
  }, [ensure, wsId, handleId, reloadBuckets, reloadUsage]);

  // Drop this workspace's state when it is CLOSED, not on a mere switch.
  useEffect(
    () => () => {
      const open = useWorkspacesStore.getState().workspaces.some((w) => w.id === wsId);
      if (!open) useMnStore.getState().prune(wsId);
    },
    [wsId],
  );

  const touch = useCallback(
    (bucket: string) =>
      patch(wsId, (s) => ({ revs: { ...s.revs, [bucket]: (s.revs[bucket] ?? 0) + 1 } })),
    [patch, wsId],
  );

  // Say when a transfer ends, and read the bucket an upload landed in again.
  const seen = useRef<Map<string, string> | null>(null);
  useEffect(() => {
    const before = seen.current;
    seen.current = new Map(transfers.map((x) => [x.id, x.state]));
    if (!before) return;
    const changed = new Set<string>();
    for (const x of transfers) {
      if (before.get(x.id) === x.state) continue;
      const name = leaf(x.key);
      if (x.state === "done") {
        if (x.dir === "up") changed.add(x.bucket);
        toast(t(x.dir === "up" ? "minio.x.uploaded" : "minio.x.downloaded", { name }), "ok");
      } else if (x.state === "failed") {
        toast(x.error ?? t("minio.x.failed"), "err");
        if (x.denied && x.dir === "up") {
          patch(wsId, (s) => ({ denied: { ...s.denied, [x.bucket]: x.error ?? "" } }));
        }
      }
    }
    changed.forEach(touch);
  }, [transfers, toast, t, touch, patch, wsId]);

  const ctx = useMemo<MnContextValue>(
    () => ({
      workspaceId: wsId,
      handleId,
      production: env === "production",
      store,
      hasLimits: store.quota && usage !== null,
      buckets: buckets ?? [],
      blocked: (bucket) => (workspace.readOnly ? t("minio.readOnly") : (st.denied[bucket] ?? null)),
      failed: (bucket, e, mark = true) => {
        const message = appErrorMessage(e, t("minio.err.failed"));
        toast(message, "err");
        if (mark && isDenied(e)) {
          patch(wsId, (s) => ({ denied: { ...s.denied, [bucket]: message } }));
        }
      },
      touch,
      revOf: (bucket) => st.revs[bucket] ?? 0,
      reloadBuckets,
      copy: (text, said) =>
        void navigator.clipboard.writeText(text).then(
          () => toast(said, "ok"),
          () => toast(t("minio.err.copy"), "err"),
        ),
    }),
    [
      wsId,
      handleId,
      env,
      store,
      workspace.readOnly,
      usage,
      buckets,
      st.denied,
      st.revs,
      touch,
      reloadBuckets,
      patch,
      toast,
      t,
    ],
  );

  // -- navigation ------------------------------------------------------------
  const nav = useCallback(
    (folder: string, sel: string | null) => patch(wsId, { folder, sel }),
    [patch, wsId],
  );
  const openBucket = useCallback(
    (name: string) =>
      patch(wsId, (s) => ({
        activeId: OBJECTS_TAB_ID,
        ...(s.bucket === name ? {} : { bucket: name, folder: "", sel: null }),
      })),
    [patch, wsId],
  );
  const openSettings = useCallback(
    (name: string) => patch(wsId, (s) => openMnTab(s, "bucket", name)),
    [patch, wsId],
  );
  const openUsage = () => patch(wsId, (s) => openMnTab(s, "usage"));
  const setTransfersOpen = (open: boolean) => patch(wsId, { transfersOpen: open });
  const closeTab = (id: string) => patch(wsId, (s) => closeMnTab(s, id));
  const close = () => guardWorkspaceClose(wsId, () => closeWorkspace(wsId));
  const refresh = () => {
    // A refused write may have been allowed since; let it be tried again.
    patch(wsId, (s) => ({
      denied: {},
      revs: Object.fromEntries((buckets ?? []).map((b) => [b.name, (s.revs[b.name] ?? 0) + 1])),
    }));
    void reloadBuckets();
    void reloadUsage();
  };

  // Settings → Auto-refresh. Only the sidebar: names each time, and what each
  // bucket is set to when one came or went. The open folder is left alone.
  const autoSpinning = useAutoRefresh(() => {
    if (!buckets || loading) return;
    void minioBucketNames(handleId)
      .then((names) => {
        if (names.join() !== buckets.map((b) => b.name).join()) void reloadBuckets();
      })
      .catch(() => {});
    if (usage) void reloadUsage();
  });

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const key = e.key.toLowerCase();
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && key === "j") {
        e.preventDefault();
        patch(wsId, (s) => ({ transfersOpen: !s.transfersOpen }));
      } else if ((e.ctrlKey || e.metaKey) && e.key === "`") {
        e.preventDefault();
        togglePanel(wsId, termLabel);
      } else if (e.metaKey && key === "w") {
        const cur = useMnStore.getState().byWorkspace[wsId];
        if (cur && cur.activeId !== OBJECTS_TAB_ID) {
          e.preventDefault();
          patch(wsId, (s) => closeMnTab(s, s.activeId));
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [patch, wsId, togglePanel, termLabel]);

  const tabMenu = useTabMenu({
    ids: st.tabs.map((x) => x.id),
    close: (ids) => ids.forEach(closeTab),
    canClose: (id) => id !== OBJECTS_TAB_ID,
  });
  const titleOf = (tab: MnTab) =>
    tab.kind === "bucket"
      ? t("minio.tab.settings", { bucket: tab.bucket ?? "" })
      : t(tab.kind === "usage" ? "minio.usage.title" : "minio.tab.objects");
  const active = st.tabs.find((x) => x.id === st.activeId) ?? st.tabs[0]!;
  const bucket = buckets?.find((b) => b.name === st.bucket);
  const sizes = useMemo(
    () => Object.fromEntries(Object.entries(usage?.buckets ?? {}).map(([n, b]) => [n, b.size])),
    [usage],
  );
  const publicCount = buckets?.filter((b) => isPublic(b.access)).length ?? 0;
  const known = Object.values(usage?.buckets ?? {});

  const commands = useMemo<PaletteCommand[]>(() => {
    if (!paletteOpen) return [];
    return [
      ...(buckets ?? []).map((b) => ({
        id: "bucket-" + b.name,
        icon: "inventory_2",
        label: b.name,
        hint: t("minio.palette.bucket"),
        run: () => openBucket(b.name),
      })),
      ...(st.bucket
        ? [
            {
              id: "settings",
              icon: "tune",
              label: t("minio.bar.settings", { bucket: st.bucket }),
              run: () => openSettings(st.bucket!),
            },
          ]
        : []),
      ...(workspace.readOnly
        ? []
        : [
            {
              id: "new-bucket",
              icon: "add",
              label: t("minio.new.title"),
              run: () => setNewBucket(true),
            },
          ]),
      { id: "usage", icon: "donut_small", label: t("minio.usage.title"), run: openUsage },
      {
        id: "transfers",
        icon: "swap_vert",
        label: t("minio.x.title"),
        hint: "⌘⇧J",
        run: () => setTransfersOpen(true),
      },
      {
        id: "console",
        icon: "terminal",
        label: t("minio.con.title", { name: store.name }),
        hint: "Ctrl+`",
        run: () => openPanel(wsId, termLabel),
      },
      {
        id: "close-workspace",
        icon: "power_settings_new",
        label: t("minio.palette.close", { name: workspace.name }),
        run: close,
      },
    ];
    // Built when the palette opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paletteOpen]);

  return (
    <MnContext.Provider value={ctx}>
      <div className="workspace" data-screen-label={store.name + " workspace: " + workspace.name}>
        <MinioSidebar
          workspace={workspace}
          detail={detail}
          current={
            active.kind === "bucket"
              ? (active.bucket ?? null)
              : active.kind === "usage"
                ? null
                : st.bucket
          }
          activeKind={active.kind}
          sizes={sizes}
          loading={loading}
          refreshing={loading || autoSpinning}
          running={running}
          onPick={openBucket}
          onAccess={setAccess}
          onNewBucket={() => setNewBucket(true)}
          onOpenUsage={openUsage}
          onOpenTransfers={() => setTransfersOpen(true)}
          onOpenConsole={() => openPanel(wsId, termLabel)}
          onRefresh={refresh}
          onClose={close}
        />
        <SidebarResizer />
        <div className="main-col mn-main">
          <div className="tabbar" data-screen-label={store.name + " tab bar"}>
            <div className="tabbar-tabs" role="tablist">
              {st.tabs.map((tab) => {
                const on = tab.id === active.id;
                const closable = tab.id !== OBJECTS_TAB_ID;
                return (
                  <div
                    key={tab.id}
                    role="tab"
                    aria-selected={on}
                    tabIndex={on ? 0 : -1}
                    className={"tab" + (on ? " active" : "")}
                    onClick={() => patch(wsId, { activeId: tab.id })}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") patch(wsId, { activeId: tab.id });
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
                      style={{ color: on ? "var(--accent)" : "var(--text-faint)" }}
                    />
                    <span className="tab-title">{titleOf(tab)}</span>
                    {closable ? (
                      <button
                        type="button"
                        className="tab-close"
                        aria-label={t("minio.tab.close", { name: titleOf(tab) })}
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
            </div>
            <div className="tabbar-tools">
              <AiAskTool workspace={workspace} className="tabbar-tool" />
              <button
                type="button"
                className="tabbar-tool tabbar-tool-icon"
                onClick={() => togglePanel(wsId, termLabel)}
                title={t("minio.con.toolTitle", { name: store.name })}
                aria-label={t("minio.con.toolTitle", { name: store.name })}
              >
                <Icon name="terminal" size={15} />
              </button>
              <button
                type="button"
                className={
                  "tabbar-tool" +
                  (running ? "" : " tabbar-tool-icon") +
                  (st.transfersOpen ? " active" : "")
                }
                aria-pressed={st.transfersOpen}
                aria-label={
                  t("minio.x.title") +
                  (running ? ", " + t("minio.x.running", { count: running }) : "")
                }
                onClick={() => setTransfersOpen(!st.transfersOpen)}
                title={t("minio.x.toolTitle")}
              >
                <Icon name="swap_vert" size={15} />
                {/* Only a number, and only while something is moving. */}
                {running ? <span>{running}</span> : null}
              </button>
            </div>
            {tabMenu.element}
          </div>

          <div className="tab-content">
            {/* The assistant writes commands for the console below; it reads
                buckets, folders and file types, never a file's name or contents. */}
            <AiWorkspaceHost workspace={workspace} scope={engineLabel(workspace.saved.engine)} />
            {error && !buckets ? (
              <div className="cs-denied" role="alert">
                <Icon name="error" size={26} style={{ color: "var(--danger)" }} />
                <b>{t("minio.err.buckets")}</b>
                <span>{error}</span>
                <Btn onClick={refresh}>{t("minio.retry")}</Btn>
              </div>
            ) : !buckets ? (
              <div className="cs-loading">{t("minio.loading")}</div>
            ) : (
              st.tabs.map((tab) => (
                <div
                  key={tab.id}
                  role="tabpanel"
                  style={{ display: tab.id === active.id ? "contents" : "none" }}
                >
                  {tab.kind === "bucket" ? (
                    <MinioBucketTab
                      name={tab.bucket ?? ""}
                      onOpenBucket={openBucket}
                      onGone={(name) => {
                        const next = buckets.find((b) => b.name !== name)?.name ?? null;
                        patch(wsId, (s) => forgetBucket(s, name, next));
                        void reloadBuckets();
                      }}
                    />
                  ) : tab.kind === "usage" ? (
                    <MinioUsageTab
                      usage={usage}
                      onOpenBucket={openBucket}
                      onOpenSettings={openSettings}
                    />
                  ) : bucket ? (
                    <MinioBrowser
                      bucket={bucket}
                      folder={st.folder}
                      sel={st.sel}
                      showing={active.kind === "objects"}
                      onNav={nav}
                      onOpenSettings={openSettings}
                      onTransfers={() => setTransfersOpen(true)}
                    />
                  ) : (
                    <div className="cs-pane mn">
                      <div className="ckv-empty">
                        <Icon name="inventory_2" size={28} />
                        <b>{t("minio.side.none")}</b>
                        <span>
                          {t(
                            store.access === "external"
                              ? "objstore.r2.noBuckets"
                              : "minio.empty.noBuckets",
                          )}
                        </span>
                        {workspace.readOnly ? null : (
                          <Btn variant="filled" icon="add" onClick={() => setNewBucket(true)}>
                            {t("minio.new.title")}
                          </Btn>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              ))
            )}
            {st.transfersOpen ? (
              <MnTransfers
                items={transfers}
                onClose={() => setTransfersOpen(false)}
                onShow={(x) =>
                  patch(wsId, {
                    activeId: OBJECTS_TAB_ID,
                    bucket: x.bucket,
                    folder: dirOf(x.key),
                    sel: x.key,
                  })
                }
              />
            ) : null}
          </div>
          <TerminalPanel workspace={workspace} />
        </div>

        <div className="statusbar" data-screen-label={store.name + " status bar"}>
          <span className="ws-chip" style={{ background: workspace.color }} />
          <span className="status-strong">{workspace.name}</span>
          <span
            className="env-tag"
            style={{ color: envColor, borderColor: envColor + "66", background: envColor + "14" }}
          >
            {env}
          </span>
          {workspace.readOnly ? <ReadOnlyTag /> : null}
          <span className="status-dim">{detail}</span>
          {buckets ? (
            <span className="status-dim">
              <Icon name="inventory_2" size={11} />{" "}
              {t("minio.count.buckets", { count: buckets.length })}
            </span>
          ) : null}
          {known.length ? (
            <>
              <span className="status-dim">
                <Icon name="draft" size={11} />{" "}
                {t("minio.count.objects", { count: known.reduce((a, b) => a + b.objects, 0) })}
              </span>
              <span className="status-dim">
                <Icon name="database" size={11} /> {fmtBytes(known.reduce((a, b) => a + b.size, 0))}
              </span>
            </>
          ) : null}
          <div style={{ flex: 1 }} />
          {running ? (
            <span className="status-dim" style={{ color: "var(--accent)" }}>
              <Icon name="swap_vert" size={11} /> {t("minio.status.transfers", { count: running })}
            </span>
          ) : null}
          {publicCount ? (
            <span className="status-dim" style={{ color: "var(--warn)" }}>
              <Icon name="public" size={11} />{" "}
              {t("minio.status.public", { n: fmtNumber(publicCount) })}
            </span>
          ) : null}
          <span className="status-dim">
            {/* A server that says its version is named by it; the rest are an API. */}
            {/\d{4}/.test(workspace.info.serverVersion)
              ? workspace.info.serverVersion
              : workspace.info.serverVersion +
                " · " +
                t(store.pathStyle ? "minio.status.pathStyle" : "minio.status.hostStyle")}
          </span>
          <AiStatusChip conn={{ id: workspace.saved.id, env, name: workspace.saved.name }} />
          <ResourceMeter />
          <BuiltByCredit className="status-dim" />
        </div>

        {access ? (
          <MnAccess
            bucket={access}
            objects={usage?.buckets[access.name]?.objects}
            onClose={() => setAccess(null)}
            onDone={() => {
              const { name } = access;
              setAccess(null);
              void reloadBuckets();
              // An open settings tab shows it too.
              touch(name);
            }}
          />
        ) : null}
        {newBucket ? (
          <MnNewBucket
            onClose={() => setNewBucket(false)}
            onDone={(name, limitFailed) => {
              setNewBucket(false);
              toast(t("minio.new.done", { name }), "ok");
              if (limitFailed) toast(limitFailed, "err");
              void reloadBuckets().then(() => {
                openBucket(name);
              });
            }}
          />
        ) : null}
        {paletteOpen ? (
          <PaletteDialog
            commands={commands}
            placeholder={t("minio.palette.placeholder")}
            onClose={() => setPaletteOpen(false)}
          />
        ) : null}
      </div>
    </MnContext.Provider>
  );
}
