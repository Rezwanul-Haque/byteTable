// Command palette — ported from the prototype's workspace.jsx
// `CommandPalette` (spec §3.9). MINIMAL per the task acceptance ("palette can
// ship with table-jump only"): the floor is jumping to a table; we also
// include schema switches and "New SQL query" since they are trivial given
// the store actions already exist.
//
// Included categories: tables in the current schema (from the introspection
// cache, with "N rows" hints), schema switches (when >1 schema), New SQL
// query. OMITTED this milestone: structures (M7), saved queries (M6 store),
// schema map command, close workspace — these arrive with their features.
//
// Drawn by the shared `PaletteDialog`; the keyboard hook in WorkspaceShell
// toggles it.

import { toggleMask } from "../../masking/state";
import { useEffect, useMemo } from "react";

import { useT } from "../../../shared/i18n/useT";
import { emitCmd } from "../../../shared/ui/btCmd";
import { toggleSidebar } from "../../../shared/ui/sidebarCollapse";
import { shellLabel, usePanelStore } from "../../console/state";
import { tablesKey, useIntrospectionStore } from "../../introspection/state";
import { isDiffable } from "../../schema_diff/handles";
import { selectQueriesForConnection, useSavedQueriesStore } from "../../saved_queries/state";
import { PRIV_SOURCES } from "../../privileges/api";
import { useValueSearchStore } from "../../value_search/state";
import { isAssistantEngine } from "../../assistant/logic";
import { useAssistantStore } from "../../assistant/state";
import { useSettingsStore } from "../../settings/state";
import { useWorkspacesStore } from "../state";
import type { Workspace } from "../types";
import { homeSchema, isDataFileWorkspace } from "../types";
import { PaletteDialog, type PaletteCommand } from "./PaletteDialog";

/**
 * One palette row. Its `id` is the React key and nothing else — no handler
 * reads it. The fixed commands are all `cmd-`-prefixed to keep them out of the
 * entity rows' namespaces (`open-<table>`, `schema-<name>`, `saved-<id>`),
 * which are built from user data: a table called "terminal" or a schema
 * called "map" would otherwise collide with a command and duplicate a key.
 */
type Command = PaletteCommand;

interface CommandPaletteProps {
  workspace: Workspace;
  onClose: () => void;
}

/**
 * Hand a request to the assistant drawer of the workspace's SQL tab. The
 * request goes through the assistant store: the SQL tab on screen picks it up
 * at once, and when the active tab is something else a fresh SQL tab is opened
 * and picks it up on mount. `text` asks the assistant that, through the
 * drawer's normal review path.
 */
function askAssistantFrom(
  activeIsSql: boolean,
  openSqlTab: () => void,
  what: "ask" | "panel",
  text?: string,
): void {
  useAssistantStore.getState().requestOpen(what, text);
  if (!activeIsSql) openSqlTab();
}

export function CommandPalette({ workspace, onClose }: CommandPaletteProps) {
  // Through the hook, not the module import: that both re-renders this list on a
  // language switch and makes `t` a valid dependency for the memo below.
  const t = useT();
  const openTableTab = useWorkspacesStore((state) => state.openTableTab);
  const openSqlTab = useWorkspacesStore((state) => state.openSqlTab);
  const openSqlTabWith = useWorkspacesStore((state) => state.openSqlTabWith);
  const openMapTab = useWorkspacesStore((state) => state.openMapTab);
  const openProcessesTab = useWorkspacesStore((state) => state.openProcessesTab);
  const isFile = isDataFileWorkspace(workspace);
  const openSubsetTab = useWorkspacesStore((state) => state.openSubsetTab);
  const openHistoryTab = useWorkspacesStore((state) => state.openHistoryTab);
  const masking = useSettingsStore((state) => state.settings.maskOn);
  const openPrivilegesTab = useWorkspacesStore((state) => state.openPrivilegesTab);
  const openDiffTab = useWorkspacesStore((state) => state.openDiffTab);
  const openBoardTab = useWorkspacesStore((state) => state.openBoardTab);
  const patchWorkspaceUi = useWorkspacesStore((state) => state.patchWorkspaceUi);
  const openPanel = usePanelStore((state) => state.openPanel);
  const openValueSearch = useValueSearchStore((state) => state.openModal);
  const tablesMap = useIntrospectionStore((state) => state.tables);
  const savedQueries = useSavedQueriesStore((state) => state.savedQueries);
  const loadSaved = useSavedQueriesStore((state) => state.load);
  // Subscribe to the locale so the memoised command labels rebuild when the
  // language changes (t() is read at build time inside the memo).

  // Warm the global saved-query store so palette items appear even if the user
  // has not opened a SQL tab yet (guarded inside the store; cheap to re-call).
  useEffect(() => {
    void loadSaved();
  }, [loadSaved]);

  const { handleId } = workspace;
  const schemaName =
    (workspace.ui.schemaName !== undefined &&
    workspace.schemas.some((s) => s.name === workspace.ui.schemaName)
      ? workspace.ui.schemaName
      : homeSchema(workspace)) ?? "main";

  const activeIsSql =
    (workspace.ui.tabs ?? []).find((tb) => tb.id === workspace.ui.activeTabId)?.kind === "sql";
  const engine = workspace.info.engine;

  const commands = useMemo<Command[]>(() => {
    const tables = tablesMap[tablesKey(handleId, schemaName)]?.tables ?? [];
    const tableCmds: Command[] = tables.map((tb) => ({
      id: "open-" + tb.name,
      icon: "table",
      label: tb.name,
      hint:
        tb.approxRowCount === null ? undefined : t("ws.rows.count", { count: tb.approxRowCount }),
      run: () => openTableTab(schemaName, tb.name),
    }));
    const schemaCmds: Command[] =
      workspace.schemas.length > 1
        ? workspace.schemas
            .filter((s) => s.name !== schemaName)
            .map((s) => ({
              id: "schema-" + s.name,
              icon: "schema",
              label: t("ws.palette.switchSchema", { name: s.name }),
              hint:
                s.tableCount === null
                  ? undefined
                  : t("ws.palette.tablesHint", { count: s.tableCount }),
              run: () => patchWorkspaceUi(workspace.id, { schemaName: s.name }),
            }))
        : [];
    // The one APP-level command here (every other one acts on this workspace),
    // so it goes over the bus to App.tsx rather than through the store.
    const newConnection: Command = {
      id: "cmd-new-connection",
      icon: "add_link",
      label: t("menu.file.newConnection"),
      hint: t("ws.palette.newConnHint"),
      run: () => emitCmd("new-connection"),
    };
    const newSql: Command = {
      id: "cmd-new-sql",
      icon: "terminal",
      label: t("ws.palette.newSql"),
      hint: "⌘T",
      run: openSqlTab,
    };
    const sidebar: Command = {
      id: "cmd-toggle-sidebar",
      icon: "left_panel_close",
      label: t("menu.view.sidebar"),
      hint: "⌘B",
      run: toggleSidebar,
    };
    const shell = shellLabel(workspace.saved.engine);
    const openTerminal: Command = {
      id: "cmd-open-terminal",
      icon: "terminal",
      label: t("ws.palette.openTerminal", { shell }),
      hint: "Ctrl+`",
      run: () => openPanel(workspace.id, shell),
    };
    const board: Command = {
      id: "cmd-board",
      icon: "draw",
      label: t("menu.file.brainstormBoard"),
      hint: t("ws.palette.boardHint"),
      run: () => openBoardTab(schemaName),
    };
    const schemaMap: Command = {
      id: "cmd-schema-map",
      // Matches the map TAB's icon (TAB_ICONS.map), as processes and privileges
      // do — recognising the destination matters more than avoiding the clash
      // with the schema-switch rows above, whose labels are unmistakable.
      icon: "schema",
      label: t("menu.view.schemaMap"),
      hint: t("ws.palette.mapHint"),
      run: () => openMapTab(schemaName),
    };
    // Change history (M48): SQL workspaces only.
    const historyCmds: Command[] =
      workspace.kind === "sql"
        ? [
            {
              id: "cmd-history",
              icon: "history",
              label: t("history.palette.open"),
              run: () => openHistoryTab(),
            },
            {
              id: "cmd-undo-last",
              icon: "undo",
              label: t("history.palette.undoLast"),
              hint: "⌥⌘Z",
              run: () => openHistoryTab({ focus: "undoable" }),
            },
          ]
        : [];
    // Copy to local: SQL workspaces, and not a CSV file's scratch database.
    const copyCmds: Command[] =
      workspace.kind === "sql" && !isFile
        ? [
            {
              id: "cmd-copy-local",
              icon: "move_down",
              label: t("subset.title"),
              hint: t("subset.palette.hint"),
              run: () => openSubsetTab(schemaName),
            },
          ]
        : [];
    // Agent access (ADR-0055): SQL workspaces only, like the feature itself.
    const agentCmds: Command[] =
      workspace.kind === "sql"
        ? [
            {
              id: "cmd-agents",
              icon: "smart_toy",
              label: t("agents.palette.activity"),
              hint: t("agents.palette.activityHint"),
              run: () => emitCmd("agents"),
            },
            {
              id: "cmd-agents-settings",
              icon: "smart_toy",
              label: t("agents.palette.settings"),
              hint: t("agents.palette.settingsHint"),
              run: () => useSettingsStore.getState().openSettings("agents"),
            },
          ]
        : [];
    // Data masking (M49): names the opposite of the current state.
    const maskCmd: Command = {
      id: "cmd-mask",
      icon: masking ? "visibility" : "visibility_off",
      label: t(masking ? "mask.palette.off" : "mask.palette.on"),
      hint: "⇧⌘M",
      run: () => toggleMask(),
    };
    const processes: Command = {
      id: "cmd-processes",
      icon: "monitor_heart",
      label: t("menu.view.processes"),
      hint: t("ws.palette.procHint"),
      run: () => openProcessesTab(schemaName),
    };
    // Only the engines whose privileges ByteTable reads (PRIV_SOURCES) —
    // Redis/Mongo/SQLite model access differently and have no entry.
    const privCmds: Command[] =
      workspace.saved.engine in PRIV_SOURCES
        ? [
            {
              id: "cmd-privileges",
              icon: "admin_panel_settings",
              label: t("menu.view.privileges"),
              hint: t("ws.palette.privHint"),
              run: () => openPrivilegesTab(schemaName),
            },
          ]
        : [];
    // Search-all-tables. Relational workspaces only: the sweep rides on
    // `fetch_rows`, which only the SQL engine family implements. Reads only,
    // so there is no read-only gate; the modal states the full-scan cost.
    const valueSearchCmds: Command[] =
      workspace.kind === "sql"
        ? [
            {
              id: "cmd-value-search",
              icon: "travel_explore",
              label: t("ws.sb.searchValues"),
              hint: t("ws.palette.valueSearchHint"),
              run: () => openValueSearch(handleId, schemaName),
            },
          ]
        : [];
    // Schema diff (M28) — only for the engines with a structural snapshot.
    const diffCmds: Command[] = isDiffable(workspace.saved)
      ? [
          {
            id: "cmd-diff",
            icon: "difference",
            label: t("ws.tabTitle.diff"),
            hint: t("ws.palette.diffHint"),
            run: openDiffTab,
          },
        ]
      : [];
    // The three right-hand drawers live in WorkspaceContent's local state, so
    // these ask for them over the bt:cmd bus — the same path the Query menu
    // items take — instead of reaching across for another component's state.
    // That component is always mounted beside the palette, so the emits land.
    // `savedList`, not `savedQueries` — that name is taken by the store's
    // saved-query array, which the per-query rows below are built from.
    const savedList: Command = {
      id: "cmd-saved-queries",
      icon: "bookmarks",
      label: t("menu.query.saved"),
      hint: t("ws.palette.savedListHint"),
      run: () => emitCmd("saved-queries"),
    };
    const queryHistory: Command = {
      id: "cmd-query-history",
      icon: "history",
      label: t("menu.query.history"),
      hint: t("ws.palette.historyHint"),
      run: () => emitCmd("query-history"),
    };
    const askAssistant = (what: "ask" | "panel") => askAssistantFrom(activeIsSql, openSqlTab, what);
    // M44: the assistant, for the SQL engines only. Ask / explain open the
    // active SQL tab's drawer — or a fresh SQL tab that picks the request up.
    const aiCmds: Command[] = isAssistantEngine(workspace.info.engine)
      ? [
          {
            id: "cmd-ai-ask",
            icon: "auto_awesome",
            label: t("ai.palette.ask"),
            hint: "⌘I",
            run: () => askAssistant("ask"),
          },
          {
            id: "cmd-ai-explain",
            icon: "menu_book",
            label: t("ai.palette.explain"),
            run: () => askAssistant("panel"),
          },
          {
            id: "cmd-ai-settings",
            icon: "settings",
            label: t("ai.palette.settings"),
            run: () => useSettingsStore.getState().openSettings("ai"),
          },
        ]
      : [];
    // M47: query notebooks — new, open a file, or the worked example. A SQL
    // workspace surface, available with or without a query tab.
    const notebookCmds: Command[] =
      workspace.kind === "sql"
        ? [
            {
              id: "cmd-new-notebook",
              icon: "menu_book",
              label: t("notebook.palette.new"),
              hint: t("notebook.palette.newHint"),
              run: () => emitCmd("new-notebook"),
            },
            {
              id: "cmd-open-notebook",
              icon: "folder_open",
              label: t("notebook.palette.open"),
              run: () => emitCmd("open-notebook"),
            },
            {
              id: "cmd-example-notebook",
              icon: "menu_book",
              label: t("notebook.palette.example"),
              hint: t("notebook.palette.exampleHint"),
              run: () => emitCmd("example-notebook"),
            },
          ]
        : [];
    // M45: debug the active SQL tab's statement (palette and Query menu).
    const debugCmds: Command[] = activeIsSql
      ? [
          {
            id: "cmd-debug",
            icon: "bug_report",
            label: t("debug.palette"),
            run: () => emitCmd("debug"),
          },
          {
            id: "cmd-compare",
            icon: "compare_arrows",
            label: t("compare.palette"),
            hint: t("compare.paletteHint"),
            run: () => emitCmd("compare"),
          },
          {
            id: "cmd-result-chart",
            icon: "bar_chart",
            label: t("chart.palette"),
            run: () => emitCmd("result-chart"),
          },
        ]
      : [];
    const snippets: Command = {
      id: "cmd-snippets",
      icon: "bolt",
      label: t("menu.query.snippets"),
      hint: t("ws.palette.snipHint"),
      run: () => emitCmd("snippets"),
    };
    // Saved queries visible from this workspace (global + this-workspace-
    // attached). Selecting one opens a fresh SQL tab seeded with its SQL, and
    // linked to it so saving from that tab updates the entry. Its parameter
    // declarations and last-used values come along, so a parameterized query
    // opened from here is as ready to run as one opened from the drawer.
    const savedCmds: Command[] = selectQueriesForConnection(savedQueries, workspace.saved.id).map(
      (q) => ({
        id: "saved-" + q.id,
        icon: "bookmark",
        label: q.name,
        hint: t("ws.palette.savedHint"),
        run: () => openSqlTabWith(q.sql, q.id, undefined, q.paramValues ?? {}, q.params ?? []),
      }),
    );
    // Tables and schemas stay on top — jumping to a table is what the palette
    // is for, and a filter-less open should show that first. The commands below
    // them follow the app menus' order (File, then View, then Query), so the
    // two surfaces are learnable as one. Individual saved queries go last:
    // there can be dozens, and they would otherwise bury the commands.
    return [
      ...tableCmds,
      ...schemaCmds,
      newConnection,
      newSql,
      board,
      sidebar,
      openTerminal,
      schemaMap,
      processes,
      maskCmd,
      ...historyCmds,
      ...copyCmds,
      ...agentCmds,
      ...privCmds,
      ...valueSearchCmds,
      ...diffCmds,
      savedList,
      queryHistory,
      snippets,
      ...notebookCmds,
      ...debugCmds,
      ...aiCmds,
      ...savedCmds,
    ];
  }, [
    masking,
    openHistoryTab,
    openSubsetTab,
    isFile,
    tablesMap,
    handleId,
    schemaName,
    workspace.schemas,
    workspace.id,
    workspace.saved,
    savedQueries,
    openTableTab,
    openSqlTab,
    openSqlTabWith,
    openBoardTab,
    openMapTab,
    openProcessesTab,
    openPrivilegesTab,
    openDiffTab,
    patchWorkspaceUi,
    openPanel,
    openValueSearch,
    workspace.kind,
    workspace.info.engine,
    activeIsSql,
    t,
  ]);

  // Nothing matched: the typed text becomes a question for the assistant
  // (SQL engines only), so Enter still does something useful.
  const askFor = (asked: string): Command | null =>
    isAssistantEngine(engine)
      ? {
          id: "cmd-ai-ask-text",
          icon: "auto_awesome",
          label: t("ai.palette.askFor", { text: asked }),
          hint: t("ai.palette.askForHint"),
          run: () => askAssistantFrom(activeIsSql, openSqlTab, "ask", asked),
        }
      : null;

  return (
    <PaletteDialog
      commands={commands}
      placeholder={t("ws.palette.placeholder")}
      onClose={onClose}
      onNoMatch={askFor}
    />
  );
}
