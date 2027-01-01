// Sidebar — ported from the prototype's sidebar.jsx (spec §3.3): workspace
// header, schema switcher popover, refresh, searchable table list with
// inline expandable column lists, table context menu, "New SQL query"
// footer. Backed by real introspection via the introspection slice's cache
// (this component composes workspace identity; the data lives there).
//
// Per-workspace state split (WorkspaceUiState doc): structural sidebar state
// — selected schema, expanded tables — lives on `workspace.ui` so switching
// workspaces preserves it; the search text and open popovers are transient
// local state (prototype keeps them local too) and reset with the component
// (App keys the sidebar by workspace id).
//
// M4: opening tables/SQL/map now drive the tab system (store actions). The
// `.active` table styling is wired — a table row lights up when the active
// tab is a table tab for this schema+table. M7: "View structure" opens (or
// focuses + switches) the table tab in structure mode (§3.6).

import { useEffect, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";

import { appErrorMessage } from "../../../shared/api/error";
import { useT } from "../../../shared/i18n/useT";
import { useBtCmd } from "../../../shared/ui/btCmd";
import { Btn } from "../../../shared/ui/Btn";
import { EngineMark } from "../../../shared/ui/EngineMark";
import { dropWordSelection } from "../../../shared/ui/dropWordSelection";
import { Icon } from "../../../shared/ui/Icon";
import { IconBtn } from "../../../shared/ui/IconBtn";
import { ENV_COLOR } from "../../../shared/ui/envColors";
import { SidebarObjectGroups } from "../../db_objects/components/SidebarObjectGroups";
import { isDiffable } from "../../schema_diff/handles";
import { useToast } from "../../../shared/ui/toastContext";
import { LanguageChip } from "../../../shared/ui/LanguageChip";
import { ReadOnlyTag } from "../../../shared/ui/ReadOnlyTag";
import { normalizeEnv } from "../../../shared/types";
import {
  connectionDetail,
  connectionIsTunneled,
  connectionSchemas,
  tunnelTitle,
  type SchemaInfo,
} from "../../connections/api";
import { CreateSchemaModal } from "../../export/components/CreateSchemaModal";
import { CreateTableModal } from "../../export/components/CreateTableModal";
import { DeleteSchemaModal } from "../../export/components/DeleteSchemaModal";
import { DropTableModal } from "../../export/components/DropTableModal";
import { EmptySchemaModal } from "../../export/components/EmptySchemaModal";
import { ExportProgressModal } from "../../export/components/ExportProgressModal";
import { TruncateModal } from "../../export/components/TruncateModal";
import { GenerateModal } from "../../generate/components/GenerateModal";
import { ValueSearchModal } from "../../value_search/components/ValueSearchModal";
import { useValueSearchStore } from "../../value_search/state";
import { useGenerateStore } from "../../generate/state";
import { type ExportKind } from "../../export/exportFlow";
import { ImportModal } from "../../import/components/ImportModal";
import { SchemaImportModal } from "../../import/components/SchemaImportModal";
import { tablesKey, columnsKey, useIntrospectionStore } from "../../introspection/state";
import { useSettingsStore } from "../../settings/state";
import { useAutoRefresh } from "../../settings/hooks/useAutoRefresh";
import { useScopeWorkspaces } from "../scopes";
import { ScopeSplitAction, ScopeSplitHint } from "./ScopeSplitAction";
import { ScopeSwitcherModal } from "./ScopeSwitcherModal";
import { useWorkspacesStore } from "../state";
import { guardWorkspaceClose } from "../../notebooks/state";
import { useTabMetaStore } from "../tabMeta";
import type { Workspace } from "../types";
import { selectedSchema } from "../types";
import "./Sidebar.css";

/** Stable default so the no-expansions case never re-triggers effects. */
const NO_EXPANDED: string[] = [];

/**
 * Engines whose server internals the switcher's "Show system schemas" toggle
 * can reveal — the ones with a `list_system_schemas` impl on the Rust side.
 * SQLite has no such schemas; SQL Server has them but keeps them in the hidden
 * Resource database, out of reach of the catalog views the adapter reads. The
 * toggle is not offered for either.
 */
const SYSTEM_SCHEMA_ENGINES = new Set<string>(["mysql", "postgres", "clickhouse"]);

/** Engine display labels for the connection header's detail line. */
const ENGINE_LABEL: Record<string, string> = {
  sqlite: "SQLite",
  mysql: "MySQL",
  postgres: "PostgreSQL",
  redis: "Redis",
};

/** The context menu's anchor + target table. */
interface CtxMenu {
  x: number;
  y: number;
  table: string;
}

// Approximate rendered size of the context menu, for clamping it inside the
// viewport (min-width 190 + padding). M15 grew it to 7 items + a separator;
// "Open in new tab" adds one more `.ctx-item` (~31px: 12.5px text + 7px padding
// each side), and "Drop table" one more again, so a right-click near the
// bottom edge still lifts the whole menu into view.
const CTX_MENU_W = 200;
const CTX_MENU_H = 343;

/**
 * Roving-focus keyboard nav shared by the schema popover and the context
 * menu (role=menu): arrows cycle the menuitems, Home/End jump. Escape is
 * handled by the global close listener.
 */
function onMenuKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
  const { key } = event;
  if (key !== "ArrowDown" && key !== "ArrowUp" && key !== "Home" && key !== "End") return;
  const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("[role^='menuitem']"));
  if (items.length === 0) return;
  event.preventDefault();
  const current = items.indexOf(document.activeElement as HTMLElement);
  let next: number;
  if (key === "Home") next = 0;
  else if (key === "End") next = items.length - 1;
  else if (key === "ArrowDown") next = current < 0 ? 0 : (current + 1) % items.length;
  else next = current <= 0 ? items.length - 1 : current - 1;
  items[next]?.focus();
}

export function Sidebar({ workspace }: { workspace: Workspace }) {
  const t = useT();
  const toast = useToast();
  const closeWorkspace = useWorkspacesStore((state) => state.closeWorkspace);
  const openSubsetTab = useWorkspacesStore((state) => state.openSubsetTab);
  const openHistoryTab = useWorkspacesStore((state) => state.openHistoryTab);
  const patchWorkspaceUi = useWorkspacesStore((state) => state.patchWorkspaceUi);
  const setWorkspaceSchemas = useWorkspacesStore((state) => state.setWorkspaceSchemas);
  const openTableTab = useWorkspacesStore((state) => state.openTableTab);
  const openTableOverview = useWorkspacesStore((state) => state.openTableOverview);
  const openSqlTab = useWorkspacesStore((state) => state.openSqlTab);
  const openMapTab = useWorkspacesStore((state) => state.openMapTab);
  const openBoardTab = useWorkspacesStore((state) => state.openBoardTab);
  const openDiffTab = useWorkspacesStore((state) => state.openDiffTab);
  const closeTab = useWorkspacesStore((state) => state.closeTab);

  // M32, shared engine-wide in M33: which schemas already have their own
  // workspace, and the create-or-focus action behind the split icon.
  const { openedScopes: openedSchemas, openScope: onOpenSchemaWorkspace } =
    useScopeWorkspaces(workspace);

  const { handleId } = workspace;
  const engine = workspace.saved.engine;

  // "Show system schemas" (a persisted setting, toggled from the switcher):
  // whether the schema list also carries the server's own schemas.
  const showSystemSchemas = useSettingsStore((s) => s.settings.showSystemSchemas);
  // M36: dropdown (default) or an icon that opens the list in a modal.
  const scopeSwitcher = useSettingsStore((s) => s.settings.scopeSwitcher);
  const setSetting = useSettingsStore((s) => s.setSetting);
  const canShowSystemSchemas = SYSTEM_SCHEMA_ENGINES.has(engine);

  // Selected schema: per-workspace ui state, defaulting to the first schema
  // the connection listed (SQLite: always "main"). If a refresh dropped the
  // selected schema (out-of-band DETACH), fall back rather than introspect
  // a ghost.
  const schemaName = selectedSchema(workspace) ?? (engine === "sqlite" ? "main" : "");
  const expandedTables = workspace.ui.expandedTables ?? NO_EXPANDED;

  // Active-table styling (§3.3/§3.4 restored): the sidebar row matching the
  // active tab — when it is a table tab in the currently-selected schema —
  // gets `.active` + an accent table icon. Read off the workspace's ui
  // (the prop is the live store object, re-rendered on tab changes).
  const tabs = workspace.ui.tabs ?? [];
  const activeTab = tabs.find((t) => t.id === workspace.ui.activeTabId) ?? null;
  const activeTable =
    activeTab?.kind === "table" && activeTab.schema === schemaName ? activeTab.table : null;

  // Introspection cache. Whole-map selects are fine here: entries change
  // only on (rare) fetch completions, unlike the per-keystroke ui churn the
  // narrow-selector rule in types.ts is about.
  const tKey = tablesKey(handleId, schemaName);
  const tablesEntry = useIntrospectionStore((state) => state.tables[tKey]);
  const tablesMap = useIntrospectionStore((state) => state.tables);
  const columnsMap = useIntrospectionStore((state) => state.columns);
  const errorsMap = useIntrospectionStore((state) => state.errors);
  const loadTables = useIntrospectionStore((state) => state.loadTables);
  const loadColumns = useIntrospectionStore((state) => state.loadColumns);
  const invalidateObjects = useIntrospectionStore((state) => state.invalidateObjects);

  // Transient local state (prototype sidebar.jsx keeps the same set local).
  const [query, setQuery] = useState("");
  const [ctxMenu, setCtxMenu] = useState<CtxMenu | null>(null);
  const [schemaOpen, setSchemaOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  // M15 Task 2: which table the truncate modal targets (null when closed), and
  // the same for the drop-table modal (which removes the table outright).
  const [truncateTarget, setTruncateTarget] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  // The export-in-progress (drives the progress modal): the kind + (for a table
  // export) its name. null = no export open.
  const [exportJob, setExportJob] = useState<{
    kind: ExportKind;
    table?: string;
  } | null>(null);
  // M15 SQL enhancements: the schema-actions three-dot menu, the table-level
  // import modal target, and the schema-level dump-import modal.
  const [schemaMenu, setSchemaMenu] = useState(false);
  const [importTarget, setImportTarget] = useState<string | null>(null);
  const [schemaImportOpen, setSchemaImportOpen] = useState(false);
  // M15 SQL enhancements: the destructive empty-schema confirm (drops every
  // table, keeps the schema). M34: and the delete-schema one, which removes the
  // schema itself.
  const [emptySchemaOpen, setEmptySchemaOpen] = useState(false);
  const [deleteSchemaOpen, setDeleteSchemaOpen] = useState(false);
  // M16: open the Generate-data modal for this (handle, schema).
  const openGenerate = useGenerateStore((s) => s.openModal);
  const openValueSearch = useValueSearchStore((s) => s.openModal);
  // ⇧⌘F and Edit → Search all tables. SQL workspaces only, like the palette
  // command: the sweep rides on `fetch_rows`.
  useBtCmd("value-search", () => {
    if (workspace.kind === "sql") openValueSearch(handleId, schemaName);
  });
  // Create-schema modal (from the schema switcher's "Create schema" item).
  const [createSchemaOpen, setCreateSchemaOpen] = useState(false);
  // Only reachable in `icon` mode; the dropdown has its own popover state.
  const [schemaModalOpen, setSchemaModalOpen] = useState(false);
  // Create-table modal (from the schema-actions menu's "Create table" item).
  const [createTableOpen, setCreateTableOpen] = useState(false);
  const secActionsRef = useRef<HTMLDivElement | null>(null);
  const secActionsBtnRef = useRef<HTMLButtonElement | null>(null);

  // Focus bookkeeping for the popover/menu (Rail pattern): focus moves into
  // the menu on open and back to its opener on close.
  const schemaBtnRef = useRef<HTMLButtonElement | null>(null);
  const ctxOpenerRef = useRef<HTMLElement | null>(null);
  const schemaPopRef = useRef<HTMLDivElement | null>(null);
  const ctxMenuRef = useRef<HTMLDivElement | null>(null);

  // Load the selected schema's tables (cache-first — switching back to a
  // visited schema/workspace renders instantly).
  useEffect(() => {
    void loadTables(handleId, schemaName);
  }, [handleId, schemaName, loadTables]);

  // Reconcile the schema list with the "Show system schemas" toggle: the
  // payload `connection_open` returned never carries system schemas, and
  // flipping the setting has to reach every workspace already open. Keyed off
  // a ref rather than "does the list contain a system schema?" — the latter
  // never settles on an engine that reports none.
  const syncedSystemRef = useRef(false);
  useEffect(() => {
    if (syncedSystemRef.current === showSystemSchemas) return;
    syncedSystemRef.current = showSystemSchemas;
    if (!canShowSystemSchemas) return;
    void (async () => {
      try {
        setWorkspaceSchemas(workspace.id, await connectionSchemas(handleId, showSystemSchemas));
      } catch {
        /* keep the current list — the switcher stays usable either way */
      }
    })();
  }, [showSystemSchemas, canShowSystemSchemas, handleId, workspace.id, setWorkspaceSchemas]);

  // Settings-driven auto-refresh: refetch the table list so new / dropped
  // tables show up, but KEEP column/meta caches (keepColumnCaches) so an open
  // Structure view isn't evicted + reloaded on every tick. Sidebar list only —
  // the active grid stays manual. The returned flag spins the refresh icon.
  const autoSpinning = useAutoRefresh(
    () => void loadTables(handleId, schemaName, { force: true, keepColumnCaches: true }),
  );

  // Lazily fetch columns for expanded tables that exist in the current
  // list. Re-runs when refresh rewrites the entry (fetchedAt bump dropped
  // the schema's column caches), so expanded rows re-introspect too.
  useEffect(() => {
    if (!tablesEntry) return;
    const present = new Set(tablesEntry.tables.map((t) => t.name));
    for (const name of expandedTables) {
      if (present.has(name)) void loadColumns(handleId, schemaName, name);
    }
  }, [tablesEntry, expandedTables, handleId, schemaName, loadColumns]);

  // Outside mousedown / Escape / window blur close the popover and context
  // menu (prototype effect + the Rail's Escape handling).
  useEffect(() => {
    if (!ctxMenu && !schemaOpen && !schemaMenu) return;
    const close = () => {
      setCtxMenu(null);
      setSchemaOpen(false);
      setSchemaMenu(false);
    };
    const onDown = (event: MouseEvent) => {
      if (
        event.target instanceof Element &&
        event.target.closest(".schema-pop, .schema-btn, .ctx-menu, .sec-actions")
      )
        return;
      close();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      close();
      // Return focus to the element that opened whatever was on top.
      if (ctxMenu) ctxOpenerRef.current?.focus();
      else if (schemaMenu) secActionsBtnRef.current?.focus();
      else schemaBtnRef.current?.focus();
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("blur", close);
    };
  }, [ctxMenu, schemaOpen, schemaMenu]);

  // Move focus into the menu/popover when it opens (a11y: keyboard users
  // land on the first item / the active schema).
  useEffect(() => {
    if (!ctxMenu) return;
    ctxMenuRef.current?.querySelector<HTMLElement>("[role='menuitem']")?.focus();
  }, [ctxMenu]);
  useEffect(() => {
    if (!schemaOpen) return;
    const pop = schemaPopRef.current;
    (
      pop?.querySelector<HTMLElement>("[aria-checked='true']") ??
      pop?.querySelector<HTMLElement>("[role^='menuitem']")
    )?.focus();
  }, [schemaOpen]);
  useEffect(() => {
    if (!schemaMenu) return;
    secActionsRef.current
      ?.querySelector<HTMLElement>(".sec-actions-menu [role='menuitem']")
      ?.focus();
  }, [schemaMenu]);

  // The switcher lists user schemas first, then the server's own behind a
  // separator. A system schema is browsable but never writable from here:
  // `schemaIsSystem` drops the schema- and table-level write actions, which
  // the engines refuse anyway (mutate.rs `is_system_schema`). A read-only
  // workspace drops the same set, via `noWrites` below.
  const userSchemas = workspace.schemas.filter((s) => !s.isSystem);
  const systemSchemas = workspace.schemas.filter((s) => s.isSystem);
  const schemaIsSystem = systemSchemas.some((s) => s.name === schemaName);
  // A read-only workspace is as unwritable as a system schema, and for exactly
  // the same reason: the backend refuses these commands, so offering them could
  // only ever produce an error toast. One flag drives both.
  const noWrites = schemaIsSystem || workspace.readOnly;

  const tables = tablesEntry?.tables ?? null;
  const tablesError = errorsMap[tKey];
  const trimmed = query.trim().toLowerCase();
  const filtered =
    tables?.filter((t) => trimmed === "" || t.name.toLowerCase().includes(trimmed)) ?? [];

  const setSchema = (name: string) => {
    patchWorkspaceUi(workspace.id, { schemaName: name });
    setSchemaOpen(false);
    schemaBtnRef.current?.focus();
  };

  // After creating a schema: re-introspect the connection's schema list (so the
  // new one appears in the switcher), then switch to it.
  const onSchemaCreated = (newName: string) => {
    void (async () => {
      try {
        setWorkspaceSchemas(workspace.id, await connectionSchemas(handleId, showSystemSchemas));
      } catch {
        /* keep the stale list — we still switch to the new schema below */
      }
      setSchema(newName);
    })();
  };

  // After deleting a schema (M34): re-introspect, then switch to a survivor.
  // The workspace cannot be left pointing at a schema that no longer exists —
  // the table list would just error. Prefer the connection's conventional
  // default, else the first remaining schema; if nothing is left, "" puts the
  // sidebar in its no-schema state rather than a broken one.
  const onSchemaDeleted = (deleted: string) => {
    void (async () => {
      let remaining = workspace.schemas
        .filter((s) => !s.isSystem && s.name !== deleted)
        .map((s) => s.name);
      try {
        const fresh = await connectionSchemas(handleId, showSystemSchemas);
        setWorkspaceSchemas(workspace.id, fresh);
        remaining = fresh
          .filter((s) => !s.isSystem)
          .map((s) => s.name)
          .filter((n) => n !== deleted);
      } catch {
        /* keep the locally-filtered list — we still have to switch below */
      }
      const preferred = remaining.find((n) => n === "public" || n === "dbo");
      setSchema(preferred ?? remaining[0] ?? "");
    })();
  };

  const toggleExpanded = (name: string) => {
    patchWorkspaceUi(workspace.id, {
      expandedTables: expandedTables.includes(name)
        ? expandedTables.filter((t) => t !== name)
        : [...expandedTables, name],
    });
  };

  // Refresh: re-introspect schemas + tables (force — picks up out-of-band
  // DDL), spinning for at least 750ms so the feedback is perceivable, then
  // toast the prototype's exact copy.
  const refresh = () => {
    if (refreshing) return;
    setRefreshing(true);
    const started = Date.now();
    // Full object re-introspect (lists + cached definitions) so a manual
    // refresh picks up objects AND edited definitions made out-of-band (e.g. a
    // CREATE OR REPLACE VIEW in the SQL editor) — an open viewer refetches its
    // DDL. (Auto-refresh stays lists-only to avoid viewer flicker per tick.)
    invalidateObjects(handleId, schemaName);
    void (async () => {
      let refreshed: number | null = null;
      let failure: string | null = null;
      try {
        const [schemas, fresh] = await Promise.all([
          connectionSchemas(handleId, showSystemSchemas),
          loadTables(handleId, schemaName, { force: true }),
        ]);
        setWorkspaceSchemas(workspace.id, schemas);
        if (fresh) refreshed = fresh.length;
        else failure = useIntrospectionStore.getState().errors[tKey] ?? t("ws.sb.refreshFail");
      } catch (err) {
        failure = appErrorMessage(err, t("ws.sb.refreshFail"));
      }
      const remaining = 750 - (Date.now() - started);
      if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining));
      setRefreshing(false);
      if (failure === null) {
        toast(t("ws.sb.refreshed", { schema: schemaName, count: refreshed ?? 0 }), "ok");
      } else {
        toast(failure, "err");
      }
    })();
  };

  const openCtxMenu = (x: number, y: number, table: string, opener: HTMLElement) => {
    ctxOpenerRef.current = opener;
    setSchemaOpen(false);
    setCtxMenu({
      x: Math.max(0, Math.min(x, window.innerWidth - CTX_MENU_W)),
      y: Math.max(0, Math.min(y, window.innerHeight - CTX_MENU_H)),
      table,
    });
  };

  const closeCtxMenu = (refocus: boolean) => {
    setCtxMenu(null);
    if (refocus) ctxOpenerRef.current?.focus();
  };

  // M4 tab opens (store actions on the active workspace's ui).
  const openTable = (table: string) => openTableTab(schemaName, table);
  // A SECOND data tab for a table that already has one, so it can be viewed
  // under two filters / sorts / pages. ⌘/Ctrl-click and middle-click on a row
  // are the accelerators for the context menu's "Open in new tab".
  const openTableInNewTab = (table: string) =>
    openTableTab(schemaName, table, "data", { newTab: true });
  // "View structure" (M7): open-or-focus the table tab in structure mode
  // (§3.6). On an already-open tab this switches it to structure mode.
  const openStructure = (table: string) => openTableTab(schemaName, table, "structure");
  const openMap = () => openMapTab(schemaName);
  // M37: the free-form board for the thinking before the schema.
  const openBoard = () => openBoardTab(schemaName);

  // M15: open the export progress modal — it owns the whole flow (SQL opens on
  // the scope-choice step, CSV straight to the building bar, then save dialog →
  // write → toast). Reused by the table context menu + the schema-row download.
  const doExport = (kind: ExportKind, table?: string) => setExportJob({ kind, table });

  const onRowKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>, table: string) => {
    // Keydowns on the nested expand chevron bubble up here — they belong to
    // the chevron (its native click), not the row.
    if (event.target !== event.currentTarget) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      openTable(table);
    } else if ((event.shiftKey && event.key === "F10") || event.key === "ContextMenu") {
      // Keyboard path to the context menu, anchored at the row (Rail
      // pattern).
      event.preventDefault();
      const rect = event.currentTarget.getBoundingClientRect();
      openCtxMenu(rect.left + 24, rect.bottom, table, event.currentTarget);
    }
  };

  // Popover table counts: live cache first, else what opening/refreshing
  // the connection reported (null when not cheaply known).
  const schemaTableCount = (schema: SchemaInfo): number | null =>
    tablesMap[tablesKey(handleId, schema.name)]?.tables.length ?? schema.tableCount;

  /** One row of the switcher — same shape for user and system schemas. */
  const renderSchemaItem = (s: SchemaInfo) => {
    const count = schemaTableCount(s);
    return (
      <button
        key={s.name}
        type="button"
        className={
          "schema-pop-item" +
          (s.name === schemaName ? " active" : "") +
          (s.isSystem ? " system" : "")
        }
        role="menuitemradio"
        aria-checked={s.name === schemaName}
        onClick={() => setSchema(s.name)}
      >
        <Icon name={s.isSystem ? "lock" : "schema"} size={14} />
        <span>{s.name}</span>
        <span className="schema-pop-count">{count === null ? "—" : count}</span>
        <ScopeSplitAction
          scope={s.name}
          opened={openedSchemas.includes(s.name)}
          onOpen={(scope) => {
            setSchemaOpen(false);
            onOpenSchemaWorkspace(scope);
          }}
        />
      </button>
    );
  };

  return (
    <aside className="sidebar">
      <div className="sidebar-conn" title={connectionDetail(workspace.saved.params)}>
        <span className="ws-color-bar" style={{ background: workspace.color }} />
        <EngineMark engine={engine} size={26} />
        <div className="sidebar-conn-info">
          <div className="sidebar-conn-name">
            <span className="sidebar-conn-label" title={workspace.name}>
              {workspace.name}
            </span>
          </div>
          {/* Detail line (design refresh): the env as a small uppercase, env-
              colored label + the engine name. The host:port detail moves to the
              header's hover tooltip. Tunnel lock (M12) shows when reached through
              an SSH bastion. */}
          <div className="sidebar-conn-detail">
            {connectionIsTunneled(workspace.saved.params) ? (
              <span className="tunnel-lock" title={tunnelTitle(workspace.saved.params)}>
                <Icon name="vpn_lock" size={11} style={{ color: "var(--text-faint)" }} />
              </span>
            ) : null}
            <span
              className="conn-env"
              style={{ color: ENV_COLOR[normalizeEnv(workspace.saved.env)] }}
            >
              {normalizeEnv(workspace.saved.env)}
            </span>
            <span className="conn-eng">{ENGINE_LABEL[engine] ?? engine}</span>
            {/* Icon-only here: the detail line is tight, and the sidebar is
                where the user starts every destructive action, so the lock
                belongs next to the env. */}
            {workspace.readOnly ? <ReadOnlyTag compact /> : null}
          </div>
        </div>
        <LanguageChip />
        <IconBtn
          icon="power_settings_new"
          title={t("menu.file.closeWorkspace")}
          size={16}
          danger
          onClick={() => guardWorkspaceClose(workspace.id, () => closeWorkspace(workspace.id))}
        />
      </div>

      <div className="schema-row">
        {/* M36: in `icon` mode the trigger opens the schema list as a
            searchable modal instead of a popover. The schema NAME is not in
            the trigger any more — the status bar and this button's tooltip
            carry it. */}
        {scopeSwitcher === "icon" ? (
          // Same `.schema-btn` pill as the dropdown, so the row keeps the
          // app's shape: the label flexes and pushes the action icons back to
          // the right edge. It reads "Switcher" rather than the schema name —
          // naming the control, not its value, which the status bar carries.
          <button
            type="button"
            className="schema-btn"
            style={{ flex: 1, minWidth: 0 }}
            title={t("ws.sb.schemaSwitchIcon", { schema: schemaName })}
            aria-label={t("ws.sb.schemaSwitchIconAria", { schema: schemaName })}
            aria-haspopup="dialog"
            onClick={() => setSchemaModalOpen(true)}
          >
            <Icon name="database" size={15} style={{ color: "var(--accent)" }} />
            <span className="schema-btn-name">{t("ws.sb.switcher")}</span>
          </button>
        ) : (
          <div style={{ position: "relative", flex: 1, minWidth: 0 }}>
            <button
              ref={schemaBtnRef}
              type="button"
              className="schema-btn"
              onClick={() => setSchemaOpen(!schemaOpen)}
              title={t("ws.sb.switchSchema")}
              aria-haspopup="menu"
              aria-expanded={schemaOpen}
            >
              <Icon name="schema" size={15} style={{ color: "var(--accent)" }} />
              <span className="schema-btn-name">{schemaName}</span>
              <Icon name="expand_more" size={15} style={{ color: "var(--text-faint)" }} />
            </button>
            {schemaOpen ? (
              <div
                ref={schemaPopRef}
                className="schema-pop"
                role="menu"
                aria-label={t("ws.sb.switchSchema")}
                onKeyDown={onMenuKeyDown}
              >
                <button
                  type="button"
                  className="schema-pop-create"
                  role="menuitem"
                  onClick={() => {
                    setSchemaOpen(false);
                    setCreateSchemaOpen(true);
                  }}
                >
                  <Icon name="create_new_folder" size={14} />
                  <span>{t("ws.sb.createSchema")}</span>
                </button>
                <div className="schema-pop-sep" />
                {userSchemas.map(renderSchemaItem)}
                {/* The server's own schemas, opt-in: a labelled group after the
                  user ones so the list never opens on `information_schema`
                  where a database used to be. */}
                {canShowSystemSchemas && showSystemSchemas && systemSchemas.length > 0 ? (
                  <>
                    <div className="schema-pop-sep" />
                    <div className="schema-pop-group">{t("ws.scope.system")}</div>
                    {systemSchemas.map(renderSchemaItem)}
                  </>
                ) : null}
                {canShowSystemSchemas ? (
                  <>
                    <div className="schema-pop-sep" />
                    <button
                      type="button"
                      className="schema-pop-sys"
                      role="menuitemcheckbox"
                      aria-checked={showSystemSchemas}
                      title={t("ws.sb.systemHint")}
                      onClick={() => setSetting("showSystemSchemas", !showSystemSchemas)}
                    >
                      <Icon
                        name={showSystemSchemas ? "check_box" : "check_box_outline_blank"}
                        size={14}
                      />
                      <span>{t("ws.sb.showSystem")}</span>
                    </button>
                  </>
                ) : null}
                <ScopeSplitHint />
              </div>
            ) : null}
          </div>
        )}
        <IconBtn icon="schema" title={t("ws.sb.schemaMap")} onClick={openMap} />
        <IconBtn icon="draw" title={t("ws.sb.brainstormBoard")} onClick={openBoard} />
        {/* M28: only the engines with a structural snapshot can be diffed. */}
        {isDiffable(workspace.saved) ? (
          <IconBtn icon="difference" title={t("ws.sb.schemaDiff")} onClick={openDiffTab} />
        ) : null}
        <IconBtn
          icon="download"
          title={t("ws.sb.exportSchema", { schema: schemaName })}
          onClick={() => doExport("schemaSql")}
        />
        <IconBtn
          icon="sync"
          title={t("ws.sb.refresh")}
          onClick={refresh}
          className={refreshing || autoSpinning ? "sidebar-sync-spinning" : undefined}
        />
      </div>

      <div className="sidebar-search">
        <Icon name="search" size={15} style={{ color: "var(--text-faint)" }} />
        <input
          placeholder={t("ws.sb.filterObjects")}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          spellCheck="false"
          aria-label={t("ws.sb.filterObjectsAria")}
        />
        {query ? (
          <IconBtn
            icon="close"
            size={13}
            title={t("ws.scope.clear")}
            onClick={() => setQuery("")}
          />
        ) : null}
      </div>

      <div className="sidebar-section-label">
        <span>{t("ws.sb.tables")}</span>
        <div className="sec-actions" ref={secActionsRef}>
          <span className="sidebar-count">{tables === null ? "" : tables.length}</span>
          <button
            ref={secActionsBtnRef}
            type="button"
            className="sec-actions-btn"
            title={t("ws.sb.schemaActions")}
            aria-haspopup="menu"
            aria-expanded={schemaMenu}
            onClick={() => {
              setSchemaOpen(false);
              setCtxMenu(null);
              setSchemaMenu((o) => !o);
            }}
          >
            <Icon name="more_horiz" size={15} />
          </button>
          {schemaMenu ? (
            <div
              className="ctx-menu sec-actions-menu"
              role="menu"
              aria-label={t("ws.sb.schemaActionsFor", { schema: schemaName })}
              onKeyDown={onMenuKeyDown}
            >
              <div className="ctx-menu-label">{t("ws.sb.schemaLabel", { schema: schemaName })}</div>
              {!noWrites ? (
                <>
                  <button
                    type="button"
                    className="ctx-item ctx-item-accent"
                    role="menuitem"
                    onClick={() => {
                      setSchemaMenu(false);
                      setCreateTableOpen(true);
                    }}
                  >
                    <Icon name="add" size={15} /> {t("ws.sb.createTable")}
                  </button>
                  <button
                    type="button"
                    className="ctx-item"
                    role="menuitem"
                    onClick={() => {
                      setSchemaMenu(false);
                      setSchemaImportOpen(true);
                    }}
                  >
                    <Icon name="upload" size={15} /> {t("ws.sb.importDump")}
                  </button>
                </>
              ) : null}
              <button
                type="button"
                className="ctx-item"
                role="menuitem"
                onClick={() => {
                  setSchemaMenu(false);
                  doExport("schemaSql");
                }}
              >
                <Icon name="download" size={15} /> {t("ws.sb.exportSchemaSql")}
              </button>
              {/* Only reads from here, so a read-only workspace has it too. */}
              <button
                type="button"
                className="ctx-item"
                role="menuitem"
                onClick={() => {
                  setSchemaMenu(false);
                  openSubsetTab(schemaName, { whole: true });
                }}
              >
                <Icon name="move_down" size={15} /> {t("subset.schemaMenu")}
              </button>
              {/* A system schema is read-only from the sidebar: the engines
                  refuse to drop or rewrite their own catalog anyway, so the
                  write actions would only ever produce an error toast. */}
              {!noWrites ? (
                <>
                  <button
                    type="button"
                    className="ctx-item"
                    role="menuitem"
                    onClick={() => {
                      setSchemaMenu(false);
                      openGenerate(handleId, schemaName, workspace.saved.env);
                    }}
                  >
                    <Icon name="auto_awesome" size={15} /> {t("ws.sb.generateData")}
                  </button>
                </>
              ) : null}
              {/* Available on system schemas too: it only reads statistics the
                  sidebar already holds, so there is nothing to refuse. */}
              <button
                type="button"
                className="ctx-item"
                role="menuitem"
                onClick={() => {
                  setSchemaMenu(false);
                  openTableOverview(schemaName);
                }}
              >
                <Icon name="monitoring" size={15} /> {t("ws.sb.tableOverview")}
              </button>
              {/* Reads only, so it is offered on system schemas too — and in a
                  read-only workspace. The modal states the full-scan cost
                  before anything runs. */}
              <button
                type="button"
                className="ctx-item"
                role="menuitem"
                onClick={() => {
                  setSchemaMenu(false);
                  openValueSearch(handleId, schemaName);
                }}
              >
                <Icon name="travel_explore" size={15} /> {t("ws.sb.searchValues")}
              </button>
              {!noWrites ? (
                <>
                  <div className="ctx-sep" />
                  <button
                    type="button"
                    className="ctx-item danger"
                    role="menuitem"
                    onClick={() => {
                      setSchemaMenu(false);
                      setEmptySchemaOpen(true);
                    }}
                  >
                    <Icon name="delete_sweep" size={15} /> {t("ws.sb.emptySchema")}
                  </button>
                  <button
                    type="button"
                    className="ctx-item danger"
                    role="menuitem"
                    onClick={() => {
                      setSchemaMenu(false);
                      setDeleteSchemaOpen(true);
                    }}
                  >
                    <Icon name="delete_forever" size={15} /> {t("ws.sb.deleteSchema")}
                  </button>
                </>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>

      <div className="sidebar-tables">
        {tablesError !== undefined && tables === null ? (
          // §5: a human sentence where the action happened. A stale list
          // (refresh failed) keeps rendering instead; the toast carried it.
          <div className="sidebar-error">{tablesError}</div>
        ) : tables === null ? (
          <div className="sidebar-loading">
            <span className="spinner" /> {t("ws.sb.loadingTables")}
          </div>
        ) : tables.length === 0 ? (
          <div className="sidebar-nomatch">{t("ws.sb.noTables")}</div>
        ) : (
          <>
            {filtered.map((tb) => {
              const isExpanded = expandedTables.includes(tb.name);
              const isActive = tb.name === activeTable;
              const cKey = columnsKey(handleId, schemaName, tb.name);
              const columnsEntry = columnsMap[cKey];
              const columnsError = errorsMap[cKey];
              return (
                <div key={tb.name}>
                  <div
                    className={"table-item" + (isActive ? " active" : "")}
                    role="button"
                    tabIndex={0}
                    aria-current={isActive ? "true" : undefined}
                    // ⌘/Ctrl-click opens a second tab for the table (browser
                    // convention); a plain click focuses the existing one.
                    onClick={(event) =>
                      event.metaKey || event.ctrlKey
                        ? openTableInNewTab(tb.name)
                        : openTable(tb.name)
                    }
                    // Middle-click — the other half of that convention. Nothing
                    // else in the sidebar claims the middle button.
                    onAuxClick={(event) => {
                      if (event.button !== 1) return;
                      event.preventDefault();
                      openTableInNewTab(tb.name);
                    }}
                    onKeyDown={(event) => onRowKeyDown(event, tb.name)}
                    onContextMenu={(event) => {
                      event.preventDefault();
                      dropWordSelection(event.currentTarget);
                      openCtxMenu(event.clientX, event.clientY, tb.name, event.currentTarget);
                    }}
                    title={tb.name}
                  >
                    <button
                      type="button"
                      className={"table-expand" + (isExpanded ? " open" : "")}
                      onClick={(event) => {
                        event.stopPropagation();
                        toggleExpanded(tb.name);
                      }}
                      title={isExpanded ? t("ws.sb.hideCols") : t("ws.sb.showCols")}
                      aria-expanded={isExpanded}
                    >
                      <Icon name="chevron_right" size={14} />
                    </button>
                    <Icon
                      name="table"
                      size={16}
                      style={{ color: isActive ? "var(--accent)" : "var(--text-faint)" }}
                    />
                    <span className="table-item-name">{tb.name}</span>
                  </div>
                  {isExpanded ? (
                    columnsEntry ? (
                      <div className="table-cols">
                        {columnsEntry.columns.map((c) => (
                          <div className="table-col" key={c.name}>
                            <span className="table-col-icon">
                              {c.pk ? (
                                <Icon
                                  name="key"
                                  size={11}
                                  style={{ color: "var(--accent)", transform: "rotate(45deg)" }}
                                />
                              ) : c.fk ? (
                                <Icon
                                  name="link"
                                  size={11}
                                  style={{ color: "var(--text-faint)" }}
                                />
                              ) : null}
                            </span>
                            <span className="table-col-name">{c.name}</span>
                            <span className="table-col-type">{c.dataType.toLowerCase()}</span>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <div className="table-cols">
                        <div className="table-col-note">{columnsError ?? t("ws.sb.loading")}</div>
                      </div>
                    )
                  ) : null}
                </div>
              );
            })}
            {filtered.length === 0 ? (
              <div className="sidebar-nomatch">{t("ws.sb.noMatch", { query })}</div>
            ) : null}
          </>
        )}
      </div>

      {/* Bottom region: views / matviews / routines / triggers as a one-open-at-
          a-time accordion under the Tables list (SQL engines). */}
      <SidebarObjectGroups
        handleId={handleId}
        schema={schemaName}
        engine={engine}
        env={workspace.saved.env}
        envColor={workspace.saved.color ?? ENV_COLOR[workspace.saved.env]}
        filter={trimmed}
      />

      <div className="sidebar-footer">
        <Btn
          icon="terminal"
          variant="tonal"
          onClick={openSqlTab}
          style={{ width: "100%", justifyContent: "center" }}
        >
          {t("ws.palette.newSql")}
        </Btn>
      </div>

      {ctxMenu ? (
        <div
          ref={ctxMenuRef}
          className="ctx-menu"
          style={{ left: ctxMenu.x, top: ctxMenu.y }}
          role="menu"
          aria-label={t("ws.sb.tableAria", { name: ctxMenu.table })}
          onKeyDown={onMenuKeyDown}
        >
          <button
            type="button"
            className="ctx-item"
            role="menuitem"
            onClick={() => {
              openTable(ctxMenu.table);
              closeCtxMenu(true);
            }}
          >
            <Icon name="table" size={15} /> {t("ws.sb.openData")}
          </button>
          <button
            type="button"
            className="ctx-item"
            role="menuitem"
            onClick={() => {
              openTableInNewTab(ctxMenu.table);
              closeCtxMenu(true);
            }}
          >
            <Icon name="open_in_new" size={15} /> {t("ws.sb.openInNewTab")}
          </button>
          <button
            type="button"
            className="ctx-item"
            role="menuitem"
            onClick={() => {
              openStructure(ctxMenu.table);
              closeCtxMenu(true);
            }}
          >
            <Icon name="account_tree" size={15} /> {t("ws.sb.viewStructure")}
          </button>
          <button
            type="button"
            className="ctx-item"
            role="menuitem"
            onClick={() => {
              openSqlTab();
              closeCtxMenu(true);
            }}
          >
            <Icon name="terminal" size={15} /> {t("ws.sb.queryInEditor")}
          </button>
          <button
            type="button"
            className="ctx-item"
            role="menuitem"
            onClick={() => {
              openMap();
              closeCtxMenu(true);
            }}
          >
            <Icon name="schema" size={15} /> {t("ws.sb.showInMap")}
          </button>
          <div className="ctx-sep" />
          <button
            type="button"
            className="ctx-item"
            role="menuitem"
            onClick={() => {
              doExport("tableCsv", ctxMenu.table);
              closeCtxMenu(true);
            }}
          >
            <Icon name="table_view" size={15} /> {t("ws.sb.exportCsv")}
          </button>
          <button
            type="button"
            className="ctx-item"
            role="menuitem"
            onClick={() => {
              doExport("tableSql", ctxMenu.table);
              closeCtxMenu(true);
            }}
          >
            <Icon name="code" size={15} /> {t("ws.sb.exportSql")}
          </button>
          {workspace.kind === "sql" ? (
            <>
              <button
                type="button"
                className="ctx-item"
                role="menuitem"
                onClick={() => {
                  const tb = ctxMenu.table;
                  closeCtxMenu(false);
                  openHistoryTab({ filter: { table: tb }, focus: "latest" });
                }}
              >
                <Icon name="history" size={15} /> {t("history.tableMenu")}
              </button>
              <button
                type="button"
                className="ctx-item"
                role="menuitem"
                onClick={() => {
                  const tb = ctxMenu.table;
                  closeCtxMenu(false);
                  openSubsetTab(schemaName, { table: tb });
                }}
              >
                <Icon name="move_down" size={15} /> {t("subset.tableMenu")}
              </button>
            </>
          ) : null}
          {/* Same read-only rule as the schema menu: a catalog table is
              browsable and exportable, never writable from here. */}
          {!noWrites ? (
            <>
              <button
                type="button"
                className="ctx-item"
                role="menuitem"
                onClick={() => {
                  const t = ctxMenu.table;
                  closeCtxMenu(false);
                  setImportTarget(t);
                }}
              >
                <Icon name="upload" size={15} /> {t("ws.sb.importData")}
              </button>
              <div className="ctx-sep" />
              <button
                type="button"
                className="ctx-item danger"
                role="menuitem"
                onClick={() => {
                  const t = ctxMenu.table;
                  closeCtxMenu(false);
                  setTruncateTarget(t);
                }}
              >
                <Icon name="delete_sweep" size={15} /> {t("ws.sb.truncate")}
              </button>
              <button
                type="button"
                className="ctx-item danger"
                role="menuitem"
                onClick={() => {
                  const t = ctxMenu.table;
                  closeCtxMenu(false);
                  setDropTarget(t);
                }}
              >
                <Icon name="delete_forever" size={15} /> {t("ws.sb.dropTable")}
              </button>
            </>
          ) : null}
        </div>
      ) : null}

      {/* Export progress (M15): SQL opens on the scope-choice step (structure /
          data / both), CSV straight to the bar; both write via the save dialog. */}
      {exportJob ? (
        <ExportProgressModal
          kind={exportJob.kind}
          handleId={handleId}
          schema={schemaName}
          table={exportJob.table}
          env={workspace.saved.env}
          onClose={() => setExportJob(null)}
        />
      ) : null}

      {/* Truncate confirm (M15 Task 2): env-aware. Refreshes sidebar counts
          itself; onDone re-fetches any open data grid for this table. */}
      {truncateTarget ? (
        <TruncateModal
          handleId={handleId}
          schemaName={schemaName}
          table={truncateTarget}
          engine={engine}
          env={workspace.saved.env}
          onClose={() => setTruncateTarget(null)}
          onDone={() => {
            // If a data tab for this schema+table is open, bump its grid.
            const target = truncateTarget;
            for (const t of tabs) {
              if (t.kind === "table" && t.schema === schemaName && t.table === target) {
                useTabMetaStore.getState().requestRefetch(t.id);
              }
            }
          }}
        />
      ) : null}

      {/* Drop table: removes the table itself, not just its rows. On success the
          sidebar row is gone, so any tab still pointing at it is closed. */}
      {dropTarget ? (
        <DropTableModal
          handleId={handleId}
          schemaName={schemaName}
          table={dropTarget}
          engine={engine}
          env={workspace.saved.env}
          rowCount={tables?.find((t) => t.name === dropTarget)?.approxRowCount ?? null}
          onClose={() => setDropTarget(null)}
          onDropped={() => {
            const target = dropTarget;
            for (const t of tabs) {
              if (t.kind === "table" && t.schema === schemaName && t.table === target)
                closeTab(t.id);
            }
          }}
        />
      ) : null}

      {/* Table-level import (M15 SQL enhancements): CSV / SQL-INSERT data into
          one table. Refreshes the sidebar counts + the open grid itself. */}
      {importTarget ? (
        <ImportModal
          handleId={handleId}
          schemaName={schemaName}
          table={importTarget}
          onClose={() => setImportTarget(null)}
        />
      ) : null}

      {/* Schema-level import: a multi-table .sql dump into this schema. */}
      {schemaImportOpen ? (
        <SchemaImportModal
          handleId={handleId}
          schemaName={schemaName}
          onClose={() => setSchemaImportOpen(false)}
        />
      ) : null}

      {/* Empty schema (M15): destructive, env-aware. Drops every table and
          leaves the schema empty. Refreshes the (now-empty) sidebar itself. */}
      {emptySchemaOpen ? (
        <EmptySchemaModal
          handleId={handleId}
          schemaName={schemaName}
          tables={tables ?? []}
          env={workspace.saved.env}
          onClose={() => setEmptySchemaOpen(false)}
        />
      ) : null}

      {/* Delete schema (M34): removes the schema itself, not just its contents.
          On success the switcher has to move off a schema that no longer
          exists, so this one re-introspects and picks a survivor. */}
      {deleteSchemaOpen ? (
        <DeleteSchemaModal
          handleId={handleId}
          schemaName={schemaName}
          tables={tables ?? []}
          env={workspace.saved.env}
          onClose={() => setDeleteSchemaOpen(false)}
          onDeleted={onSchemaDeleted}
        />
      ) : null}

      {/* Generate data (M16): append realistic fake data across the schema.
          The store gates its own visibility (renders only when opened). */}
      <GenerateModal />
      <ValueSearchModal />

      {createSchemaOpen ? (
        <CreateSchemaModal
          handleId={handleId}
          existing={workspace.schemas.map((s) => s.name)}
          onCreated={onSchemaCreated}
          onClose={() => setCreateSchemaOpen(false)}
        />
      ) : null}

      {/* M36 `icon` mode: the same switcher, with room to search. It holds no
          state of its own — every action routes back through the handlers the
          popover uses, so the two presentations cannot drift apart. */}
      {schemaModalOpen ? (
        <ScopeSwitcherModal
          noun="schema"
          icon="database"
          items={workspace.schemas.map((s) => ({
            name: s.name,
            count: schemaTableCount(s),
            system: s.isSystem,
          }))}
          current={schemaName}
          openedScopes={openedSchemas}
          onSelect={setSchema}
          onOpenWorkspace={onOpenSchemaWorkspace}
          onCreate={() => setCreateSchemaOpen(true)}
          system={
            canShowSystemSchemas
              ? {
                  show: showSystemSchemas,
                  onToggle: (next) => setSetting("showSystemSchemas", next),
                  hint: t("ws.sb.systemHint"),
                }
              : undefined
          }
          onClose={() => setSchemaModalOpen(false)}
        />
      ) : null}

      {/* Create table (Prompt 6): runs the previewed CREATE TABLE DDL, then
          re-introspects the schema (so the new empty table appears) and opens
          it automatically. */}
      {createTableOpen ? (
        <CreateTableModal
          handleId={handleId}
          schemaName={schemaName}
          engine={engine}
          existing={(tables ?? []).map((t) => t.name)}
          onCreated={(newName) => {
            void loadTables(handleId, schemaName, { force: true });
            openTable(newName);
          }}
          onClose={() => setCreateTableOpen(false)}
        />
      ) : null}
    </aside>
  );
}
