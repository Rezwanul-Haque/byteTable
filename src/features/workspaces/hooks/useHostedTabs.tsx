// The tabs a NoSQL workspace hosts from `workspace.ui.tabs` — notebooks, and
// (DynamoDB, MongoDB) the Change history. Those workspaces keep their own tabs
// in their own stores, but these two live where the SQL shell keeps them,
// because that is what the notebooks store, its quit guard, the File menu and
// `openHistoryTab` all read and write. This hook joins the two:
//
// - the host shows `tabs` in its strip, after its own (`labelOf` / `iconOf`
//   say how), and switches to one by setting its own active id to its id;
// - `ui.activeTabId` follows the host's active id (a hosted tab's, or null), so
//   File ▸ Save notebook knows when a notebook is on screen; and a tab opened
//   from outside — a new notebook, Recent, a "view in history" link — which
//   focuses `ui.activeTabId`, becomes the host's active tab;
// - `close` (one tab, or several from the strip's right-click menu) asks first
//   about unsaved notebooks, exactly like the SQL shell, and hands the host back
//   the tab to fall back to.
//
// It also claims File ▸ New notebook / Open notebook / Open recent for the
// workspace, opening on `schema` (the keyspace, the database, or "").

import { useEffect, useMemo, useState, type ReactNode } from "react";

import { appErrorMessage } from "../../../shared/api/error";
import { useT } from "../../../shared/i18n/useT";
import { useBtCmd } from "../../../shared/ui/btCmd";
import { useToast } from "../../../shared/ui/toastContext";
import { ChangeHistoryTab } from "../../change_history/components/ChangeHistoryTab";
import { NotebookTab } from "../../notebooks/components/NotebookTab";
import { UnsavedNotebooksModal } from "../../notebooks/components/UnsavedNotebooksModal";
import {
  baseName,
  newNotebook,
  OPEN_NOTEBOOK_EVENT,
  openNotebookDialog,
  openNotebookPath,
} from "../../notebooks/files";
import { dirtyNotebookTabs, useNotebooksStore } from "../../notebooks/state";
import { useWorkspacesStore } from "../state";
import { isDataFileWorkspace, type Tab, type Workspace } from "../types";

type HostedTab = Extract<Tab, { kind: "notebook" | "history" }>;

export function useHostedTabs({
  workspace,
  schema,
  activeId,
  setActiveId,
  onClosed,
}: {
  workspace: Workspace;
  /** Where a new or opened notebook runs: the keyspace, or "" (DynamoDB). */
  schema: string;
  /** The host's active tab id (one of its own, or a hosted tab's). */
  activeId: string;
  setActiveId: (id: string) => void;
  /** A hosted tab closed while it was active: the host picks what shows. */
  onClosed: (id: string) => void;
}): {
  tabs: HostedTab[];
  /** The tab's label in the strip: the notebook's title, "Change history". */
  labelOf: (tab: HostedTab) => string;
  /** The tab's icon in the strip. */
  iconOf: (tab: HostedTab) => string;
  /** A hosted tab is the one on screen (the host's own tabs are hidden). */
  isActive: boolean;
  newNotebook: () => void;
  /** Close one hosted tab or several, asking first about unsaved notebooks. */
  close: (ids: string | string[]) => void;
  /** The active hosted tab's view, or null when one of the host's own shows. */
  content: ReactNode;
  /** The unsaved-changes prompt, when one is up. Render it anywhere. */
  modal: ReactNode;
} {
  const t = useT();
  const toast = useToast();
  const allTabs = workspace.ui.tabs;
  const tabs = useMemo(
    () =>
      (allTabs ?? []).filter(
        (tb): tb is HostedTab => tb.kind === "notebook" || tb.kind === "history",
      ),
    [allTabs],
  );
  const uiActive = workspace.ui.activeTabId ?? null;
  const active = tabs.find((tb) => tb.id === activeId) ?? null;
  const setUiActive = useWorkspacesStore((s) => s.setActiveTab);
  const closeUiTab = useWorkspacesStore((s) => s.closeTab);

  // A tab focused from outside (a new notebook, Recent, a history link) → show
  // it here.
  useEffect(() => {
    if (uiActive && uiActive !== activeId && tabs.some((tb) => tb.id === uiActive)) {
      setActiveId(uiActive);
    }
    // Only when the focus moves, not when the host's own tab does.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uiActive]);
  // …and the other way: the focus follows what this host shows.
  useEffect(() => {
    const want = active ? active.id : null;
    if (want !== uiActive) setUiActive(want);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeId, active]);

  // ---- New / Open… / Open recent ------------------------------------------
  const openFile = (open: () => Promise<string | null>, name?: string) => {
    void open().catch((err: unknown) =>
      toast(
        appErrorMessage(err, t("notebook.open.failed", { name: name ?? t("notebook.untitled") })),
        "err",
      ),
    );
  };
  const create = () => {
    newNotebook(workspace, schema);
  };
  // View → Change History. The SQL shell answers this itself; here it is
  // answered for every workspace that hosts the tab.
  // (A data file records no changes, so there it does nothing.)
  useBtCmd("history", () => {
    if (!isDataFileWorkspace(workspace)) useWorkspacesStore.getState().openHistoryTab();
  });
  useBtCmd("new-notebook", create);
  useBtCmd("open-notebook", () => openFile(() => openNotebookDialog(workspace, schema)));
  useEffect(() => {
    const onOpen = (e: Event) => {
      const path = (e as CustomEvent<string>).detail;
      openFile(() => openNotebookPath(path, workspace, schema), baseName(path));
    };
    window.addEventListener(OPEN_NOTEBOOK_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_NOTEBOOK_EVENT, onOpen);
  });

  // ---- Close, asking first when unsaved -----------------------------------
  // One tab (its × button) or several at once (the strip's right-click menu:
  // Close others / to the right / to the left / all). The clean ones close at
  // once; the unsaved ones wait on ONE prompt that lists them all.
  const docs = useNotebooksStore((s) => s.docs);
  const [pending, setPending] = useState<string[] | null>(null);
  const reallyClose = (ids: string[]) => {
    for (const id of ids) closeUiTab(id);
    if (ids.includes(activeId)) onClosed(activeId);
  };
  const close = (ids: string | string[]) => {
    const list = typeof ids === "string" ? [ids] : ids;
    const dirty = dirtyNotebookTabs(docs);
    const clean = list.filter((id) => !dirty.has(id));
    const unsaved = list.filter((id) => dirty.has(id));
    if (clean.length) reallyClose(clean);
    if (unsaved.length) setPending(unsaved);
  };
  // Saved some other way (⌘S) while the prompt was up: ask only about what is
  // still unsaved, and close once nothing is.
  const pendingDirty = useMemo(() => {
    const dirty = dirtyNotebookTabs(docs);
    return (pending ?? []).filter((id) => dirty.has(id));
  }, [pending, docs]);
  useEffect(() => {
    if (pending !== null && pendingDirty.length === 0) {
      setPending(null);
      reallyClose(pending);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pending, pendingDirty.length]);

  const modal =
    pending !== null && pendingDirty.length > 0 ? (
      <UnsavedNotebooksModal
        intent="close"
        tabIds={pendingDirty}
        onDone={() => {
          const ids = pending;
          setPending(null);
          reallyClose(ids);
        }}
        onCancel={() => setPending(null)}
      />
    ) : null;

  // Keyed by tab, so switching between two notebooks remounts the view.
  const content =
    active?.kind === "notebook" ? (
      <NotebookTab key={active.id} workspace={workspace} tab={active} />
    ) : active?.kind === "history" ? (
      <ChangeHistoryTab key={active.id} workspace={workspace} tab={active} />
    ) : null;

  const labelOf = (tab: HostedTab) => (tab.kind === "notebook" ? tab.title : t("history.tabTitle"));
  const iconOf = (tab: HostedTab) => (tab.kind === "notebook" ? "menu_book" : "history");

  return {
    tabs,
    labelOf,
    iconOf,
    isActive: !!active,
    newNotebook: create,
    close,
    content,
    modal,
  };
}
