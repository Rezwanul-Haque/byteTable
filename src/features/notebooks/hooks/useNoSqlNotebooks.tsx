// Notebook tabs in a NoSQL workspace (Cassandra, DynamoDB). Those workspaces
// keep their own tabs in their own stores, but a notebook tab lives where the
// SQL shell keeps it — `workspace.ui.tabs` — because that is what the notebooks
// store, its quit guard and the File menu all read. This hook joins the two:
//
// - the host shows `tabs` in its strip, after its own, and switches to one by
//   setting its own active id to the notebook tab's id;
// - `ui.activeTabId` follows the host's active id (a notebook's, or null), so
//   File ▸ Save notebook knows when a notebook is on screen; and a notebook
//   opened from the menu, a drop or Recent (which focuses `ui.activeTabId`)
//   becomes the host's active tab;
// - `close` (one tab, or several from the strip's right-click menu) asks first
//   about unsaved notebooks, exactly like the SQL shell, and hands the host back
//   the tab to fall back to.
//
// It also claims File ▸ New notebook / Open notebook / Open recent for the
// workspace, opening on `schema` (the keyspace, or "" on DynamoDB).

import { useEffect, useMemo, useState, type ReactNode } from "react";

import { appErrorMessage } from "../../../shared/api/error";
import { useT } from "../../../shared/i18n/useT";
import { useBtCmd } from "../../../shared/ui/btCmd";
import { useToast } from "../../../shared/ui/toastContext";
import { useWorkspacesStore } from "../../workspaces/state";
import type { Tab, Workspace } from "../../workspaces/types";
import { NotebookTab } from "../components/NotebookTab";
import { UnsavedNotebooksModal } from "../components/UnsavedNotebooksModal";
import {
  baseName,
  newNotebook,
  OPEN_NOTEBOOK_EVENT,
  openNotebookDialog,
  openNotebookPath,
} from "../files";
import { dirtyNotebookTabs, useNotebooksStore } from "../state";

type NotebookTabT = Extract<Tab, { kind: "notebook" }>;

export function useNoSqlNotebooks({
  workspace,
  schema,
  activeId,
  setActiveId,
  onClosed,
}: {
  workspace: Workspace;
  /** Where a new or opened notebook runs: the keyspace, or "" (DynamoDB). */
  schema: string;
  /** The host's active tab id (one of its own, or a notebook's). */
  activeId: string;
  setActiveId: (id: string) => void;
  /** A notebook tab closed while it was active: the host picks what shows. */
  onClosed: (id: string) => void;
}): {
  tabs: NotebookTabT[];
  isNotebookActive: boolean;
  newNotebook: () => void;
  /** Close one notebook tab or several, asking first about unsaved ones. */
  close: (ids: string | string[]) => void;
  /** The active notebook, or null when one of the host's own tabs shows. */
  content: ReactNode;
  /** The unsaved-changes prompt, when one is up. Render it anywhere. */
  modal: ReactNode;
} {
  const t = useT();
  const toast = useToast();
  const allTabs = workspace.ui.tabs;
  const tabs = useMemo(
    () => (allTabs ?? []).filter((tb): tb is NotebookTabT => tb.kind === "notebook"),
    [allTabs],
  );
  const uiActive = workspace.ui.activeTabId ?? null;
  const active = tabs.find((tb) => tb.id === activeId) ?? null;
  const setUiActive = useWorkspacesStore((s) => s.setActiveTab);
  const closeUiTab = useWorkspacesStore((s) => s.closeTab);

  // A notebook focused from outside (new, opened, Recent) → show it here.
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
  const content = active ? (
    <NotebookTab key={active.id} workspace={workspace} tab={active} />
  ) : null;

  return { tabs, isNotebookActive: !!active, newNotebook: create, close, content, modal };
}
