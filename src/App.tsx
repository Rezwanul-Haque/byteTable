// App shell — frameless window layout per spec §2: global 56px rail on the
// left, everything right of it swaps with the active workspace.

import { MaskWatcher } from "./features/masking/components/MaskSwitches";
import { lazy, Suspense, useCallback, useEffect, useState } from "react";

import { ToastProvider } from "./shared/ui/ToastProvider";
import { ReadOnlyProvider } from "./shared/ui/ReadOnlyProvider";
import { useRepaintOnRestore } from "./shared/hooks/useRepaintOnRestore";
import { usePreferencesStore } from "./features/preferences/state";
import { useSettingsStore } from "./features/settings/state";
import { AgentActivityModal } from "./features/agent_access/components/AgentActivityModal";
import { AgentApprovals } from "./features/agent_access/components/AgentApprovals";
import { SettingsModal } from "./features/settings/components/SettingsModal";
import { subscribeSettings } from "./features/settings/sync";
import { ConnectScreen } from "./features/workspaces/components/ConnectScreen";
import { NewConnectionModal } from "./features/connections/components/NewConnectionModal";
import { DonateModal } from "./features/workspaces/components/DonateModal";
import { ReportIssueModal } from "./features/report_issue/components/ReportIssueModal";
import { Rail } from "./features/workspaces/components/Rail";
import { WorkspaceShell } from "./features/workspaces/components/WorkspaceShell";
import { RedisWorkspace } from "./features/browse/redis/components/RedisWorkspace";
import { DynamoWorkspace } from "./features/browse/dynamo/components/DynamoWorkspace";
import { MongoWorkspace } from "./features/browse/mongo/components/MongoWorkspace";
import { CassandraWorkspace } from "./features/browse/cassandra/components/CassandraWorkspace";
import { ConsulWorkspace } from "./features/browse/consul/components/ConsulWorkspace";
import { ElasticWorkspace } from "./features/browse/elasticsearch/components/ElasticWorkspace";
import { MinioWorkspace } from "./features/browse/minio/components/MinioWorkspace";
import { MnCloseGuard } from "./features/browse/minio/components/MnTransfers";
import { TypesenseWorkspace } from "./features/browse/typesense/components/TypesenseWorkspace";
import { DataFileWorkspace } from "./features/data_file/components/DataFileWorkspace";
import { OpenDataFileSheet } from "./features/data_file/components/OpenDataFileSheet";
import { useOpenDataFile } from "./features/data_file/open";
import { startSessionPersistence } from "./features/workspaces/sessionSync";
import { selectShowConnect, useWorkspacesStore } from "./features/workspaces/state";
import { isDataFileWorkspace, selectedSchema } from "./features/workspaces/types";
import { SchedulesModal } from "./features/schedules/components/SchedulesModal";
import { useSchedulesStore } from "./features/schedules/state";
import { failingCount } from "./features/schedules/check";
import { useScheduleEvents } from "./features/schedules/hooks/useScheduleEvents";
import { pickSqliteFile } from "./features/connections/dialog";
import { useOpenSqliteFile } from "./features/workspaces/connect";
import { useToast } from "./shared/ui/toastContext";
import { useT } from "./shared/i18n/useT";
import { isAppErrorPayload } from "./shared/api/error";
import { useOsFileOpen } from "./features/workspaces/osFileOpen";
import { quitApp } from "./features/notebooks/api";
import { UnsavedNotebooksModal } from "./features/notebooks/components/UnsavedNotebooksModal";
import { useNotebooksLifecycle } from "./features/notebooks/hooks/useNotebooksLifecycle";
import {
  dirtyNotebookTabs,
  dirtyNotebooksIn,
  guardWorkspaceClose,
  useNotebooksStore,
} from "./features/notebooks/state";
import { SqlFileViewer } from "./features/workspaces/components/SqlFileViewer";
import { useTrayWorkspaces } from "./features/workspaces/trayMenu";
import { useHandleReadOnlySync } from "./features/workspaces/hooks/useHandleReadOnlySync";
import {
  appVersion,
  checkForUpdate,
  FALLBACK_VERSION,
  skippedVersion,
  type Update,
} from "./features/updater/api";
import { AboutModal } from "./features/updater/components/AboutModal";
import { UpdateModal } from "./features/updater/components/UpdateModal";
import { TitleBar } from "./shared/ui/TitleBar";
import { KeyboardShortcutsModal } from "./shared/ui/KeyboardShortcutsModal";
import type { TitleBarCtx } from "./shared/ui/titlebarMenus";
import { useBtCmd } from "./shared/ui/btCmd";
import { Modal, ModalActions } from "./shared/ui/Modal";
import { Btn } from "./shared/ui/Btn";
import { Icon } from "./shared/ui/Icon";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { platform } from "@tauri-apps/plugin-os";
import { exit } from "@tauri-apps/plugin-process";
// Reuse the app's destructive-button styling (.btn-danger) for the quit confirm.
import "./features/export/components/TruncateModal.css";
import "./App.css";

// Dev gallery (M0) is no longer the main screen: in dev builds it is toggled
// as a fullscreen overlay with ⌘⇧G (Ctrl+Shift+G). The import.meta.env.DEV
// guard is statically false in production, so the chunk is never built or
// loaded there.
const Gallery = import.meta.env.DEV
  ? lazy(() => import("./dev/Gallery").then((m) => ({ default: m.Gallery })))
  : null;

export function App() {
  useRepaintOnRestore();
  const t = useT();

  // Set platform and track maximized/fullscreen state: maximized drives the
  // rounded-corner CSS, and fullscreen (macOS) hides the OS traffic lights, so
  // the title bar must drop the gap it reserves for them.
  useEffect(() => {
    const os = platform();
    document.documentElement.dataset.platform = os;
    document.body.dataset.platform = os;

    const appWindow = getCurrentWindow();
    const updateWindowState = async () => {
      const [maximized, fullscreen] = await Promise.all([
        appWindow.isMaximized(),
        appWindow.isFullscreen(),
      ]);
      document.documentElement.classList.toggle("window-maximized", maximized);
      document.body.classList.toggle("window-maximized", maximized);
      document.documentElement.classList.toggle("window-fullscreen", fullscreen);
      document.body.classList.toggle("window-fullscreen", fullscreen);
    };

    void updateWindowState();

    const unlistenPromise = appWindow.onResized(() => {
      void updateWindowState();
    });

    return () => {
      unlistenPromise.then((unlisten) => unlisten());
    };
  }, []);
  const loadPreferences = usePreferencesStore((state) => state.load);
  // M20 settings: bootstrap.ts already applied the localStorage fast-path
  // before mount; this reconciles it with the on-disk mirror (and seeds the
  // cache from disk on a fresh profile / after a localStorage clear).
  const loadSettings = useSettingsStore((state) => state.load);
  const syncSettings = useSettingsStore((state) => state.syncExternal);
  const workspaces = useWorkspacesStore((state) => state.workspaces);
  const activeWorkspaceId = useWorkspacesStore((state) => state.activeWorkspaceId);
  const activeWorkspace = workspaces.find((ws) => ws.id === activeWorkspaceId) ?? null;
  // Scheduled-queries manager (M41). Store-held for the same reason the
  // settings tab is: three surfaces open it, one of them deep in a workspace.
  const schedulesOpen = useSchedulesStore((state) => state.managerOpen);
  const openSchedules = useSchedulesStore((state) => state.openManager);
  // Schedules whose latest run failed (an error, or a failed check) — the
  // rail clock's badge. Kept current by ScheduleEventsBridge with the manager
  // closed.
  const schedulesFailing = useSchedulesStore((state) => failingCount(state.schedules, state.runs));
  // Title-bar menu dispatch targets that act on global app state.
  const closeWorkspace = useWorkspacesStore((state) => state.closeWorkspace);
  const settings = useSettingsStore((state) => state.settings);
  const setSetting = useSettingsStore((state) => state.setSetting);
  // Settings-modal visibility + which tab it lands on. In the store, not local
  // state, so surfaces deep in the tree can open it on a specific tab (M31).
  const settingsTab = useSettingsStore((state) => state.settingsTab);
  const openSettings = useSettingsStore((state) => state.openSettings);
  const closeSettings = useSettingsStore((state) => state.closeSettings);
  // Prototype app.jsx `showConnect`: the rail's "+" tile shows the connect
  // screen without dropping the (still-open) active workspace.
  const showConnect = useWorkspacesStore(selectShowConnect);

  // Prototype app.jsx `donateOpen`: local app state, not a store concern.
  const [donateOpen, setDonateOpen] = useState(false);

  // M24 Report an issue modal: opened from the rail bug button. Local app
  // state, mirroring the prototype's `bugOpen`.
  const [bugOpen, setBugOpen] = useState(false);

  const [galleryOpen, setGalleryOpen] = useState(false);

  // M20 Settings modal: opened from the rail gear or the ⌘,/Ctrl+, shortcut.

  // In-app updater (M-updater): check GitHub releases once on launch; surface
  // the modal when a newer signed build exists and the user hasn't skipped it.
  // Failures (offline, rate-limit, plain-browser dev) are silent.
  // `update` is the found release; it persists so the rail keeps an "update
  // available" indicator — even after the user skips that version (the icon
  // then goes static instead of disappearing). `updateModalOpen` drives the
  // modal (auto-opened on launch unless skipped, re-openable from the rail).
  // `skippedVer` tracks which version is skipped so the rail can mute its
  // animation for it.
  const [update, setUpdate] = useState<Update | null>(null);
  const [updateModalOpen, setUpdateModalOpen] = useState(false);
  const [skippedVer, setSkippedVer] = useState<string | null>(skippedVersion());

  // About modal (rail version label) + the running app version it shows.
  const [aboutOpen, setAboutOpen] = useState(false);
  const [version, setVersion] = useState(FALLBACK_VERSION);

  // Keyboard-shortcuts reference (title-bar Help → Keyboard Shortcuts).
  const [shortcutsOpen, setShortcutsOpen] = useState(false);

  // New-connection modal, opened app-level from the title-bar File menu (the
  // connect screen has its own copy for its "New connection" button).
  const [newConnOpen, setNewConnOpen] = useState(false);
  // The command palette reaches it over the bus instead: the palette renders
  // deep inside the workspace shell, and this is the one command in it that is
  // the APP's rather than the workspace's — a claim here beats threading a
  // callback through three components that have no other use for it.
  useBtCmd("new-connection", () => setNewConnOpen(true));
  // Query ▸ Scheduled Queries. Claimed HERE, not by the workspace, so the menu
  // item and the palette entry work with no connection open — which is the
  // whole point of a schedule that runs on its own.
  useBtCmd("schedules", () => openSchedules());

  // File ▸ Open ▸ … (M35). Which of the two file flows the menu asked for, or
  // null. Both need the toast context, so they run in FileOpenBridge below —
  // this component sits OUTSIDE its own ToastProvider.
  const [fileOpenRequest, setFileOpenRequest] = useState<"csv" | "sqlite" | null>(null);

  // "Close ByteTable" (File menu) → confirm, then hard-exit the app.
  const [quitConfirmOpen, setQuitConfirmOpen] = useState(false);
  // Through the backend's quit guard (M47): `app_quit` marks the quit as
  // answered, so unsaved notebooks no longer hold it.
  const confirmQuit = () => {
    if ("__TAURI_INTERNALS__" in window) void quitApp().catch(() => exit(0));
    else setQuitConfirmOpen(false); // plain-browser dev: nothing to exit
  };
  const openQuitConfirm = useCallback(() => setQuitConfirmOpen(true), [setQuitConfirmOpen]);
  // Notebooks with unsaved changes turn the quit confirm into Save / Discard /
  // Cancel for them.
  const notebookDocs = useNotebooksStore((st) => st.docs);
  const dirtyNotebooks = quitConfirmOpen ? [...dirtyNotebookTabs(notebookDocs)] : [];
  // A workspace close parked on unsaved notebooks (see `guardWorkspaceClose`).
  const pendingWsClose = useNotebooksStore((st) => st.pendingWorkspaceClose);
  const setPendingWsClose = useNotebooksStore((st) => st.setPendingWorkspaceClose);
  const pendingWsDirty = pendingWsClose
    ? dirtyNotebooksIn(notebookDocs, pendingWsClose.workspaceId)
    : [];

  useEffect(() => {
    void loadPreferences();
    void loadSettings();
    void appVersion().then(setVersion);
  }, [loadPreferences, loadSettings]);

  // M20.6: re-apply settings broadcast by another window (desktop multi-window;
  // no-op in plain browser dev).
  useEffect(() => subscribeSettings(syncSettings), [syncSettings]);

  // Persist each open workspace's tabs so reconnecting brings them back
  // (Settings › Behavior › "Restore tabs"). Read back in `openWorkspace`.
  useEffect(() => startSessionPersistence(), []);

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const found = await checkForUpdate();
        if (!alive || !found) return;
        // Always keep the rail indicator for a found update; only auto-open the
        // modal when this version hasn't been skipped.
        setUpdate(found);
        setSkippedVer(skippedVersion());
        if (found.version.replace(/^v/, "") !== (skippedVersion() ?? "")) {
          setUpdateModalOpen(true);
        }
      } catch {
        /* offline / rate-limited / no desktop shell — no update prompt */
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  // Closing the modal keeps the rail indicator either way. If the user skipped
  // this version (the modal persists the skip before calling onClose), refresh
  // `skippedVer` so the rail mutes the icon's animation instead of hiding it.
  const closeUpdateModal = () => {
    setUpdateModalOpen(false);
    setSkippedVer(skippedVersion());
  };

  const updateVersion = update?.version.replace(/^v/, "") ?? null;
  const updateSkipped = updateVersion !== null && updateVersion === skippedVer;

  // Dev-only: ⌘⇧G / Ctrl+Shift+G toggles the M0 component gallery overlay.
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.code === "KeyG") {
        event.preventDefault();
        setGalleryOpen((open) => !open);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // ⌘,/Ctrl+, opens (toggles) the Settings modal — the platform-standard
  // preferences shortcut.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key === ",") {
        event.preventDefault();
        useSettingsStore.getState().toggleSettings();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // App-level handlers the title-bar app menu dispatches to (spec §2, path 1).
  // Workspace/query-tab commands don't go here — they ride the bt:cmd bus.
  const titleBarCtx: TitleBarCtx = {
    onNewConnection: () => setNewConnOpen(true),
    onCloseWorkspace: () => {
      const id = activeWorkspaceId;
      if (id) guardWorkspaceClose(id, () => closeWorkspace(id));
    },
    onCheckUpdates: () => {
      void (async () => {
        try {
          const found = await checkForUpdate();
          if (found) {
            setUpdate(found);
            setUpdateModalOpen(true);
            return;
          }
        } catch {
          /* offline / no shell — fall through to the About sheet */
        }
        // No newer build (or the check failed): show About, which displays the
        // running version and its own re-check affordance.
        setAboutOpen(true);
      })();
    },
    onAbout: () => setAboutOpen(true),
    onShortcuts: () => setShortcutsOpen(true),
    onSettings: () => openSettings(),
    onQuit: () => setQuitConfirmOpen(true),
    onOpenDataFile: () => setFileOpenRequest("csv"),
    onOpenSqliteFile: () => setFileOpenRequest("sqlite"),
    onZoom: (dir) => {
      const cur = settings.fontSize;
      // The font-size setting drives the whole-app webview zoom (zoom.ts),
      // clamped 10..18; "reset" returns to the 13px base (100%).
      const next =
        dir === "reset" ? 13 : dir === "in" ? Math.min(18, cur + 1) : Math.max(10, cur - 1);
      setSetting("fontSize", next);
    },
  };

  return (
    <ToastProvider>
      {/* Keeps the native tray "Workspaces" submenu in sync + handles its
          clicks. Renders nothing; must sit inside ToastProvider (it toasts on
          a failed open). */}
      <TrayWorkspacesBridge />
      {/* Databases the OS asked us to open (double-click in Finder/Explorer).
          Inside the provider because it toasts on open; renders nothing. */}
      <OsFileOpenBridge />
      {/* Keeps the active workspace's read-only mode on its backend handle.
          Inside the provider because it toasts if the push fails. */}
      <ReadOnlySyncBridge />
      {/* Scheduled runs and their alerts, app-wide: the rail badge and the
          check toasts must work with the schedules manager closed. Inside the
          provider because it toasts; renders nothing. */}
      <ScheduleEventsBridge />
      {/* Changes outside AI agents proposed, waiting for an answer (ADR-0055). */}
      <AgentApprovals />
      {/* One connection's agent activity, over whatever is on screen. */}
      <AgentActivityModal />
      {/* File ▸ Open ▸ Open CSV / Open DB. Inside the provider because both
          flows toast; renders the sheet (CSV) or nothing (the native picker). */}
      <FileOpenBridge request={fileOpenRequest} onDone={() => setFileOpenRequest(null)} />
      {/* Query notebooks (M47): document upkeep, the quit guard, and .md drops.
          Inside the provider because a failed drop-open toasts. */}
      <NotebooksBridge onQuitRequested={openQuitConfirm} />
      {/* Data masking (M49): ⌘⇧M and the on / off toast, from any route.
          Inside the provider because it toasts; renders nothing. */}
      <MaskWatcher />
      <div className="bt-app-root">
        <TitleBar ctx={titleBarCtx} />
        <div className="app-frame">
          <Rail
            onDonate={() => setDonateOpen(true)}
            updateAvailable={update !== null}
            updateSkipped={updateSkipped}
            onUpdate={() => setUpdateModalOpen(true)}
            onAbout={() => setAboutOpen(true)}
            onSettings={() => openSettings()}
            onSchedules={() => openSchedules()}
            schedulesFailing={schedulesFailing}
            onReportIssue={() => setBugOpen(true)}
            version={version}
          />
          {/* One wrapper for every shell: a read-only workspace hides its
              mutation affordances wherever they sit in the tree (and a schema
              sub-workspace inherits the flag with the connection).
              False while the connect screen is up, even with a read-only
              workspace still open behind it — that screen belongs to no
              workspace, and its own forms must stay fully editable. */}
          <ReadOnlyProvider
            readOnly={!showConnect && activeWorkspace ? activeWorkspace.readOnly : false}
          >
            <div className="app-body">
              {!showConnect && activeWorkspace ? (
                // §2 workspace layout: sidebar (248px) | tab bar + content,
                // status bar across the bottom. Keying the shell by workspace id
                // resets its transient local state (palette open, sidebar search,
                // open popovers) per workspace; the structural state (tabs,
                // active tab, schema, expanded rows) lives on workspace.ui and
                // survives switches.
                //
                // M13 (REDIS_SPEC §11): route on the engine family. A key-value
                // connection renders the Redis workspace (a sibling shell); every
                // relational engine renders the SQL workspace. Neither imports the
                // other — only the App, the shared host, knows both.
                // M17: a document-store connection renders the DynamoDB workspace
                // (a third sibling shell). Key-value → Redis; everything else → SQL.
                //
                // M35: a workspace carrying a `file` is the data-file viewer
                // and editor. It is checked FIRST and by the file, not by `kind`:
                // its handle really is a SQL connection (a private in-memory
                // SQLite database holding the parsed rows), so routing on `kind`
                // would land it in the relational shell.
                isDataFileWorkspace(activeWorkspace) ? (
                  <DataFileWorkspace
                    key={activeWorkspace.id}
                    workspace={activeWorkspace}
                    file={activeWorkspace.file}
                  />
                ) : activeWorkspace.kind === "kv" ? (
                  <RedisWorkspace key={activeWorkspace.id} workspace={activeWorkspace} />
                ) : activeWorkspace.kind === "document" ? (
                  <DynamoWorkspace key={activeWorkspace.id} workspace={activeWorkspace} />
                ) : activeWorkspace.kind === "mongo" ? (
                  // M18: a MongoDB connection renders the MongoDB workspace (a fourth
                  // sibling shell). Document → DynamoDB; key-value → Redis; the rest → SQL.
                  <MongoWorkspace key={activeWorkspace.id} workspace={activeWorkspace} />
                ) : activeWorkspace.kind === "cassandra" ? (
                  // M19: a Cassandra connection renders the Cassandra workspace (a
                  // fifth sibling shell, the wide-column vertical slice). Mongo →
                  // MongoDB; document → DynamoDB; key-value → Redis; the rest → SQL.
                  <CassandraWorkspace key={activeWorkspace.id} workspace={activeWorkspace} />
                ) : activeWorkspace.kind === "typesense" ? (
                  // M30: a Typesense connection renders the Typesense workspace (a
                  // sixth sibling shell, the search vertical slice). Collections
                  // replace databases and every read is a search call, so none of
                  // the table-store shells fit.
                  <TypesenseWorkspace key={activeWorkspace.id} workspace={activeWorkspace} />
                ) : activeWorkspace.kind === "minio" ? (
                  // A MinIO (or other S3-compatible) connection renders the
                  // MinIO workspace: buckets of files, not tables.
                  <MinioWorkspace key={activeWorkspace.id} workspace={activeWorkspace} />
                ) : activeWorkspace.kind === "elasticsearch" ? (
                  // An Elasticsearch connection renders its own workspace:
                  // indices, data streams and aliases of JSON documents.
                  <ElasticWorkspace key={activeWorkspace.id} workspace={activeWorkspace} />
                ) : activeWorkspace.kind === "consul" ? (
                  // A Consul connection renders the Consul workspace: key-value
                  // first, with the service catalog one click away.
                  <ConsulWorkspace key={activeWorkspace.id} workspace={activeWorkspace} />
                ) : (
                  <WorkspaceShell key={activeWorkspace.id} workspace={activeWorkspace} />
                )
              ) : (
                <ConnectScreen />
              )}
            </div>
          </ReadOnlyProvider>
        </div>
      </div>

      {settingsTab ? <SettingsModal tab={settingsTab} onClose={closeSettings} /> : null}

      {shortcutsOpen ? <KeyboardShortcutsModal onClose={() => setShortcutsOpen(false)} /> : null}

      {newConnOpen ? <NewConnectionModal onClose={() => setNewConnOpen(false)} /> : null}

      {donateOpen ? <DonateModal onClose={() => setDonateOpen(false)} /> : null}

      {/* Hosted at app level, not in the workspace: a schedule names its own
          connection, so the manager has to open from the rail with nothing
          connected at all. Its open state lives in the schedules store because
          three places open it — the rail, the Query menu, and "Schedule this
          query" inside a workspace's saved-query drawer. */}
      {schedulesOpen ? (
        <SchedulesModal
          defaultConnectionId={activeWorkspace?.saved.id}
          defaultSchema={activeWorkspace ? selectedSchema(activeWorkspace) : undefined}
        />
      ) : null}

      {bugOpen ? (
        <ReportIssueModal
          activeEngine={activeWorkspace?.saved.engine ?? null}
          version={version}
          onClose={() => setBugOpen(false)}
        />
      ) : null}

      {update && updateModalOpen ? (
        <UpdateModal update={update} onClose={closeUpdateModal} />
      ) : null}

      {aboutOpen ? (
        <AboutModal
          version={version}
          onClose={() => setAboutOpen(false)}
          onShowUpdate={(found) => {
            setUpdate(found);
            setUpdateModalOpen(true);
          }}
        />
      ) : null}

      {pendingWsClose && pendingWsDirty.length > 0 ? (
        <UnsavedNotebooksModal
          intent="close"
          tabIds={pendingWsDirty}
          onDone={() => {
            setPendingWsClose(null);
            pendingWsClose.close();
          }}
          onCancel={() => setPendingWsClose(null)}
        />
      ) : null}
      {/* A MinIO workspace closing with uploads or downloads still running. */}
      <MnCloseGuard />
      {quitConfirmOpen && dirtyNotebooks.length > 0 ? (
        <UnsavedNotebooksModal
          intent="quit"
          tabIds={dirtyNotebooks}
          onDone={confirmQuit}
          onCancel={() => setQuitConfirmOpen(false)}
        />
      ) : quitConfirmOpen ? (
        <Modal
          width={380}
          label={t("shell.quit.title", { app: "ByteTable" })}
          onClose={() => setQuitConfirmOpen(false)}
        >
          <div style={{ padding: "6px 4px 2px" }}>
            <div style={{ fontSize: 15, fontWeight: 600, color: "var(--text)", marginBottom: 6 }}>
              {t("shell.quit.pre")} Byte<span style={{ color: "var(--accent)" }}>Table</span>
              {t("shell.quit.post")}
            </div>
            <div style={{ fontSize: 13, color: "var(--text-dim)" }}>{t("shell.quit.body")}</div>
          </div>
          <ModalActions>
            <div style={{ flex: 1 }} />
            <Btn variant="text" small onClick={() => setQuitConfirmOpen(false)}>
              {t("common.cancel")}
            </Btn>
            <button type="button" className="btn btn-danger btn-small" onClick={confirmQuit}>
              <Icon name="logout" size={15} />
              <span>{t("shell.quit.title", { app: "ByteTable" })}</span>
            </button>
          </ModalActions>
        </Modal>
      ) : null}

      {Gallery && galleryOpen ? (
        <Suspense fallback={null}>
          <div className="dev-gallery-overlay">
            <Gallery />
          </div>
        </Suspense>
      ) : null}
    </ToastProvider>
  );
}

/** Mounts the tray↔workspaces bridge inside the toast context; renders nothing. */
function TrayWorkspacesBridge() {
  useTrayWorkspaces();
  return null;
}

/** Mounts the OS file-association bridge inside the toast context. Separate
 *  from `FileOpenBridge`, which is the in-app File ▸ Open menu: this one is
 *  woken by the operating system, not by the user clicking anything in
 *  ByteTable.
 *
 *  Renders the read-only script viewer when a `.sql` arrives with no workspace
 *  to put it in. It lives HERE, at the app root, so it can mount over the
 *  connect screen — the state it exists for is "nothing is open". */
function OsFileOpenBridge() {
  const { viewed, dismiss } = useOsFileOpen();
  return viewed ? (
    <SqlFileViewer name={viewed.name} sql={viewed.sql} engine={viewed.engine} onClose={dismiss} />
  ) : null;
}

/** Pushes the active workspace's read-only mode to its connection handle (see
 *  `useHandleReadOnlySync`); renders nothing. */
function ReadOnlySyncBridge() {
  useHandleReadOnlySync();
  return null;
}

/** Query notebooks' app-level upkeep (see `useNotebooksLifecycle`). */
function NotebooksBridge({ onQuitRequested }: { onQuitRequested: () => void }) {
  useNotebooksLifecycle(onQuitRequested);
  return null;
}

function ScheduleEventsBridge() {
  useScheduleEvents();
  return null;
}

/**
 * Runs the title bar's two File ▸ Open flows (M35 Task 7), which both need the
 * toast context that App itself provides — so they cannot live in App's body.
 *
 * `"csv"` shows the data-file sheet; `"sqlite"` opens the native database
 * picker once, on the mount of that request, and renders nothing.
 */
function FileOpenBridge({
  request,
  onDone,
}: {
  request: "csv" | "sqlite" | null;
  onDone: () => void;
}) {
  const openDataFile = useOpenDataFile();
  const openSqliteFile = useOpenSqliteFile();
  const toast = useToast();
  const t = useT();

  useEffect(() => {
    if (request !== "sqlite") return;
    let cancelled = false;
    void (async () => {
      let path: string | null = null;
      try {
        path = await pickSqliteFile();
      } catch (error) {
        // The desktop shell is there but the dialog failed, vs plain-browser
        // dev where the plugin is not present at all.
        toast(
          isAppErrorPayload(error) ? error.message : t("shell.fileOpen.noDialog"),
          isAppErrorPayload(error) ? "err" : "info",
        );
        onDone();
        return;
      }
      if (cancelled) return;
      if (path !== null) {
        // Failures are already toasted inside the connect flow.
        const name = await openSqliteFile(path);
        if (name) toast(t("shell.fileOpen.opened", { name }), "ok");
      }
      onDone();
    })();
    return () => {
      cancelled = true;
    };
    // One run per request; `onDone` clears it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request]);

  if (request !== "csv") return null;
  return (
    <OpenDataFileSheet
      onClose={onDone}
      onOpen={(file) => {
        onDone();
        void openDataFile(file).then((name) => {
          if (name) toast(t("shell.fileOpen.openedEditable", { name }), "ok");
        });
      }}
    />
  );
}
