// Query drawers — the two right-side sliding panels of the SQL surface:
// SAVED QUERIES (global store, browse / search / load / delete) and the
// per-tab QUERY HISTORY. Both were born inside SqlEditorTab; the saved-queries
// drawer moved out when its opener moved to the tab strip (TabBar), so it can
// be opened WITHOUT a query tab — it is hosted by WorkspaceContent, which
// decides where a loaded query lands (the active SQL tab, or a fresh one).
//
// The history drawer stays with the SQL tab (its data is that tab's runs), but
// shares this module because it shares the drawer's markup + styling.
//
// Both panels are absolutely positioned, so the host must be a positioning
// context — see QueryDrawers.css.

import { useEffect, useState } from "react";

import { appErrorMessage } from "../../../shared/api/error";
import { useT } from "../../../shared/i18n/useT";
import { Icon } from "../../../shared/ui/Icon";
import { IconBtn } from "../../../shared/ui/IconBtn";
import { useToast } from "../../../shared/ui/toastContext";
import { type SavedQuery } from "../../saved_queries/api";
import { selectQueriesForConnection, useSavedQueriesStore } from "../../saved_queries/state";
import type { StringKey } from "../../../shared/i18n";
import { sourceOf } from "../history";
import { previewHtml, previewText } from "../sqlPreview";
import type { HistoryEntry, HistorySource } from "../types";
import type { CellLang } from "../../notebooks/format";
import "./QueryDrawers.css";

/**
 * Esc closes an open drawer (matches the popovers these replaced). The key is
 * consumed (`preventDefault`): one travelling on to the window is macOS's
 * "leave full screen", so a single press would close the drawer AND drop the
 * app out of full screen. Same as the row inspector and the shared `Modal`.
 */
function useEscClose(open: boolean, onClose: () => void) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);
}

// ---- saved-queries side drawer (browse / search / load / delete) ----------
// Searches saved queries by name OR SQL content, shows each with a full,
// multi-line, syntax-highlighted SQL preview, loads on click, and deletes via a
// hover trash icon. The per-row scope chip (global / this-workspace) preserves
// this app's workspace-attachment feature.
//
// Connected to the global saved-query store itself (rather than taking a list):
// its openers are spread across the tab strip and the query tab, and none of
// them should have to own the store wiring. The caller only says where a loaded
// query goes.
export function SavedQueriesDrawer({
  open,
  connectionId,
  lang = "sql",
  onClose,
  onLoad,
  onSchedule,
  onNew,
}: {
  open: boolean;
  /** Saved connection of the host workspace — picks up its attached queries on
   *  top of the global ones. */
  connectionId: string;
  /** The host workspace's language: only queries written in it are listed.
   *  Default SQL. */
  lang?: CellLang;
  onClose: () => void;
  onLoad: (q: SavedQuery) => void;
  /** Write a new query from scratch (NoSQL workspaces, which have no editor
   *  tab to save from). Shows a "New" button in the header when given. */
  onNew?: () => void;
  /**
   * Open the M41 schedules manager with a new schedule prefilled from this
   * query. The host resolves the query's parameters before handing the SQL
   * over — a schedule stores a resolved snapshot, and the drawer does not know
   * the workspace's engine, which parameter rendering depends on. Absent where
   * schedules cannot run the query (they run SQL), which hides the button.
   */
  onSchedule?: (q: SavedQuery) => void;
}) {
  const toast = useToast();
  const t = useT();
  const savedQueries = useSavedQueriesStore((s) => s.savedQueries);
  const loadSaved = useSavedQueriesStore((s) => s.load);
  const removeQuery = useSavedQueriesStore((s) => s.remove);
  const [q, setQ] = useState("");
  useEscClose(open, onClose);

  // Load the global saved-query store once on first mount (guarded inside the
  // store: a settled load short-circuits, and re-calling is cheap).
  useEffect(() => {
    void loadSaved();
  }, [loadSaved]);

  const queries = selectQueriesForConnection(savedQueries, connectionId, lang);
  const ql = q.trim().toLowerCase();
  const list = ql
    ? queries.filter((x) => x.name.toLowerCase().includes(ql) || x.sql.toLowerCase().includes(ql))
    : queries;

  return (
    <>
      <div className={"drawer-scrim" + (open ? " show" : "")} onClick={onClose} />
      <aside className={"sq-drawer" + (open ? " open" : "")} aria-hidden={!open}>
        <div className="sq-drawer-head">
          <span className="sq-drawer-title">
            <Icon name="bookmarks" size={16} style={{ color: "var(--accent)" }} />{" "}
            {t("ws.sql.savedQueries")}
          </span>
          {onNew ? (
            <IconBtn
              icon="add"
              onClick={onNew}
              title={t("savedq.new")}
              aria-label={t("savedq.new")}
            />
          ) : null}
          <IconBtn icon="close" onClick={onClose} title={t("common.close")} />
        </div>
        <div className="sq-drawer-sub">{t("ws.sql.noteGlobal")}</div>
        <div className="sq-search">
          <Icon name="search" size={15} style={{ color: "var(--text-faint)" }} />
          <input
            placeholder={t("ws.sql.searchSaved")}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            spellCheck={false}
          />
          {q ? (
            <IconBtn icon="close" size={13} title={t("ws.sql.clear")} onClick={() => setQ("")} />
          ) : null}
        </div>
        <div className="sq-list">
          {list.length === 0 ? (
            <div className="sq-empty">
              {queries.length === 0
                ? t("ws.sql.emptySaved")
                : t("ws.sql.noSavedMatch", { query: q })}
            </div>
          ) : (
            list.map((item) => {
              const scoped = item.connectionId != null;
              return (
                <div key={item.id} className="sq-item" onClick={() => onLoad(item)}>
                  <div className="sq-item-head">
                    <Icon name="bookmark" size={14} style={{ color: "var(--accent)" }} />
                    <span className="sq-item-name">{item.name}</span>
                    <span
                      className="saved-scope"
                      title={scoped ? t("ws.sql.scopeThis") : t("ws.sql.scopeGlobal")}
                    >
                      {scoped ? t("ws.sql.chipThis") : t("ws.sql.chipGlobal")}
                    </span>
                    {onSchedule ? (
                      <button
                        type="button"
                        className="sq-item-del"
                        title={t("sched.scheduleThis")}
                        aria-label={t("sched.scheduleThisAria", { name: item.name })}
                        onClick={(e) => {
                          e.stopPropagation();
                          onSchedule(item);
                        }}
                      >
                        <Icon name="schedule" size={14} />
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="sq-item-del"
                      title={t("common.delete")}
                      aria-label={t("ws.sql.deleteAria", { name: item.name })}
                      onClick={(e) => {
                        e.stopPropagation();
                        void removeQuery(item.id).catch((err: unknown) =>
                          toast(appErrorMessage(err, t("ws.sql.deleteFail")), "err"),
                        );
                      }}
                    >
                      <Icon name="delete" size={14} />
                    </button>
                  </div>
                  {lang === "sql" ? (
                    <pre
                      className="sq-item-sql"
                      dangerouslySetInnerHTML={{ __html: previewHtml(item.sql) }}
                    />
                  ) : (
                    <pre className="sq-item-sql">{previewText(item.sql)}</pre>
                  )}
                </div>
              );
            })
          )}
        </div>
      </aside>
    </>
  );
}

// ---- query-history side drawer (this tab) ---------------------------------
// Shows the recent runs for one SQL tab with a status indicator (accent check /
// red error), a result badge (row count or "failed"), and a full highlighted
// SQL preview. `onOpenSaved` adds a saved-queries opener above the list, so the
// query tab still reaches that drawer now the toolbar icon lives on the tab
// strip.
/** The chip an entry's source shows in the drawer; SQL entries show none, so
 *  the SQL workspace's drawer reads exactly as it did before NoSQL history. */
const SOURCE_CHIP: Record<Exclude<HistorySource, "sql">, StringKey> = {
  shell: "qhist.src.shell",
  "mongo-pipeline": "qhist.src.pipeline",
  "dynamo-query": "qhist.src.query",
  "cql-tab": "qhist.src.cql",
  "ts-search": "qhist.src.search",
};

export function HistoryDrawer({
  open,
  history,
  onClose,
  onLoad,
  onOpenSaved,
  subtitle,
  onSave,
}: {
  open: boolean;
  history: HistoryEntry[];
  onClose: () => void;
  onLoad: (h: HistoryEntry) => void;
  onOpenSaved?: () => void;
  /** Overrides the SQL subtitle (the NoSQL workspaces say what they record). */
  subtitle?: string;
  /** Keep an entry as a saved query (NoSQL). Shows a save button on each row. */
  onSave?: (h: HistoryEntry) => void;
}) {
  const t = useT();
  useEscClose(open, onClose);

  return (
    <>
      <div className={"drawer-scrim" + (open ? " show" : "")} onClick={onClose} />
      <aside className={"sq-drawer" + (open ? " open" : "")} aria-hidden={!open}>
        <div className="sq-drawer-head">
          <span className="sq-drawer-title">
            <Icon name="history" size={16} style={{ color: "var(--accent)" }} />{" "}
            {t("ws.sql.historyTitle")}
          </span>
          <IconBtn icon="close" onClick={onClose} title={t("common.close")} />
        </div>
        <div className="sq-drawer-sub">{subtitle ?? t("ws.sql.historySub")}</div>
        {onOpenSaved ? (
          <button type="button" className="sq-drawer-link" onClick={onOpenSaved}>
            <Icon name="bookmarks" size={15} style={{ color: "var(--accent)" }} />
            <span>{t("ws.sql.savedQueries")}</span>
            <Icon name="chevron_right" size={15} style={{ color: "var(--text-faint)" }} />
          </button>
        ) : null}
        <div className="sq-list">
          {history.length === 0 ? (
            <div className="sq-empty">{t("ws.sql.emptyHistory")}</div>
          ) : (
            history.map((h, i) => {
              const source = sourceOf(h);
              return (
                <div
                  key={i}
                  className="sq-item"
                  onClick={() => onLoad(h)}
                  title={h.error ?? undefined}
                >
                  <div className="sq-item-head">
                    <Icon
                      name={h.ok ? "check_circle" : "error"}
                      size={14}
                      style={{ color: h.ok ? "var(--accent)" : "#e06c75" }}
                    />
                    <span className="sq-item-name">
                      {h.ok
                        ? h.rowCount !== undefined
                          ? t("ws.rows.count", { count: h.rowCount })
                          : t("ws.sql.queryOk")
                        : t("ws.sql.failed")}
                    </span>
                    {h.target ? <span className="sq-item-target">{h.target}</span> : null}
                    {source !== "sql" ? (
                      <span className="sq-item-src">{t(SOURCE_CHIP[source])}</span>
                    ) : null}
                    {onSave ? (
                      <button
                        type="button"
                        className="sq-item-del"
                        title={t("savedq.saveEntry")}
                        aria-label={t("savedq.saveEntry")}
                        onClick={(e) => {
                          e.stopPropagation();
                          onSave(h);
                        }}
                      >
                        <Icon name="bookmark_add" size={14} />
                      </button>
                    ) : null}
                  </div>
                  {source === "sql" ? (
                    <pre
                      className="sq-item-sql"
                      dangerouslySetInnerHTML={{ __html: previewHtml(h.text) }}
                    />
                  ) : (
                    <pre className="sq-item-sql">{previewText(h.text)}</pre>
                  )}
                </div>
              );
            })
          )}
        </div>
      </aside>
    </>
  );
}
