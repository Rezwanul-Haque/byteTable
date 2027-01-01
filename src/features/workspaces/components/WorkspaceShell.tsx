// Workspace shell — composes the active workspace's chrome (spec §2 layout):
// sidebar (248px) | tab bar + content (main), with the 28px status bar
// spanning the bottom. Owns workspace-level keyboard shortcuts (§3.12) and
// the command-palette open state.
//
// Keying this component by workspace id (in App) resets the palette state +
// keyboard registration per workspace; the structural tab state lives on
// workspace.ui and survives switches.

import { useEffect, useState } from "react";

import { Sidebar } from "./Sidebar";
import { SidebarResizer } from "../../../shared/ui/SidebarResizer";
import { CommandPalette } from "./CommandPalette";
import { StatusBar } from "./StatusBar";
import { WorkspaceContent } from "./WorkspaceContent";
import { TerminalPanel } from "../../console/components/TerminalPanel";
import { shellLabel, usePanelStore } from "../../console/state";
import { PROC_SOURCES } from "../../processes/api";
import { useWorkspacesStore } from "../state";
import { useTabMetaStore } from "../tabMeta";
import { emitCmd, useBtCmd } from "../../../shared/ui/btCmd";
import { useDoubleShift } from "../../../shared/hooks/useDoubleShift";
import type { Workspace } from "../types";
import { homeSchema, selectedSchema, unsavedTabIds } from "../types";

export function WorkspaceShell({ workspace }: { workspace: Workspace }) {
  const openSqlTab = useWorkspacesStore((state) => state.openSqlTab);
  const closeTab = useWorkspacesStore((state) => state.closeTab);
  const openMapTab = useWorkspacesStore((state) => state.openMapTab);
  const openBoardTab = useWorkspacesStore((state) => state.openBoardTab);
  const openHistoryTab = useWorkspacesStore((state) => state.openHistoryTab);
  const openSubsetTab = useWorkspacesStore((state) => state.openSubsetTab);
  const openAgentsTab = useWorkspacesStore((state) => state.openAgentsTab);
  const openProcessesTab = useWorkspacesStore((state) => state.openProcessesTab);
  const openPrivilegesTab = useWorkspacesStore((state) => state.openPrivilegesTab);
  const togglePanel = usePanelStore((state) => state.togglePanel);
  const requestTabClose = useTabMetaStore((state) => state.requestTabClose);
  const [paletteOpen, setPaletteOpen] = useState(false);

  // Title-bar app-menu commands (bt:cmd bus). The SQL workspace owns the
  // palette, console toggle, new-query, and schema-map actions; the query-tab
  // commands (run/format/explain/save) are claimed by the active SQL editor.
  useBtCmd("palette", () => setPaletteOpen(true));
  useBtCmd("new-query", () => openSqlTab());
  useBtCmd("toggle-terminal", () => togglePanel(workspace.id, shellLabel(workspace.saved.engine)));
  // The schema this workspace defaults to (M32: a sub-workspace's own schema).
  // Derived once as a STRING so the key-handler effect below depends on a
  // stable primitive rather than the `workspace` object, which changes identity
  // on every tab edit and would re-bind the listener each time.
  const home = homeSchema(workspace) ?? "main";

  useBtCmd("schema-map", () => openMapTab(home));
  useBtCmd("brainstorm-board", () => openBoardTab(home));
  useBtCmd("processes", () => {
    openProcessesTab(home);
  });
  // Change history (M48).
  useBtCmd("history", () => openHistoryTab());
  useBtCmd("undo-data", () => openHistoryTab({ focus: "undoable" }));
  // Copy to local, from the schema on screen.
  useBtCmd("copy-local", () => openSubsetTab(selectedSchema(workspace) ?? home));
  // Agent access (ADR-0055).
  useBtCmd("agents", () => openAgentsTab());
  useBtCmd("privileges", () => {
    openPrivilegesTab(home);
  });

  // Double-tap Shift is the palette's second opener, beside ⌘K. Disabled while
  // it is up so the gesture only ever opens (see the hook).
  useDoubleShift(!paletteOpen, () => setPaletteOpen(true));

  // §3.12: ⌘/Ctrl+K toggles the palette, ⌘/Ctrl+T opens a new SQL tab.
  // M14: ⌃` (Ctrl+backtick, the VS Code convention) toggles the docked console
  // panel for the active workspace. Registered at the workspace level, cleaned
  // up on unmount / re-key.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // ⌃` (and ⌘` on macOS) toggles the console — handle it first.
      if ((event.ctrlKey || event.metaKey) && event.key === "`") {
        event.preventDefault();
        togglePanel(workspace.id, shellLabel(workspace.saved.engine));
        return;
      }
      const mod = event.metaKey || event.ctrlKey;
      if (!mod) return;
      // ⌥⌘Z / Ctrl+Alt+Z: review the last data change (M48). By `code`: on
      // macOS ⌥ turns the key into "Ω".
      if (event.altKey && event.code === "KeyZ" && workspace.kind === "sql") {
        event.preventDefault();
        openHistoryTab({ focus: "undoable" });
        return;
      }
      const key = event.key.toLowerCase();
      // ⇧⌘F / Ctrl+Shift+F: search every table for a value. Routed through the
      // bus so the sidebar, which owns the modal and the selected schema,
      // opens it exactly as its menu item does.
      if (event.shiftKey && !event.altKey && key === "f" && workspace.kind === "sql") {
        event.preventDefault();
        emitCmd("value-search");
        return;
      }
      // ⌃⇧P (⌘⇧P on macOS) opens the Processes tab — only for engines with a
      // server process list, matching the tab-bar toggle's gating.
      if (event.shiftKey && key === "p" && workspace.saved.engine in PROC_SOURCES) {
        event.preventDefault();
        openProcessesTab(home);
        return;
      }
      if (key === "k") {
        event.preventDefault();
        setPaletteOpen((open) => !open);
      } else if (key === "t") {
        event.preventDefault();
        openSqlTab();
      } else if (key === "w") {
        // Close the active tab. When there's no tab, let the OS handle it
        // (hide the app on macOS) instead of blocking the close-to-tray path.
        const activeTabId = workspace.ui.activeTabId;
        if (activeTabId != null) {
          event.preventDefault();
          // Same guard as the strip's ×: a tab with staged grid edits / pending
          // structure ops asks first (WorkspaceContent owns the one dialog, so
          // this only parks the request).
          if (unsavedTabIds(workspace.ui).has(activeTabId)) requestTabClose([activeTabId]);
          else closeTab(activeTabId);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    openSqlTab,
    closeTab,
    requestTabClose,
    workspace.ui,
    togglePanel,
    openProcessesTab,
    openHistoryTab,
    workspace.id,
    workspace.kind,
    workspace.saved.engine,
    home,
    workspace.ui.activeTabId,
  ]);

  return (
    <div className="workspace">
      <Sidebar workspace={workspace} />
      <SidebarResizer />
      <main className="main-col">
        <WorkspaceContent workspace={workspace} />
        {/* Docks at the bottom of the content column, above the status bar.
            Only renders when this workspace's console is open. */}
        <TerminalPanel workspace={workspace} />
      </main>
      <StatusBar workspace={workspace} />
      {paletteOpen ? (
        <CommandPalette workspace={workspace} onClose={() => setPaletteOpen(false)} />
      ) : null}
    </div>
  );
}
