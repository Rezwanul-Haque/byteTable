// MongoDB sidebar (M18 §18.1): database selector, collection list with index
// sub-rows + search, header icons (schema map hub / refresh / dashboard
// monitoring), the "Collections N ⋯" section label with database-actions menu,
// and the new-aggregation footer button. Ported from the prototype's MongoSidebar;
// reads real CollectionDescriptor[] instead of the mock window.BT_MONGO.

import { useEffect, useState } from "react";

import { EngineMark } from "../../../../shared/ui/EngineMark";
import { dropWordSelection } from "../../../../shared/ui/dropWordSelection";
import { Icon } from "../../../../shared/ui/Icon";
import { useReadOnly } from "../../../../shared/ui/readOnlyContext";
import { IconBtn } from "../../../../shared/ui/IconBtn";
import { SyncBtn } from "../../../../shared/ui/SyncBtn";
import { Btn } from "../../../../shared/ui/Btn";
import { useT } from "../../../../shared/i18n/useT";
import type { Env } from "../../../../shared/types";
import { ENV_COLOR } from "../../../../shared/ui/envColors";
import { LanguageChip } from "../../../../shared/ui/LanguageChip";
import { ScopeSplitAction, ScopeSplitHint } from "../../../workspaces/components/ScopeSplitAction";
import { ScopeSwitcherModal } from "../../../workspaces/components/ScopeSwitcherModal";
import { useSettingsStore } from "../../../settings/state";
import type { CollectionDescriptor } from "../api";

interface CtxMenu {
  x: number;
  y: number;
  db?: boolean;
  coll?: string;
}

export function MongoSidebar({
  workspaceName,
  workspaceColor,
  env,
  detail,
  db,
  dbNames,
  collections,
  loading,
  activeColl,
  onDbChange,
  openedScopes,
  onOpenScopeWorkspace,
  onOpenColl,
  onOpenDashboard,
  onOpenMap,
  onOpenBoard,
  onNewPipeline,
  onExportColl,
  onImportColl,
  onExportAll,
  onCreateDb,
  onCreateColl,
  onEmptyDb,
  onDropDb,
  onTruncateColl,
  onDropColl,
  onRefresh,
  refreshing,
  onCloseWorkspace,
}: {
  workspaceName: string;
  workspaceColor: string;
  env: Env;
  detail: string;
  db: string;
  dbNames: string[];
  collections: CollectionDescriptor[];
  loading: boolean;
  activeColl: string | null;
  onDbChange: (db: string) => void;
  /** Databases that already have their own workspace (M33 sub-workspaces). */
  openedScopes: string[];
  /** Open (or focus) a database as its own workspace, nested in the rail. */
  onOpenScopeWorkspace: (db: string) => void;
  onOpenColl: (coll: string) => void;
  onOpenDashboard: () => void;
  onOpenMap: () => void;
  /** The sketch-only brainstorm board for this database. */
  onOpenBoard: () => void;
  onNewPipeline: () => void;
  onExportColl: (coll: string) => void;
  onImportColl: (coll: string | null) => void;
  onExportAll: () => void;
  /** Create a database (with its first collection — MongoDB needs one). */
  onCreateDb: () => void;
  /** Create a new, empty collection in the current database. */
  onCreateColl: () => void;
  /** Drop every collection in the current database (keeps the database). */
  onEmptyDb: () => void;
  /** Drop the database itself, contents and all. */
  onDropDb: () => void;
  /** Remove every document from one collection, keeping it. */
  onTruncateColl: (coll: string) => void;
  /** Drop one collection outright. */
  onDropColl: (coll: string) => void;
  /** May return the reload's promise: the sync icon turns until it settles. */
  onRefresh: () => unknown;
  /** Spin the refresh icon while an auto-refresh tick is in flight. */
  refreshing?: boolean;
  onCloseWorkspace: () => void;
}) {
  const t = useT();
  const readOnly = useReadOnly();
  const [q, setQ] = useState("");
  const [dbOpen, setDbOpen] = useState(false);
  // M36: dropdown (default) or an icon that opens the database list as a
  // modal. One setting across the SQL, Cassandra and Mongo switchers.
  const scopeSwitcher = useSettingsStore((st) => st.settings.scopeSwitcher);
  const [dbModalOpen, setDbModalOpen] = useState(false);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [ctxMenu, setCtxMenu] = useState<CtxMenu | null>(null);
  const envColor = ENV_COLOR[env];

  const filtered = collections.filter((c) => !q || c.name.toLowerCase().includes(q.toLowerCase()));

  useEffect(() => {
    if (!ctxMenu && !dbOpen) return;
    const close = () => {
      setCtxMenu(null);
      setDbOpen(false);
    };
    window.addEventListener("click", close);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("blur", close);
    };
  }, [ctxMenu, dbOpen]);

  return (
    <aside className="sidebar">
      <div className="sidebar-conn" title={detail}>
        <span className="ws-color-bar" style={{ background: workspaceColor }} />
        <EngineMark engine="mongodb" size={26} />
        <div className="sidebar-conn-info">
          <div className="sidebar-conn-name">
            <span className="sidebar-conn-label" title={workspaceName}>
              {workspaceName}
            </span>
          </div>
          <div className="sidebar-conn-detail">
            <span className="conn-env" style={{ color: envColor }}>
              {env}
            </span>
            <span className="conn-eng">MongoDB</span>
          </div>
        </div>
        <LanguageChip />
        <IconBtn
          icon="power_settings_new"
          title={t("dfile.closeWorkspace")}
          onClick={onCloseWorkspace}
          size={16}
          danger
        />
      </div>

      <div className="schema-row">
        {/* M36 `icon` mode: the list opens as a searchable modal instead of
            a popover. The active database stays named in the status bar and on
            this button's tooltip. */}
        {scopeSwitcher === "icon" ? (
          // Same `.schema-btn` pill as the dropdown, so the row keeps the app's
          // shape and the label flexes the action icons back to the right edge.
          <button
            type="button"
            className="schema-btn"
            style={{ flex: 1, minWidth: 0 }}
            title={t("mongo.switcherTitle", { db })}
            aria-label={t("mongo.switcherAria", { db })}
            aria-haspopup="dialog"
            onClick={() => setDbModalOpen(true)}
          >
            <Icon name="database" size={15} style={{ color: "var(--accent)" }} />
            <span className="schema-btn-name">{t("mongo.switcher")}</span>
          </button>
        ) : (
          <div style={{ position: "relative", flex: 1 }}>
            <button
              className="schema-btn"
              style={{ width: "100%" }}
              title={t("mongo.switchDb")}
              onClick={(e) => {
                e.stopPropagation();
                setDbOpen((o) => !o);
              }}
            >
              <Icon name="database" size={15} style={{ color: "var(--accent)" }} />
              <span className="schema-btn-name">{db}</span>
              <Icon
                name="expand_more"
                size={15}
                style={{ marginLeft: "auto", color: "var(--text-faint)" }}
              />
            </button>
            {dbOpen ? (
              <div className="schema-pop" onClick={(e) => e.stopPropagation()}>
                {/* Create sits at the TOP, like the SQL and Cassandra switchers
                    — the database list grows and the action should not drift
                    down with it. */}
                <div
                  className="schema-pop-create"
                  onClick={() => {
                    setDbOpen(false);
                    onCreateDb();
                  }}
                >
                  <Icon name="add" size={14} />
                  <span>{t("mongo.createDb")}</span>
                </div>
                <div className="schema-pop-sep" />
                {dbNames.map((d) => (
                  <div
                    key={d}
                    className={"schema-pop-item" + (d === db ? " active" : "")}
                    onClick={() => {
                      onDbChange(d);
                      setDbOpen(false);
                    }}
                  >
                    <Icon name="database" size={14} />
                    <span>{d}</span>
                    <ScopeSplitAction
                      scope={d}
                      opened={openedScopes.includes(d)}
                      onOpen={(scope) => {
                        setDbOpen(false);
                        onOpenScopeWorkspace(scope);
                      }}
                    />
                  </div>
                ))}
                <ScopeSplitHint />
              </div>
            ) : null}
          </div>
        )}
        <IconBtn icon="schema" title={t("mongo.tab.map")} onClick={onOpenMap} />
        <IconBtn icon="draw" title={t("ws.sb.brainstormBoard")} onClick={onOpenBoard} />
        <IconBtn icon="monitoring" title={t("mongo.dbDashboard")} onClick={onOpenDashboard} />
        <SyncBtn title={t("mongo.refreshColls")} onSync={onRefresh} busy={refreshing} />
      </div>

      <div className="sidebar-search">
        <Icon name="search" size={15} style={{ color: "var(--text-faint)" }} />
        <input
          placeholder={t("mongo.filterColls")}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          spellCheck={false}
        />
      </div>

      <div className="sidebar-section-label">
        <span>{t("mongo.collections")}</span>
        <div
          className="sec-actions"
          style={{ display: "flex", alignItems: "center", gap: 6, position: "relative" }}
        >
          <span className="sidebar-count">{collections.length}</span>
          <button
            className="sec-actions-btn"
            title={t("mongo.dbActions")}
            onClick={(e) => {
              e.stopPropagation();
              // Toggle: a second press on the open db-actions menu closes it.
              if (ctxMenu?.db) {
                setCtxMenu(null);
                return;
              }
              const r = e.currentTarget.getBoundingClientRect();
              setCtxMenu({ x: r.right - 196, y: r.bottom + 4, db: true });
            }}
          >
            <Icon name="more_horiz" size={15} />
          </button>
        </div>
      </div>

      <div className="sidebar-tables">
        {loading ? <div className="sidebar-empty">{t("ws.sb.loading")}</div> : null}
        {filtered.map((c) => {
          const open = expanded[c.name];
          return (
            <div key={c.name}>
              <div
                className={"table-item" + (c.name === activeColl ? " active" : "")}
                onClick={() => onOpenColl(c.name)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  dropWordSelection(e.currentTarget);
                  setCtxMenu({ x: e.clientX, y: e.clientY, coll: c.name });
                }}
                title={c.name}
              >
                <button
                  className={"table-expand" + (open ? " open" : "")}
                  onClick={(e) => {
                    e.stopPropagation();
                    setExpanded({ ...expanded, [c.name]: !open });
                  }}
                >
                  <Icon name="chevron_right" size={14} />
                </button>
                <Icon
                  name="folder_special"
                  size={15}
                  style={{ color: c.name === activeColl ? "var(--accent)" : "var(--text-faint)" }}
                />
                <span className="table-item-name">{c.name}</span>
                {c.validator ? (
                  <Icon name="verified" size={12} style={{ color: "var(--text-faint)" }} />
                ) : null}
              </div>
              {open ? (
                <div className="table-cols">
                  {c.indexes.map((idx) => (
                    <div key={idx.name} className="mg-idx-line">
                      <Icon
                        name={idx.name === "_id_" ? "key" : "bolt"}
                        size={11}
                        style={{ color: idx.name === "_id_" ? "var(--accent)" : "#e2b340" }}
                      />
                      <span className="mg-idx-name">{idx.name}</span>
                      {idx.unique ? (
                        <span className="mg-idx-flag">{t("mongo.flagUnique")}</span>
                      ) : null}
                      {idx.sparse ? (
                        <span className="mg-idx-flag">{t("mongo.flagSparse")}</span>
                      ) : null}
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>

      <div className="sidebar-footer">
        {/* The footer opens the engine's query surface, like the SQL sidebar's
            "New SQL query" — for Mongo that is an aggregation pipeline tab.
            mongosh stays on the tab bar's terminal tool + ⌘` / Ctrl+`. */}
        <Btn
          icon="account_tree"
          variant="tonal"
          onClick={onNewPipeline}
          style={{ width: "100%", justifyContent: "center" }}
        >
          {t("mongo.newAggregation")}
        </Btn>
      </div>

      {ctxMenu ? (
        <div
          className="ctx-menu"
          style={{ left: ctxMenu.x, top: ctxMenu.y }}
          onClick={(e) => e.stopPropagation()}
        >
          {ctxMenu.db ? (
            <>
              {/* Create sits at the TOP, accent-tinted and with no separator
                  under it — the same treatment the SQL and Cassandra sidebars
                  give their own create action. */}
              {readOnly ? null : (
                <>
                  <div
                    className="ctx-item ctx-item-accent"
                    onClick={() => {
                      setCtxMenu(null);
                      onCreateColl();
                    }}
                  >
                    <Icon name="create_new_folder" size={15} /> {t("mongo.menu.createColl")}
                  </div>
                  <div
                    className="ctx-item"
                    onClick={() => {
                      setCtxMenu(null);
                      onImportColl(null);
                    }}
                  >
                    <Icon name="upload" size={15} /> {t("mongo.menu.importInto")}
                  </div>
                </>
              )}
              <div
                className="ctx-item"
                onClick={() => {
                  setCtxMenu(null);
                  onExportAll();
                }}
              >
                <Icon name="download" size={15} /> {t("mongo.menu.exportDb")}
              </div>
              <div className="ctx-sep" />
              <div
                className="ctx-item"
                onClick={() => {
                  setCtxMenu(null);
                  onNewPipeline();
                }}
              >
                <Icon name="account_tree" size={15} /> {t("mongo.menu.newPipeline")}
              </div>
              {/* No Refresh item: the row's own sync icon already does it, and
                  no other engine's scope menu carries one. */}
              {/* Destructive last, behind a separator — the same placement the
                  SQL and Cassandra sidebars use. */}
              {readOnly ? null : (
                <>
                  <div className="ctx-sep" />
                  <div
                    className="ctx-item danger"
                    onClick={() => {
                      setCtxMenu(null);
                      onEmptyDb();
                    }}
                  >
                    <Icon name="delete_sweep" size={15} /> {t("mongo.menu.dropAllColls")}
                  </div>
                  <div
                    className="ctx-item danger"
                    onClick={() => {
                      setCtxMenu(null);
                      onDropDb();
                    }}
                  >
                    <Icon name="delete_forever" size={15} /> {t("mongo.menu.dropDb")}
                  </div>
                </>
              )}
            </>
          ) : (
            <>
              <div
                className="ctx-item"
                onClick={() => {
                  if (ctxMenu.coll) onOpenColl(ctxMenu.coll);
                  setCtxMenu(null);
                }}
              >
                <Icon name="folder_special" size={15} /> {t("mongo.menu.openColl")}
              </div>
              <div
                className="ctx-item"
                onClick={() => {
                  onOpenMap();
                  setCtxMenu(null);
                }}
              >
                <Icon name="schema" size={15} /> {t("mongo.menu.showInMap")}
              </div>
              <div className="ctx-sep" />
              <div
                className="ctx-item"
                onClick={() => {
                  const c = ctxMenu.coll;
                  setCtxMenu(null);
                  if (c) onExportColl(c);
                }}
              >
                <Icon name="download" size={15} /> {t("mongo.menu.exportColl")}
              </div>
              {readOnly ? null : (
                <>
                  <div
                    className="ctx-item"
                    onClick={() => {
                      const c = ctxMenu.coll;
                      setCtxMenu(null);
                      if (c) onImportColl(c);
                    }}
                  >
                    <Icon name="upload" size={15} /> {t("mongo.menu.importDocs")}
                  </div>
                  <div className="ctx-sep" />
                  <div
                    className="ctx-item danger"
                    onClick={() => {
                      const c = ctxMenu.coll;
                      setCtxMenu(null);
                      if (c) onTruncateColl(c);
                    }}
                  >
                    <Icon name="delete_sweep" size={15} /> {t("mongo.menu.emptyColl")}
                  </div>
                  <div
                    className="ctx-item danger"
                    onClick={() => {
                      const c = ctxMenu.coll;
                      setCtxMenu(null);
                      if (c) onDropColl(c);
                    }}
                  >
                    <Icon name="delete_forever" size={15} /> {t("mongo.menu.dropColl")}
                  </div>
                </>
              )}
            </>
          )}
        </div>
      ) : null}

      {/* M36 `icon` mode. Mongo's switcher has no create action and no system
          group, so neither is passed and the modal omits both. */}
      {dbModalOpen ? (
        <ScopeSwitcherModal
          noun="database"
          icon="database"
          items={dbNames.map((name) => ({ name }))}
          current={db}
          openedScopes={openedScopes}
          onSelect={onDbChange}
          onOpenWorkspace={onOpenScopeWorkspace}
          onCreate={onCreateDb}
          onClose={() => setDbModalOpen(false)}
        />
      ) : null}
    </aside>
  );
}
