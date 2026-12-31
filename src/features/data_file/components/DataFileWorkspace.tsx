// Data-file workspace (M35) — the CSV/TSV viewer and editor, a sibling of
// WorkspaceShell / RedisWorkspace / … that the App routes to when a workspace
// carries a `file`. Same frame as every other engine (sidebar | tab bar +
// content | status bar), so it inherits the app's chrome, rail tile and colour.
//
// The single `doc` memo is the whole contract: parse → profile → issues →
// ad-hoc schema, computed once per file and read by all four tabs.
//
// The file is EDITABLE, and edits are staged: typing in a cell changes nothing
// on disk. The batch lives in this slice's store until Save writes it, exactly
// like the engines' staged grid edits — and the write is a splice that leaves
// every untouched byte alone (see `csvWrite.ts`). The SQLite database behind
// the SQL tab remains a private scratch copy that dies with the workspace; it
// is rebuilt after a save so queries never answer from pre-edit rows.

import { useMemo, useState } from "react";

import { Btn } from "../../../shared/ui/Btn";
import { BuiltByCredit } from "../../../shared/ui/BuiltByCredit";
import { Modal, ModalActions, ModalTitle } from "../../../shared/ui/Modal";
import { Icon } from "../../../shared/ui/Icon";
import { SidebarResizer } from "../../../shared/ui/SidebarResizer";
import { useTabMenu } from "../../../shared/hooks/useTabMenu";
import { useToast } from "../../../shared/ui/toastContext";
import { useT } from "../../../shared/i18n/useT";
import type { StringKey } from "../../../shared/i18n";
import { ResourceMeter } from "../../app_metrics/components/ResourceMeter";
import { useWorkspacesStore } from "../../workspaces/state";
import { useHostedTabs } from "../../workspaces/hooks/useHostedTabs";
import { durableId, type DataFileRef, type Workspace } from "../../workspaces/types";
import { AiAskTool } from "../../assistant/components/AiAskTool";
import { AiStatusChip } from "../../assistant/components/AiStatusChip";
import { useAssistantStore } from "../../assistant/state";
import { SketchBoardTab } from "../../brainstorm_board/components/SketchBoardTab";
import { guardWorkspaceClose } from "../../notebooks/state";
import { fileBoard } from "../board";
import { delimLabel, fmtBytes } from "../core";
import { isEmptyBatch } from "../csvWrite";
import { useDataFileDoc } from "../doc";
import { BOARD_SCOPE } from "../identity";
import { pickCopyPath } from "../save";
import { sampleQueries } from "../sqlSession";
import { useReplaceDataFile, useSaveDataFile, type SaveTarget } from "../open";
import { DATA_FILE_TABS, initialViewState, useDataFileStore, type DataFileTabKind } from "../state";
import { DataFileAiHost } from "./DataFileAiHost";
import { DataFileDataTab } from "./DataFileDataTab";
import { DataFileIssuesTab } from "./DataFileIssuesTab";
import { DataFileProfileTab } from "./DataFileProfileTab";
import { DataFileSidebar } from "./DataFileSidebar";
import { DataFileSqlTab } from "./DataFileSqlTab";
import { OpenDataFileSheet } from "./OpenDataFileSheet";
// Shared chrome this slice REUSES (importing the owning components' CSS keeps
// the workspace self-contained in `vite dev` and prod alike).
import "../../../features/workspaces/components/WorkspaceContent.css";
import "../../../features/workspaces/components/Sidebar.css";
import "../../../features/workspaces/components/TabBar.css";
import "../../../features/workspaces/components/StatusBar.css";
import "../../../features/workspaces/components/TableTab.css"; // .table-footer / .pager / .filter-toggle
import "../../../features/workspaces/components/SqlEditorTab.css"; // .sql-error
import "../../browse/sql/components/FilterPanel.css";
import "../../browse/shared/styles/DataGrid.css"; // .save-bar / .cell-edited / .row-staged
// Reuse the app's destructive-button styling (.btn-danger) for the discard confirm.
import "../../export/components/TruncateModal.css";
import "./DataFileWorkspace.css";

export function DataFileWorkspace({
  workspace,
  file,
}: {
  workspace: Workspace;
  /** `workspace.file`, already narrowed by the App's routing predicate. */
  file: DataFileRef;
}) {
  const closeWorkspace = useWorkspacesStore((state) => state.closeWorkspace);
  const replaceFile = useReplaceDataFile();
  const saveFile = useSaveDataFile();
  const toast = useToast();
  const t = useT();

  const view = useDataFileStore((s) => s.byWorkspace[workspace.id]);
  const activeId = useDataFileStore((s) => s.byWorkspace[workspace.id]?.activeId ?? "data");
  const patch = useDataFileStore((s) => s.patch);
  const openTab = useDataFileStore((s) => s.openTab);
  const closeTabAction = useDataFileStore((s) => s.closeTab);
  const toggleColumn = useDataFileStore((s) => s.toggleColumn);
  const focusColumnAction = useDataFileStore((s) => s.focusColumn);
  const showRowsAction = useDataFileStore((s) => s.showRows);
  const editCell = useDataFileStore((s) => s.editCell);
  const addRow = useDataFileStore((s) => s.addRow);
  const toggleDeleted = useDataFileStore((s) => s.toggleDeleted);
  const discardEdits = useDataFileStore((s) => s.discardEdits);
  const openSqlWith = useDataFileStore((s) => s.openSqlWith);
  const consumeSeedSql = useDataFileStore((s) => s.consumeSeedSql);

  const {
    tabs,
    mode,
    focusCol,
    rowFilter,
    filter,
    filterOpen,
    filterError,
    sort,
    pendingSort,
    seedSql,
    sqlText,
    edits,
  } = view ?? initialViewState();
  const hidden = useDataFileStore((s) => s.byWorkspace[workspace.id]?.hidden);
  const hiddenSet = useMemo(() => new Set(hidden ?? []), [hidden]);

  const [sheetOpen, setSheetOpen] = useState(false);
  const doc = useDataFileDoc(file);

  const closeTab = (kind: string) => closeTabAction(workspace.id, kind as DataFileTabKind);
  // Notebooks, hosted in the workspace's `ui.tabs` and shown after the views.
  const hosted = useHostedTabs({
    workspace,
    schema: "main",
    activeId,
    setActiveId: (id) => patch(workspace.id, { activeId: id }),
    onClosed: () => {
      const own = useDataFileStore.getState().byWorkspace[workspace.id]?.tabs ?? [];
      patch(workspace.id, { activeId: own[own.length - 1]?.id ?? "data" });
    },
  });
  const isView = (id: string) => tabs.some((tb) => tb.id === id);
  const tabMenu = useTabMenu({
    ids: [...tabs.map((tb) => tb.id), ...hosted.tabs.map((tb) => tb.id)],
    close: (ids) => {
      ids.filter(isView).forEach(closeTab);
      const notebooks = ids.filter((id) => !isView(id));
      if (notebooks.length) hosted.close(notebooks);
    },
    // The Data tab is the workspace; the views can never be emptied to nothing.
    canClose: (id) => !isView(id) || tabs.length > 1,
  });

  const reopen = (next: DataFileRef) => {
    setSheetOpen(false);
    void replaceFile(workspace.id, workspace.handleId, next).then((name) => {
      if (!name) return;
      // Another file: the assistant must not carry on about the last one.
      useAssistantStore.getState().newSession(workspace.id);
      toast(t("ws.sql.opened", { name }), "ok");
    });
  };

  // --- saving staged edits ------------------------------------------------
  const [saving, setSaving] = useState(false);
  const runSave = (target: SaveTarget, noteKey: StringKey) => {
    setSaving(true);
    void saveFile(workspace.id, workspace.handleId, file, edits, target)
      .then((name) => {
        if (name) toast(t(noteKey, { name }), "ok");
      })
      .finally(() => setSaving(false));
  };
  // Overwriting is only possible for a file that came from disk; a generated
  // sample has nowhere to go, so it offers Save a copy alone.
  const saveInPlace = file.path
    ? () => runSave({ path: file.path!, backup: true, name: file.name }, "dfile.saved")
    : null;
  const saveCopy = () => {
    void pickCopyPath(file.name)
      .then((path) => {
        if (!path) return;
        // The copy becomes the file this workspace is editing — otherwise the
        // staged edits would vanish while the file still open on disk lacks
        // them, which is a trap.
        const name = path.split(/[\\/]/).pop() ?? file.name;
        runSave({ path, backup: false, name }, "dfile.savedCopy");
      })
      .catch(() => toast(t("dfile.saveCopyNeedsApp"), "info"));
  };

  const dirty = !isEmptyBatch(edits);
  // Anything that would throw the staged batch away asks first — closing the
  // workspace, or re-opening it on another file. The engines warn the same way
  // before discarding staged grid edits; unsaved work must not vanish silently.
  const [confirm, setConfirm] = useState<null | { verb: StringKey; run: () => void }>(null);
  const guard = (verb: StringKey, run: () => void) => (dirty ? setConfirm({ verb, run }) : run());

  // Null while a notebook is the tab on screen.
  const activeTab = hosted.isActive ? null : (tabs.find((tb) => tb.id === activeId) ?? tabs[0]!);
  // The scratch copy the queries read is the file as last saved.
  const stale = dirty && (hosted.isActive || activeTab?.kind === "sql");

  return (
    <div className="workspace" data-screen-label={"Data file workspace: " + doc.name}>
      <DataFileSidebar
        workspaceName={workspace.name}
        workspaceColor={workspace.color}
        doc={doc}
        activeKind={activeTab?.kind ?? null}
        hidden={hiddenSet}
        onOpen={(kind) => openTab(workspace.id, kind)}
        onToggleColumn={(name) => toggleColumn(workspace.id, name)}
        onFocusColumn={(name) => focusColumnAction(workspace.id, name)}
        onReopen={() =>
          guard("dfile.verbReopen", () => {
            discardEdits(workspace.id);
            setSheetOpen(true);
          })
        }
        onCloseWorkspace={() =>
          guard("dfile.verbCloseWs", () =>
            // The edits go only once the close goes ahead: an unsaved notebook
            // asks next, and cancelling there must leave them staged.
            guardWorkspaceClose(workspace.id, () => {
              discardEdits(workspace.id);
              closeWorkspace(workspace.id);
            }),
          )
        }
      />
      <SidebarResizer />

      <div className="main-col">
        <div className="tabbar" data-screen-label="Data file tab bar">
          <div className="tabbar-tabs">
            {tabs.map((tb) => (
              <div
                key={tb.id}
                className={"tab" + (tb.id === activeId ? " active" : "")}
                onClick={() => patch(workspace.id, { activeId: tb.kind })}
                onMouseDown={(e) => {
                  if (e.button === 1 && tabs.length > 1) {
                    e.preventDefault();
                    closeTab(tb.kind);
                  }
                }}
                onContextMenu={(e) => tabMenu.onContextMenu(e, tb.id)}
                title={t(tb.title)}
              >
                <Icon
                  name={DATA_FILE_TABS[tb.kind].icon}
                  size={14}
                  style={{ color: tb.id === activeId ? "var(--accent)" : "var(--text-faint)" }}
                />
                <span className="tab-title">{t(tb.title)}</span>
                {tabs.length > 1 ? (
                  <button
                    type="button"
                    className="tab-close"
                    onClick={(e) => {
                      e.stopPropagation();
                      closeTab(tb.kind);
                    }}
                  >
                    <Icon name="close" size={12} />
                  </button>
                ) : null}
              </div>
            ))}
            {hosted.tabs.map((nb) => (
              <div
                key={nb.id}
                className={"tab" + (nb.id === activeId ? " active" : "")}
                onClick={() => patch(workspace.id, { activeId: nb.id })}
                onMouseDown={(e) => {
                  if (e.button === 1) {
                    e.preventDefault();
                    hosted.close(nb.id);
                  }
                }}
                onContextMenu={(e) => tabMenu.onContextMenu(e, nb.id)}
                title={hosted.labelOf(nb)}
              >
                <Icon
                  name={hosted.iconOf(nb)}
                  size={14}
                  style={{ color: nb.id === activeId ? "var(--accent)" : "var(--text-faint)" }}
                />
                <span className="tab-title">{hosted.labelOf(nb)}</span>
                <button
                  type="button"
                  className="tab-close"
                  onClick={(e) => {
                    e.stopPropagation();
                    hosted.close(nb.id);
                  }}
                >
                  <Icon name="close" size={12} />
                </button>
              </div>
            ))}
          </div>
          <div className="tabbar-tools">
            <AiAskTool workspace={workspace} className="tabbar-tool" />
            <button
              type="button"
              className="tabbar-tool tabbar-tool-icon"
              title={t("dfile.queryToolTitle")}
              aria-label={t("dfile.queryToolTitle")}
              onClick={() => openTab(workspace.id, "sql")}
            >
              <Icon name="code" size={15} />
            </button>
            <button
              type="button"
              className="tabbar-tool tabbar-tool-icon"
              title={t("notebook.newTitle")}
              aria-label={t("notebook.newTitle")}
              onClick={hosted.newNotebook}
            >
              <Icon name="menu_book" size={14} />
            </button>
          </div>
          {tabMenu.element}
          {hosted.modal}
        </div>

        {stale ? (
          <div className="csvv-stale" role="status">
            <Icon name="info" size={13} /> {t("dfile.staleNote")}
          </div>
        ) : null}
        <div className="tab-content">
          <DataFileAiHost
            workspace={workspace}
            sql={sqlText ?? sampleQueries(doc.schema, doc.analysis.cols)[0]!.sql}
            onSqlTab={activeTab?.kind === "sql"}
          />
          {hosted.content}
          {/* Every open tab stays mounted so its own state (search text, page,
              query buffer) survives a switch — `display: contents` keeps the
              inactive ones out of the layout entirely. */}
          {tabs.map((tb) => (
            <div key={tb.id} style={{ display: tb.id === activeId ? "contents" : "none" }}>
              {tb.kind === "data" ? (
                <DataFileDataTab
                  doc={doc}
                  handleId={workspace.handleId}
                  active={tb.id === activeId}
                  mode={mode}
                  hidden={hiddenSet}
                  onHiddenColumns={(names) => patch(workspace.id, { hidden: names })}
                  rowFilter={rowFilter}
                  onRowFilter={(f) => patch(workspace.id, { rowFilter: f })}
                  filter={filter}
                  filterOpen={filterOpen}
                  filterError={filterError}
                  sort={sort}
                  pendingSort={pendingSort}
                  onPatch={(p) => patch(workspace.id, p)}
                  onOpenSql={(sql) => openSqlWith(workspace.id, sql)}
                  edits={edits}
                  onEditCell={(row, col, value, original) =>
                    editCell(workspace.id, row, col, value, original)
                  }
                  onAddRow={() => addRow(workspace.id)}
                  onToggleDeleted={(rows) => toggleDeleted(workspace.id, rows)}
                  onDiscard={() => discardEdits(workspace.id)}
                  onSave={saveInPlace}
                  onSaveCopy={saveCopy}
                  saving={saving}
                />
              ) : tb.kind === "profile" ? (
                <DataFileProfileTab doc={doc} focus={focusCol} />
              ) : tb.kind === "issues" ? (
                <DataFileIssuesTab
                  doc={doc}
                  onShowRows={(iss) =>
                    showRowsAction(workspace.id, {
                      label: iss.title.length > 42 ? iss.title.slice(0, 42) + "…" : iss.title,
                      rows: iss.rows ?? [],
                    })
                  }
                  onFocusColumn={(name) => focusColumnAction(workspace.id, name)}
                />
              ) : tb.kind === "board" ? (
                <SketchBoardTab
                  // Its board is loaded once, so another file needs another one.
                  key={durableId(workspace)}
                  workspace={workspace}
                  tabId={workspace.id + ":board"}
                  scope={BOARD_SCOPE}
                  boardName={doc.table}
                  isActive={tb.id === activeId}
                  onNameChange={() => {}}
                  startWith={() => fileBoard(doc.schema)}
                />
              ) : (
                // Keyed by the handle: re-opening the workspace on another
                // file loads a new scratch database, and the result on screen
                // belongs to the old one.
                <DataFileSqlTab
                  key={workspace.handleId}
                  doc={doc}
                  handleId={workspace.handleId}
                  active={tb.id === activeId}
                  seedSql={seedSql}
                  onSeedConsumed={() => consumeSeedSql(workspace.id)}
                  text={sqlText}
                  onText={(sql) => patch(workspace.id, { sqlText: sql })}
                />
              )}
            </div>
          ))}
        </div>
      </div>

      <div className="statusbar" data-screen-label="Data file status bar">
        <span className="ws-chip" style={{ background: workspace.color }} />
        <span className="status-strong">{doc.name}</span>
        {/* The tag reports the file's true state: `unsaved` the moment anything
            is staged, `file` otherwise. It never says "read-only" — it is not. */}
        <span
          className="env-tag"
          style={
            dirty
              ? { color: "var(--accent)", borderColor: "var(--accent)" }
              : { color: "var(--text-faint)", borderColor: "var(--border)" }
          }
        >
          {dirty ? t("dfile.statusUnsaved") : t("dfile.statusFile")}
        </span>
        <span className="status-dim">
          {t("dfile.delimited", { delim: delimLabel(doc.parsed.opts.delimiter) })} ·{" "}
          {doc.sniffed.encoding}
        </span>
        <span className="status-dim">
          <Icon name="table_rows" size={11} /> {doc.parsed.rows.length.toLocaleString()} ×{" "}
          {doc.analysis.cols.length}
        </span>
        <div style={{ flex: 1 }} />
        {doc.errors ? (
          <span className="status-dim" style={{ color: "var(--warn)" }}>
            <Icon name="report" size={11} /> {t("dfile.issuesN", { count: doc.errors })}
          </span>
        ) : null}
        <span className="status-dim">
          {t("dfile.parsedIn", { size: fmtBytes(doc.size), ms: doc.parsed.ms })}
        </span>
        <span className="status-dim">{t("dfile.localFile")}</span>
        <AiStatusChip
          conn={{ id: durableId(workspace), env: workspace.saved.env, name: workspace.saved.name }}
        />
        <ResourceMeter />
        <BuiltByCredit className="status-dim" />
      </div>

      {sheetOpen ? <OpenDataFileSheet onClose={() => setSheetOpen(false)} onOpen={reopen} /> : null}

      {confirm ? (
        <Modal width={420} label={t("dfile.discardTitle")} onClose={() => setConfirm(null)}>
          <ModalTitle>{t("dfile.discardHeading")}</ModalTitle>
          <div style={{ fontSize: 13, color: "var(--text-dim)", lineHeight: 1.6 }}>
            {t("dfile.discardBody", { name: doc.name, verb: t(confirm.verb) })}
          </div>
          <ModalActions>
            <div style={{ flex: 1 }} />
            <Btn variant="text" small onClick={() => setConfirm(null)}>
              {t("ws.unsaved.keepEditing")}
            </Btn>
            <button
              type="button"
              className="btn btn-danger btn-small"
              onClick={() => {
                const run = confirm.run;
                setConfirm(null);
                run();
              }}
            >
              <Icon name="delete" size={15} />
              <span>{t("grid.discard")}</span>
            </button>
          </ModalActions>
        </Modal>
      ) : null}
    </div>
  );
}
