// The commands every non-SQL workspace's palette offers, around its own
// "jump to a table / collection" entries: the shell, the query drawers, the
// Change history, a new notebook, masking, the sidebar, a new connection and
// closing the workspace. Plain data — the workspace renders it with
// `PaletteDialog`.

import { t } from "../../shared/i18n";
import { emitCmd } from "../../shared/ui/btCmd";
import { toggleSidebar } from "../../shared/ui/sidebarCollapse";
import { toggleMask, maskOn } from "../masking/state";
import { useSettingsStore } from "../settings/state";
import type { PaletteCommand } from "./components/PaletteDialog";
import { useWorkspacesStore } from "./state";

export interface NoSqlPaletteOpts {
  /** The shell's name (mongosh, PartiQL, cqlsh, HTTP) and how to open it. */
  shell: string;
  openShell: () => void;
  /** This engine's own commands (a dashboard, a schema map), after the shell. */
  extra?: PaletteCommand[];
  /** Whether the Change history records this engine (its two entries). */
  history?: boolean;
  /** Whether agents can use this engine (its activity and its settings). */
  agents?: boolean;
  workspaceName: string;
  onCloseWorkspace: () => void;
}

/** Agent access (ADR-0055): what agents did here, and what they may do. */
export function agentCommands(): PaletteCommand[] {
  return [
    {
      id: "agents",
      icon: "smart_toy",
      label: t("agents.palette.activity"),
      hint: t("agents.palette.activityHint"),
      run: () => emitCmd("agents"),
    },
    {
      id: "agents-settings",
      icon: "smart_toy",
      label: t("agents.palette.settings"),
      hint: t("agents.palette.settingsHint"),
      run: () => useSettingsStore.getState().openSettings("agents"),
    },
  ];
}

/** The palette's list: `targets` (jump entries) first, then the commands. */
export function nosqlCommands(targets: PaletteCommand[], o: NoSqlPaletteOpts): PaletteCommand[] {
  const masking = maskOn();
  const open = useWorkspacesStore.getState().openHistoryTab;
  return [
    ...targets,
    {
      id: "shell",
      icon: "terminal",
      label: t("ws.palette.openTerminal", { shell: o.shell }),
      hint: "Ctrl+`",
      run: o.openShell,
    },
    ...(o.extra ?? []),
    {
      id: "new-notebook",
      icon: "menu_book",
      label: t("notebook.palette.new"),
      run: () => emitCmd("new-notebook"),
    },
    {
      id: "saved-queries",
      icon: "bookmarks",
      label: t("menu.query.saved"),
      hint: t("ws.palette.savedListHint"),
      run: () => emitCmd("saved-queries"),
    },
    {
      id: "snippets",
      icon: "bolt",
      label: t("menu.query.snippets"),
      run: () => emitCmd("snippets"),
    },
    {
      id: "query-history",
      icon: "history",
      label: t("menu.query.history"),
      hint: t("ws.palette.historyHint"),
      run: () => emitCmd("query-history"),
    },
    ...(o.history
      ? [
          {
            id: "change-history",
            icon: "manage_history",
            label: t("history.palette.open"),
            run: () => open(),
          },
          {
            id: "undo-last",
            icon: "undo",
            label: t("history.palette.undoLast"),
            hint: "⌥⌘Z",
            run: () => open({ focus: "undoable" }),
          },
        ]
      : []),
    ...(o.agents ? agentCommands() : []),
    {
      id: "mask",
      icon: masking ? "visibility" : "visibility_off",
      label: t(masking ? "mask.palette.off" : "mask.palette.on"),
      hint: "⇧⌘M",
      run: () => toggleMask(),
    },
    {
      id: "toggle-sidebar",
      icon: "left_panel_close",
      label: t("menu.view.sidebar"),
      hint: "⌘B",
      run: toggleSidebar,
    },
    {
      id: "new-connection",
      icon: "add_link",
      label: t("menu.file.newConnection"),
      hint: t("ws.palette.newConnHint"),
      run: () => emitCmd("new-connection"),
    },
    {
      id: "close-ws",
      icon: "power_settings_new",
      label: t("dfile.closeWorkspace"),
      hint: o.workspaceName,
      run: o.onCloseWorkspace,
    },
  ];
}
