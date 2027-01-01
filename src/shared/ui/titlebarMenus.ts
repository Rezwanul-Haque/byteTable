// buildMenus — the app menu model for the window title bar (spec §2).
//
// A pure function of the current context: it returns the File/Edit/View/Query/
// Help menus with their exact items, order, and shortcut hints. Every item is
// either a separator ("—") or a command that does REAL work through one of
// three dispatch paths, or is visibly disabled when it has no backing (we never
// fake a toast):
//
//  1. App-level `ctx.*` callbacks (New Connection, Close Workspace, Check for
//     Updates, About, Keyboard Shortcuts, Zoom) — App.tsx owns that state.
//  2. `emitCmd(id)` onto the bt:cmd bus — claimed by the active workspace /
//     query tab surface (see btCmd.ts). Gated on that surface being present.
//  3. `execEdit(cmd)` → the last-focused CodeMirror editor for undo/redo (see
//     activeCodeEditor.ts), else document.execCommand against whatever is
//     focused, failing silently if nothing is.
//
// Every label — the five menus and all their items — is localized (M31
// `menu.*`). Because they are read at build time, the title bar re-runs this on
// a locale change (it subscribes through useT). Two things stay untranslated by
// design: the product name, interpolated as `{app}` so it can sit anywhere in
// the sentence, and the shortcut hints (⌘T), which are key names.

import { t } from "../i18n";
import { runCodeEditorHistory } from "./activeCodeEditor";
import { requestOpenNotebook } from "../../features/notebooks/openRequest";
import { emitCmd } from "./btCmd";
import { toggleSidebar } from "./sidebarCollapse";

/** The product name. Interpolated into labels rather than translated. */
const APP_NAME = "ByteTable";

/** App-level handlers the title bar dispatches to (App.tsx owns the state). */
export interface TitleBarCtx {
  onNewConnection: () => void;
  onCloseWorkspace: () => void;
  onCheckUpdates: () => void;
  onAbout: () => void;
  onShortcuts: () => void;
  onZoom: (dir: "in" | "out" | "reset") => void;
  /** Open the Settings modal (same as the rail gear / ⌘,). */
  onSettings: () => void;
  /** Quit the whole app (after a confirm). */
  onQuit: () => void;
  /** File ▸ Open ▸ Open CSV — the M35 data-file sheet. */
  onOpenDataFile: () => void;
  /** File ▸ Open ▸ Open DB / SQLite File — the native database picker. */
  onOpenSqliteFile: () => void;
}

/** Per-render enablement inputs, derived from the active workspace + zoom. */
export interface MenuCtx {
  /** A workspace is open (not the connect screen). */
  hasWs: boolean;
  /** The active workspace is a relational (SQL) one. */
  isSql: boolean;
  /** The active workspace can host notebooks: SQL, Cassandra (CQL cells) and
   *  DynamoDB (PartiQL cells). */
  hasNotebooks: boolean;
  /** The active workspace has a command palette (SQL or Redis/kv). */
  hasPalette: boolean;
  /** The active workspace's changes can be recorded, so it has a Change
   *  history to open: every SQL workspace, and the document, key-value, search
   *  and Consul engines. */
  hasHistory: boolean;
  /** AI agents can use the active workspace's engine, so it has activity. */
  hasAgents: boolean;
  /** The active workspace exposes a server process list (SQL, Redis, Mongo). */
  hasProcesses: boolean;
  /** The active workspace's engine has a privilege catalog ByteTable reads
   *  (Postgres/MySQL/SQL Server/ClickHouse). Unlike `hasProcesses` this is
   *  checked per ENGINE, not per workspace kind, because SQLite is a SQL
   *  workspace with no principals at all. */
  hasPrivileges: boolean;
  /** The active workspace docks a terminal/console panel. The M35 data-file
   *  viewer does not — there is no server to talk to. */
  hasTerminal: boolean;
  /** The app is zoomed away from 100% (font-size setting != base). */
  zoomChanged: boolean;
  /** Data masking is on (M49): the View item names the opposite action. */
  masking: boolean;
  /** The active tab is a query notebook (M47): Save / Save as apply. */
  isNotebook: boolean;
  /** This workspace's recent notebooks; `missing` = moved or deleted. */
  recentNotebooks: { path: string; title: string; missing: boolean }[];
  ctx: TitleBarCtx;
}

export type MenuItem =
  | "—"
  | {
      id: string;
      label: string;
      /** Shown as a right-aligned keycap when enabled, or a tooltip when not. */
      hint?: string;
      enabled: boolean;
      run?: () => void;
      /**
       * A nested menu. An item with `sub` is a parent: it opens the submenu on
       * hover/click and never runs anything itself. One level only — that is
       * all the File menu needs, and deeper nesting in an in-window menu bar is
       * a maze.
       */
      sub?: MenuItem[];
    };

export interface Menu {
  label: string;
  items: MenuItem[];
}

/** Standard editing commands against the focused element; silent no-op if none.
 *
 *  Undo/redo go to the last-focused SQL editor first: CodeMirror keeps its own
 *  history, and clicking this menu item has already moved focus out of the
 *  editor, so `execCommand` would find nothing to act on. Plain inputs and
 *  textareas (and the clipboard commands) still take the execCommand path,
 *  which remains the only synchronous hook into the browser's native stacks. */
export function execEdit(cmd: "undo" | "redo" | "cut" | "copy" | "paste"): void {
  if ((cmd === "undo" || cmd === "redo") && runCodeEditorHistory(cmd)) return;
  document.execCommand(cmd);
}

export function buildMenus(m: MenuCtx): Menu[] {
  const {
    hasWs,
    isSql,
    hasNotebooks,
    hasPalette,
    hasHistory,
    hasAgents,
    hasProcesses,
    hasPrivileges,
    hasTerminal,
    zoomChanged,
    masking,
    isNotebook,
    recentNotebooks,
    ctx,
  } = m;

  return [
    {
      label: t("menu.file"),
      items: [
        {
          id: "new-connection",
          label: t("menu.file.newConnection"),
          enabled: true,
          run: ctx.onNewConnection,
        },
        {
          id: "new-query",
          label: t("menu.file.newQuery"),
          hint: "⌘T",
          enabled: isSql,
          run: () => emitCmd("new-query"),
        },
        {
          id: "brainstorm-board",
          label: t("menu.file.brainstormBoard"),
          // Same gating as New Query: the board is a SQL-workspace surface, so
          // it needs one open to land in.
          enabled: isSql,
          run: () => emitCmd("brainstorm-board"),
        },
        {
          id: "copy-local",
          label: t("menu.file.copyLocal"),
          enabled: isSql,
          run: () => emitCmd("copy-local"),
        },
        // Query notebooks (M47): SQL, CQL and PartiQL workspaces.
        {
          id: "new-notebook",
          label: t("menu.file.newNotebook"),
          enabled: hasNotebooks,
          run: () => emitCmd("new-notebook"),
        },
        // One "Open" parent with a submenu (M35 Task 7). Flat siblings were
        // tried and rejected: the two file entries sat oddly beside the .sql
        // one, and their extension hints wrapped in the shortcut column.
        // Labels carry no ellipses.
        {
          id: "open",
          label: t("menu.file.open"),
          enabled: true,
          sub: [
            {
              id: "open-sql-file",
              label: t("menu.file.openSqlFile"),
              // Loading a .sql buffer needs a query editor to load it into.
              hint: t("menu.file.openSqlFile.hint"),
              enabled: isSql,
              run: () => emitCmd("open-sql-file"),
            },
            {
              id: "open-notebook",
              label: t("menu.file.openNotebook"),
              enabled: hasNotebooks,
              run: () => emitCmd("open-notebook"),
            },
            {
              id: "open-csv",
              label: t("menu.file.openCsv"),
              enabled: true,
              run: ctx.onOpenDataFile,
            },
            {
              id: "open-db-file",
              label: t("menu.file.openDbFile"),
              enabled: true,
              run: ctx.onOpenSqliteFile,
            },
          ],
        },
        {
          id: "open-recent-notebook",
          label: t("menu.file.openRecentNotebook"),
          enabled: hasNotebooks && recentNotebooks.length > 0,
          sub: recentNotebooks.map((r) => ({
            id: "recent:" + r.path,
            label: r.title,
            // A moved or deleted file is greyed out, not an error (B5).
            hint: r.missing ? t("menu.file.recentMissing") : r.path.split(/[\\/]/).pop(),
            enabled: !r.missing,
            run: () => requestOpenNotebook(r.path),
          })),
        },
        {
          id: "notebook-save",
          label: t("menu.file.saveNotebook"),
          hint: "⌘S",
          enabled: isNotebook,
          run: () => emitCmd("notebook-save"),
        },
        {
          id: "notebook-save-as",
          label: t("menu.file.saveNotebookAs"),
          hint: "⇧⌘S",
          enabled: isNotebook,
          run: () => emitCmd("notebook-save-as"),
        },
        "—",
        {
          id: "close-workspace",
          label: t("menu.file.closeWorkspace"),
          enabled: hasWs,
          run: ctx.onCloseWorkspace,
        },
        "—",
        {
          id: "settings",
          label: t("menu.file.settings"),
          hint: "⌘,",
          enabled: true,
          run: ctx.onSettings,
        },
        {
          id: "quit",
          label: t("menu.file.quit", { app: APP_NAME }),
          enabled: true,
          run: ctx.onQuit,
        },
      ],
    },
    {
      label: t("menu.edit"),
      items: [
        { id: "undo", label: t("menu.edit.undo"), enabled: true, run: () => execEdit("undo") },
        { id: "redo", label: t("menu.edit.redo"), enabled: true, run: () => execEdit("redo") },
        // Change history (M48): opens the newest undoable change for review —
        // never undoes on its own.
        {
          id: "undo-data",
          label: t("menu.edit.undoData"),
          hint: "⌥⌘Z",
          enabled: isSql,
          run: () => emitCmd("undo-data"),
        },
        "—",
        { id: "cut", label: t("menu.edit.cut"), enabled: true, run: () => execEdit("cut") },
        { id: "copy", label: t("menu.edit.copy"), enabled: true, run: () => execEdit("copy") },
        { id: "paste", label: t("menu.edit.paste"), enabled: true, run: () => execEdit("paste") },
        "—",
        {
          id: "value-search",
          label: t("ws.sb.searchValues"),
          hint: "⇧⌘F",
          enabled: isSql,
          run: () => emitCmd("value-search"),
        },
      ],
    },
    {
      label: t("menu.view"),
      items: [
        {
          id: "mask",
          label: t(masking ? "menu.view.unmask" : "menu.view.mask"),
          hint: "⇧⌘M",
          enabled: true,
          run: () => emitCmd("mask"),
        },
        {
          id: "palette",
          label: t("menu.view.palette"),
          // The only item with two accelerators. Both are worth showing: ⌘K is
          // the one people look for, ⇧⇧ is the one nobody discovers on their
          // own. Rendered as one hint string so the column stays single-slot.
          hint: "⌘K / ⇧⇧",
          enabled: hasPalette,
          run: () => emitCmd("palette"),
        },
        {
          id: "toggle-sidebar",
          label: t("menu.view.sidebar"),
          hint: "⌘B",
          enabled: hasWs,
          run: toggleSidebar,
        },
        {
          id: "toggle-terminal",
          label: t("menu.view.terminal"),
          hint: "Ctrl+`",
          enabled: hasTerminal,
          run: () => emitCmd("toggle-terminal"),
        },
        {
          id: "schema-map",
          label: t("menu.view.schemaMap"),
          enabled: isSql,
          run: () => emitCmd("schema-map"),
        },
        {
          id: "history",
          label: t("menu.view.history"),
          enabled: hasHistory,
          run: () => emitCmd("history"),
        },
        {
          id: "agents",
          label: t("menu.view.agents"),
          enabled: hasAgents,
          run: () => emitCmd("agents"),
        },
        {
          id: "processes",
          label: t("menu.view.processes"),
          hint: "Ctrl+Shift+P",
          enabled: hasProcesses,
          run: () => emitCmd("processes"),
        },
        {
          id: "privileges",
          label: t("menu.view.privileges"),
          enabled: hasPrivileges,
          run: () => emitCmd("privileges"),
        },
        "—",
        {
          id: "zoom-in",
          label: t("menu.view.zoomIn"),
          hint: "⌘+",
          enabled: true,
          run: () => ctx.onZoom("in"),
        },
        {
          id: "zoom-out",
          label: t("menu.view.zoomOut"),
          hint: "⌘-",
          enabled: true,
          run: () => ctx.onZoom("out"),
        },
        {
          id: "actual-size",
          label: t("menu.view.actualSize"),
          enabled: zoomChanged,
          run: () => ctx.onZoom("reset"),
        },
      ],
    },
    {
      label: t("menu.query"),
      items: [
        {
          id: "run",
          label: t("menu.query.run"),
          hint: "⌘↩",
          enabled: isSql,
          run: () => emitCmd("run"),
        },
        {
          id: "format",
          label: t("menu.query.format"),
          hint: "⇧⌥F",
          enabled: isSql,
          run: () => emitCmd("format"),
        },
        {
          id: "explain",
          label: t("menu.query.explain"),
          enabled: isSql,
          run: () => emitCmd("explain"),
        },
        {
          id: "debug",
          label: t("menu.query.debug"),
          enabled: isSql,
          run: () => emitCmd("debug"),
        },
        {
          id: "compare",
          label: t("menu.query.compare"),
          enabled: isSql,
          run: () => emitCmd("compare"),
        },
        {
          id: "result-chart",
          label: t("menu.query.chart"),
          enabled: isSql,
          run: () => emitCmd("result-chart"),
        },
        "—",
        {
          id: "save-query",
          label: t("menu.query.save"),
          hint: "⌘S",
          enabled: isSql,
          run: () => emitCmd("save-query"),
        },
        {
          // Browsing the saved list needs no query tab (the workspace hosts
          // the drawer), so this follows the workspace, not the active tab.
          id: "saved-queries",
          label: t("menu.query.saved"),
          // Every workspace with a query surface: SQL, and each NoSQL engine's
          // own language (they all dock a terminal; the data-file viewer not).
          enabled: isSql || hasTerminal,
          run: () => emitCmd("saved-queries"),
        },
        {
          // Every workspace with a query surface keeps a run history: the SQL
          // editor, and the NoSQL shells + query tabs (which all dock a
          // terminal). The data-file viewer has neither.
          id: "query-history",
          label: t("menu.query.history"),
          enabled: isSql || hasTerminal,
          run: () => emitCmd("query-history"),
        },
        {
          // Third of the drawers that share the right-hand slot, so it sits
          // with them. Follows the workspace too: the library is global, and
          // the drawer says so when there is no editor to insert into.
          id: "snippets",
          label: t("menu.query.snippets"),
          enabled: isSql || hasTerminal,
          run: () => emitCmd("snippets"),
        },
        "—",
        {
          // The one item in this menu that is ALWAYS enabled. Everything above
          // acts on the SQL workspace in front of you; a schedule names its own
          // connection and runs without one, so the app claims this command and
          // the manager opens from the connect screen too.
          id: "schedules",
          label: t("menu.query.schedules"),
          enabled: true,
          run: () => emitCmd("schedules"),
        },
      ],
    },
    {
      label: t("menu.help"),
      items: [
        { id: "shortcuts", label: t("menu.help.shortcuts"), enabled: true, run: ctx.onShortcuts },
        {
          id: "example-notebook",
          label: t("menu.help.exampleNotebook"),
          enabled: isSql,
          run: () => emitCmd("example-notebook"),
        },
        "—",
        {
          id: "check-updates",
          label: t("menu.help.checkUpdates"),
          enabled: true,
          run: ctx.onCheckUpdates,
        },
        {
          id: "about",
          label: t("menu.help.about", { app: APP_NAME }),
          enabled: true,
          run: ctx.onAbout,
        },
      ],
    },
  ];
}
