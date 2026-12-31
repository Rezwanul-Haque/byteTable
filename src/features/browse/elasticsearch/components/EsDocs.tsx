// The Data view of an index, a data stream or an alias: the SQL data view's
// toolbar and filter builder over a page of documents, the shared row inspector,
// and the save bar.
//
// Nothing is written until the user saves. An edit is staged per document with
// the version it was made against, so a document someone else changed since is
// refused and stays staged with the reason.

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { appErrorMessage, type AppErrorPayload } from "../../../../shared/api/error";
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import { exportSave, type CellValue, type QueryResult } from "../../../../shared/api/engine";
import { fmtNumber } from "../../../../shared/i18n";
import { useContextMenu } from "../../../../shared/hooks/useContextMenu";
import { useFilterShortcut } from "../../../../shared/hooks/useFilterShortcut";
import { useT } from "../../../../shared/i18n/useT";
import { Btn } from "../../../../shared/ui/Btn";
import { BulkDeleteModal } from "../../../../shared/ui/BulkDeleteModal";
import { Icon } from "../../../../shared/ui/Icon";
import { IconBtn } from "../../../../shared/ui/IconBtn";
import { Select } from "../../../../shared/ui/Select";
import { useToast } from "../../../../shared/ui/toastContext";
import { esDeleteIfOn, esSaveIfOn } from "../../../change_history/documentWrites";
import { viewInHistory } from "../../../change_history/recording";
import { maskShow } from "../../../masking/state";
import { useSettingsStore } from "../../../settings/state";
import { SqlResultGrid, type GridTable } from "../../../workspaces/components/SqlResultGrid";
import { JsonEditorModal } from "../../sql/components/JsonEditorModal";
import { RowInspector, type RowCopyFormat } from "../../sql/components/RowInspector";
import {
  esDeleteDocs,
  esSaveDocs,
  esSearch,
  type FieldInfo,
  type Hit,
  type Json,
  type JsonObject,
} from "../api";
import { useEs } from "../context";
import {
  columnType,
  dateField,
  fromCell,
  fromInspector,
  gridFields,
  inspectorType,
  isoOf,
  needsJson,
  toCell,
  toInspector,
  valueAt,
} from "../fields";
import { condsQuery, condsText, newCond, type Cond } from "../filter";
import { useLoad } from "../hooks/useLoad";
import { takesEdits, type NameInfo } from "../names";
import { curl, PAGE_SIZES, searchBody, searchPath, WINDOW, type Sort } from "../request";
import {
  initialDocs,
  stage,
  stageKey,
  useEsStore,
  type Applied,
  type DocsState,
} from "../workspaceTabs";
import { EsClosed, EsError, EsErrorText } from "./EsBits";
import { EsDocEditor } from "./EsDialogs";
import { EsFilterPanel } from "./EsFilterPanel";
import { EsTimeChart } from "./EsTimeChart";

/** The document's key, and its score: columns that are not fields. */
const ID = "_id";
const SCORE = "_score";

const COPY_FORMATS: readonly RowCopyFormat[] = ["json", "csv", "values"];

export function EsDocs({
  tabId,
  info,
  fields,
  seg,
  tools,
  showing,
}: {
  tabId: string;
  info: NameInfo;
  fields: FieldInfo[];
  /** The Data | Structure switch. */
  seg: ReactNode;
  /** The Settings and Shards icons. */
  tools: ReactNode;
  /** This is the tab on screen. */
  showing: boolean;
}) {
  const { workspaceId } = useEs();
  const state = useEsStore((s) => s.byWorkspace[workspaceId]?.docs[tabId]);
  const patch = useEsStore((s) => s.patch);
  // Made once, when the mapping is first known, and kept while the tab is open.
  useEffect(() => {
    if (state) return;
    patch(workspaceId, (s) => ({
      docs: {
        ...s.docs,
        [tabId]: initialDocs(
          fields,
          info.kind === "stream",
          Number(useSettingsStore.getState().settings.defaultLimit) || 300,
        ),
      },
    }));
  }, [state, patch, workspaceId, tabId, fields, info.kind]);
  const t = useT();
  if (info.closed) {
    return (
      <div className="es-docs">
        <div className="table-toolbar">
          {seg}
          <div style={{ flex: 1 }} />
          <EsClosed />
          {tools}
        </div>
        <div className="ckv-empty">
          <Icon name="lock" size={28} />
          <b>{t("elastic.docs.closed")}</b>
          <span>{t("elastic.docs.closedText")}</span>
        </div>
      </div>
    );
  }
  if (!state) return null;
  return (
    <OpenDocs
      tabId={tabId}
      info={info}
      fields={fields}
      state={state}
      seg={seg}
      tools={tools}
      showing={showing}
    />
  );
}

function OpenDocs({
  tabId,
  info,
  fields,
  state,
  seg,
  tools,
  showing,
}: {
  tabId: string;
  info: NameInfo;
  fields: FieldInfo[];
  state: DocsState;
  seg: ReactNode;
  tools: ReactNode;
  showing: boolean;
}) {
  const t = useT();
  const toast = useToast();
  const { workspaceId, handleId, production, all, rev, signIn, blocked, refuse, changed, copy } =
    useEs();
  const patchDocs = useEsStore((s) => s.patchDocs);
  const set = (p: Partial<DocsState> | ((s: DocsState) => Partial<DocsState>)) =>
    patchDocs(workspaceId, tabId, p);
  const { applied, sort, from, pageSize, cols, staged, failed } = state;
  const { name } = info;
  const several = info.kind !== "index";
  const skipClosed = several && info.indices.some((i) => !i.open);

  // -- the search ----------------------------------------------------------------
  const body = searchBody(applied.query, sort, from, pageSize, fields, several);
  const page = useLoad(JSON.stringify([name, body, skipClosed, rev]), () =>
    esSearch(handleId, name, body, skipClosed),
  );
  const hits = useMemo(() => page.data?.hits ?? [], [page.data]);
  const total = page.data?.total ?? 0;
  const scored = hits.some((h) => h.score !== null) && !sort && hasMust(applied.query);

  // -- the filter panel ------------------------------------------------------------
  let rawQuery: JsonObject | null = null;
  let problem: string | null = null;
  if (state.mode === "raw" && state.raw.trim()) {
    try {
      const v = JSON.parse(state.raw) as Json;
      if (typeof v !== "object" || v === null || Array.isArray(v)) {
        problem = t("elastic.docs.badQuery");
      } else rawQuery = v;
    } catch (e) {
      problem = t("elastic.docs.badJson", { why: e instanceof Error ? e.message : String(e) });
    }
  }
  const draft = state.mode === "raw" ? rawQuery : condsQuery(state.conds, fields);
  const dirty =
    JSON.stringify(draft) !== JSON.stringify(applied.query) ||
    JSON.stringify(state.pendingSort) !== JSON.stringify(sort);
  const [inspect, setInspect] = useState<number | null>(null);
  const [inspectDirty, setInspectDirty] = useState(false);
  const run = (next: Applied, over: Partial<DocsState> = {}) => {
    setInspect(null);
    set({ applied: next, sort: state.pendingSort, from: 0, ...over });
  };
  const apply = (list?: Cond[]) => {
    if (list || state.mode === "builder") {
      const conds = list ?? state.conds;
      run({ query: condsQuery(conds, fields), text: condsText(conds) }, { conds });
    } else if (!problem) run({ query: rawQuery, text: rawQuery ? null : "" });
  };
  const clear = () => {
    setInspect(null);
    set({
      conds: [newCond()],
      mode: "builder",
      raw: "",
      applied: { query: null, text: "" },
      sort: null,
      pendingSort: null,
      from: 0,
    });
  };
  const said = applied.text ?? t("elastic.docs.customQuery");
  const toggleFilters = () => set({ filtersOpen: !state.filtersOpen });
  useFilterShortcut(showing, toggleFilters);

  // -- the chart ------------------------------------------------------------------
  const timeField = useMemo(() => dateField(fields), [fields]);
  const zoomed = state.conds.some((c) => c.zoom);
  const zoom = (a: number, z: number) => {
    // A query written as JSON has no rows to add conditions to: it keeps its
    // own words, and the two times are written into it.
    if (state.mode === "raw" && applied.query) {
      const range = { range: { [timeField!]: { gte: isoOf(a), lt: isoOf(z) } } };
      const query: JsonObject = { bool: { must: [applied.query], filter: [range] } };
      run({ query, text: null }, { raw: JSON.stringify(query, null, 2) });
      return;
    }
    const at = (op: "gte" | "lt", ms: number) =>
      newCond({ col: timeField!, op, value: isoOf(ms), zoom: true });
    const keep = state.conds.filter(
      (c) =>
        !c.zoom &&
        !(c.col === timeField && c.op === "last") &&
        // The empty first row has said nothing yet.
        !(c.op === "matches" && c.value.trim() === ""),
    );
    apply([...keep, at("gte", a), at("lt", z)]);
  };
  const zoomOut = () => {
    const rest = state.conds.filter((c) => !c.zoom);
    apply(rest.length ? rest : [newCond()]);
  };

  // -- columns and order -------------------------------------------------------------
  const choices = useMemo(() => gridFields(fields), [fields]);
  const shown = useMemo(() => choices.filter((f) => cols.includes(f.path)), [choices, cols]);
  const [colOpen, setColOpen] = useState(false);
  const colRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!colOpen) return;
    const away = (e: MouseEvent) => {
      if (!colRef.current?.contains(e.target as Node)) setColOpen(false);
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setColOpen(false);
    };
    document.addEventListener("mousedown", away);
    window.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", away);
      window.removeEventListener("keydown", esc);
    };
  }, [colOpen]);
  const sortBy = (next: Sort | null) => {
    setInspect(null);
    set({ sort: next, pendingSort: next, from: 0 });
  };

  // -- editing -----------------------------------------------------------------------
  const editable = takesEdits(all, info);
  const streamNote = editable ? null : t("elastic.docs.streamNote");
  const noWrite = blocked("write", name);
  const keyOf = (h: Hit) => stageKey(h.index, h.id);
  const valueOf = (h: Hit, path: string): Json | undefined => {
    const edits = staged[keyOf(h)]?.changes;
    return edits && path in edits ? edits[path] : valueAt(h.source, path);
  };
  const hit = inspect === null ? undefined : hits[inspect];
  const inspected = choices;
  const columns = inspected.map((f) => ({
    name: f.path,
    type: inspectorType(f, hit && valueOf(hit, f.path)),
    pk: false,
    fk: null,
  }));
  const values = hit
    ? inspected.map((f, i) => toInspector(columns[i]!.type, valueOf(hit, f.path)))
    : null;
  const stageEdits = (h: Hit, edits: JsonObject) => {
    if (h.seqNo === null || h.primaryTerm === null) return;
    const doc = {
      index: h.index,
      id: h.id,
      routing: h.routing,
      guard: { seqNo: h.seqNo, primaryTerm: h.primaryTerm },
    };
    set((s) => stage(s, doc, edits, (path) => valueAt(h.source, path)));
  };
  const onStage = (changes: Map<number, CellValue>) => {
    if (!hit) return;
    const edits: JsonObject = {};
    try {
      for (const [i, v] of changes) {
        const { name: path, type } = columns[i]!;
        edits[path] = fromInspector(type, v, valueAt(hit.source, path));
      }
    } catch (e) {
      toast(t("elastic.docs.badJson", { why: e instanceof Error ? e.message : String(e) }), "err");
      return;
    }
    stageEdits(hit, edits);
  };
  /** Documents as text, with the edits that are staged. JSON keeps each one's
   *  own shape; CSV has the grid's columns. */
  const serialize = (list: Hit[], format: "json" | "csv" | "values"): string => {
    if (format === "json") {
      const docs = list.map((h) => ({ [ID]: h.id, ...h.source, ...staged[keyOf(h)]?.changes }));
      return JSON.stringify(docs.length === 1 ? docs[0] : docs, null, 2);
    }
    const escape = (v: CellValue) => {
      const s = v === null ? "" : String(v);
      return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    const line = (h: Hit) => [
      h.id,
      ...choices.map((f) => toCell(f.group ? "json" : f.type, valueOf(h, f.path))),
    ];
    if (format === "values") return list.map((h) => line(h).map(String).join("\t")).join("\n");
    return [[ID, ...choices.map((f) => f.path)], ...list.map(line)]
      .map((row) => row.map(escape).join(","))
      .join("\n");
  };
  const copyRow = (format: RowCopyFormat) => {
    if (hit && format !== "sql") copy(serialize([hit], format), t("elastic.docs.rowCopied"));
  };
  const exportDocs = async (list: Hit[], format: "json" | "csv") => {
    const fmt = format.toUpperCase();
    try {
      const path = await saveDialog({
        defaultPath: name + "." + format,
        filters: [{ name: fmt, extensions: [format] }],
      });
      if (!path) return;
      await exportSave(path, serialize(list, format));
      toast(t("grid.exportedTo", { count: list.length, fmt }), "ok");
    } catch (e) {
      toast(appErrorMessage(e, t("grid.exportFmtFail", { fmt })), "err");
    }
  };

  const pending = Object.entries(staged);
  const [saving, setSaving] = useState(false);
  const save = async () => {
    if (!pending.length || saving) return;
    setSaving(true);
    const docs = pending.map(([, s]) => ({
      index: s.index,
      id: s.id,
      ...(s.routing ? { routing: s.routing } : {}),
      guard: s.guard,
      content: { changes: s.changes },
    }));
    try {
      const recorded = await esSaveIfOn(handleId, docs, "grid");
      const outcomes = recorded?.outcomes ?? (await esSaveDocs(handleId, docs));
      const saved = new Set(pending.flatMap(([k], i) => (outcomes[i]?.written ? [k] : [])));
      const errors = Object.fromEntries(
        pending.flatMap(([k], i) => {
          const why = outcomes[i]?.error;
          return why ? [[k, why]] : [];
        }),
      );
      set((s) => ({
        // Only what was sent and written: an edit staged meanwhile stays.
        staged: Object.fromEntries(
          Object.entries(s.staged).filter(([k, v]) => !saved.has(k) || v !== staged[k]),
        ),
        failed: errors,
      }));
      const denied = outcomes.find((o) => o.denied);
      if (denied) refuse("write", name, denied.error ?? "");
      if (saved.size) {
        toast(
          t("elastic.docs.saved", { count: saved.size }),
          "ok",
          recorded?.entry ? viewInHistory() : undefined,
        );
        changed();
      }
    } catch (e) {
      toast(appErrorMessage(e, t("elastic.err.failed")), "err");
    }
    setSaving(false);
  };
  const discard = (key?: string) =>
    set((s) => {
      if (key === undefined) return { staged: {}, failed: {} };
      const left = { ...s.staged };
      const errors = { ...s.failed };
      delete left[key];
      delete errors[key];
      return { staged: left, failed: errors };
    });
  // ⌘S saves the staged edits. While the inspector holds edits of its own, it
  // stages those first (its own ⌘S).
  const saveRef = useRef(save);
  useEffect(() => {
    saveRef.current = save;
  });
  const canSave = showing && pending.length > 0 && !(inspect !== null && inspectDirty);
  useEffect(() => {
    if (!canSave) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void saveRef.current();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [canSave]);

  const [editor, setEditor] = useState<{ hit?: Hit; copyOf?: Hit } | null>(null);
  /** Documents waiting for the delete to be confirmed. */
  const [del, setDel] = useState<Hit[] | null>(null);
  /** The cell open in the JSON editor. */
  const [jsonCell, setJsonCell] = useState<{ hit: Hit; field: FieldInfo } | null>(null);
  const cannotEdit = streamNote ?? noWrite;

  const deleteDocs = async () => {
    const list = del ?? [];
    const docs = list.map((h) => ({
      index: h.index,
      id: h.id,
      ...(h.routing ? { routing: h.routing } : {}),
      ...(h.seqNo !== null && h.primaryTerm !== null
        ? { guard: { seqNo: h.seqNo, primaryTerm: h.primaryTerm } }
        : {}),
    }));
    const recorded = await esDeleteIfOn(handleId, docs);
    const outcomes = recorded?.outcomes ?? (await esDeleteDocs(handleId, docs));
    const left = list.filter((_, i) => outcomes[i]?.error);
    const gone = list.filter((_, i) => !outcomes[i]?.error);
    if (gone.length) {
      gone.forEach((h) => discard(keyOf(h)));
      setInspect(null);
      changed();
      toast(
        t("elastic.docs.deleted", { count: gone.length }),
        "ok",
        recorded?.entry ? viewInHistory() : undefined,
      );
    }
    if (!left.length) return;
    const denied = outcomes.find((o) => o.denied);
    if (denied) refuse("write", name, denied.error ?? "");
    // What is left can be tried again; the dialog says why it was refused.
    setDel(left);
    const why = outcomes.find((o) => o.error)?.error ?? "";
    throw {
      kind: "database",
      message: t("elastic.docs.notDeleted", { count: left.length }) + " " + why,
    } satisfies AppErrorPayload;
  };

  // -- the grid ------------------------------------------------------------------------
  // The SQL data view's grid. The key comes first, then the score when the search
  // sets one, then the fields.
  const lead = scored ? 2 : 1;
  const types = shown.map((f) =>
    columnType(
      f,
      hits.map((h) => valueOf(h, f.path)),
    ),
  );
  const grid = useMemo<QueryResult>(
    () => ({
      columns: [
        { name: ID, typeHint: "id" },
        ...(scored ? [{ name: SCORE, typeHint: "score" }] : []),
        ...shown.map((f, i) => ({ name: f.path, typeHint: types[i]! })),
      ],
      rows: hits.map((h) => [
        h.id,
        ...(scored ? [h.score] : []),
        ...shown.map((f, i) => toCell(types[i]!, valueOf(h, f.path))),
      ]),
      rowCount: hits.length,
      truncated: false,
      elapsedMs: page.data?.tookMs ?? 0,
    }),
    // `types` and the values follow from these.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [hits, shown, scored, staged],
  );
  const gridDirty = new Set(
    hits.flatMap((h, row) => {
      const edits = staged[keyOf(h)]?.changes;
      return edits
        ? shown.flatMap((f, i) => (f.path in edits ? [row + ":" + (i + lead)] : []))
        : [];
    }),
  );
  const rowMenu = useContextMenu<{ row: number; col: number | null; checked: number[] }>(
    ({ row, col, checked }) => {
      // A right-click inside the selection acts on all of it.
      const rows = checked.includes(row) ? [...checked].sort((a, b) => a - b) : [row];
      const list = rows.flatMap((i) => hits[i] ?? []);
      const [first] = list;
      const count = list.length;
      const column = col === null ? undefined : grid.columns[col]?.name;
      const value = col === null ? null : (grid.rows[row]?.[col] ?? null);
      const several = t("grid.copyN", { count });
      const copyAs = (format: "json" | "csv" | "values") =>
        copy(serialize(list, format), t("elastic.docs.copied", { count }));
      return [
        {
          label: t("elastic.docs.duplicate"),
          icon: "content_copy",
          disabled: count !== 1 || noWrite !== null,
          onSelect: () => setEditor({ copyOf: first }),
        },
        {
          label: t(editable ? "elastic.docs.json" : "elastic.docs.jsonView"),
          icon: "data_object",
          disabled: count !== 1,
          onSelect: () => setEditor({ hit: first }),
        },
        {
          label: t("grid.copyValue"),
          icon: "content_paste",
          separate: true,
          disabled: column === undefined || maskShow(value, column ?? "") !== null,
          onSelect: () =>
            copy(value === null ? "" : String(value), t("grid.colCopied", { name: column ?? "" })),
        },
        {
          label: count === 1 ? t("grid.copyOne") : several,
          icon: "content_copy",
          children: [
            { label: t("grid.asCsv"), icon: "table_view", onSelect: () => copyAs("csv") },
            { label: t("grid.asJson"), icon: "data_object", onSelect: () => copyAs("json") },
            {
              label: t("grid.valuesOnly"),
              icon: "notes",
              disabled: count > 1,
              onSelect: () => copyAs("values"),
            },
          ],
        },
        {
          label: count === 1 ? t("grid.exportOne") : t("grid.exportN", { count }),
          icon: "download",
          separate: true,
          children: [
            {
              label: t("grid.asCsv"),
              icon: "table_view",
              onSelect: () => void exportDocs(list, "csv"),
            },
            {
              label: t("grid.asJson"),
              icon: "data_object",
              onSelect: () => void exportDocs(list, "json"),
            },
          ],
        },
        {
          label: t("elastic.docs.delete", { count }),
          icon: "delete",
          danger: true,
          separate: true,
          disabled: noWrite !== null,
          onSelect: () => setDel(list),
        },
      ];
    },
  );
  const fieldAt = (col: number) => shown[col - lead];
  const table: GridTable = {
    firstRow: from,
    page: page.data,
    keyColumn: ID,
    sortBlocked: (column) => {
      const f = shown.find((x) => x.path === column);
      return f?.sortable ? null : t("elastic.docs.noSort");
    },
    locked: (_, col) => (fieldAt(col) ? cannotEdit : t("elastic.docs.idLocked")),
    openCell: (row, col) => {
      const field = fieldAt(col);
      const h = hits[row];
      if (!field || !h || !needsJson(types[col - lead]!, valueOf(h, field.path))) return false;
      setJsonCell({ hit: h, field });
      return true;
    },
    onMenu: (e, row, col, checked) => rowMenu.open(e, { row, col, checked }),
  };
  const commitCell = (row: number, col: number, text: string) => {
    const h = hits[row];
    const f = fieldAt(col);
    const shownNow = grid.rows[row]?.[col] ?? null;
    // Leaving a cell as it was is not an edit. It matters for a number too large
    // for JavaScript: what is on screen is already rounded.
    if (!h || !f || text === (shownNow === null ? "" : String(shownNow))) return;
    stageEdits(h, { [f.path]: fromCell(f, text, valueAt(h.source, f.path)) });
  };
  const [inspectCol, setInspectCol] = useState<number | null>(null);
  const openRow = (row: number, col: number | null) => {
    setInspect(row);
    const f = col === null ? undefined : fieldAt(col);
    setInspectCol(f ? choices.indexOf(f) : null);
  };
  // ⌘E opens and closes the inspector, as in the SQL grid.
  const rowCount = hits.length;
  useEffect(() => {
    if (!showing) return;
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== "e")
        return;
      e.preventDefault();
      setInspectCol(null);
      setInspect((i) => (i !== null ? null : rowCount ? 0 : null));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [showing, rowCount]);
  const turn = (to: number) => {
    setInspect(null);
    set({ from: to });
  };

  const colLabel = t("ws.table.columns");
  const failures = Object.entries(failed);
  const next = from + pageSize;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  return (
    <div className="es-docs">
      <div className="table-toolbar">
        {seg}
        <button
          type="button"
          className={
            "filter-toggle" +
            (state.filtersOpen ? " open" : "") +
            (applied.query ? " has-applied" : "")
          }
          aria-expanded={state.filtersOpen}
          onClick={toggleFilters}
        >
          <Icon name="filter_list" size={15} /> {t("ws.table.filters")}
          {applied.query ? <span className="filter-dot" /> : null}
          <Icon name="expand_more" size={14} style={{ color: "var(--text-faint)" }} />
        </button>
        <div className="col-ctrl" style={{ position: "relative" }} ref={colRef}>
          <button
            type="button"
            className={
              "filter-toggle col-btn" + (shown.length < choices.length ? " has-applied" : "")
            }
            aria-haspopup="dialog"
            aria-expanded={colOpen}
            disabled={!choices.length}
            onClick={() => setColOpen((o) => !o)}
            title={t("elastic.docs.colsTitle")}
          >
            <Icon name="view_column" size={15} /> {colLabel}
            {shown.length < choices.length ? (
              <span className="col-count">
                {shown.length}/{choices.length}
              </span>
            ) : null}
            <Icon
              name={colOpen ? "expand_less" : "expand_more"}
              size={14}
              style={{ color: "var(--text-faint)" }}
            />
          </button>
          {colOpen ? (
            <div className="col-pop" role="dialog" aria-label={t("elastic.docs.colsTitle")}>
              <div className="col-pop-head">
                <span>{colLabel}</span>
                <div className="col-pop-actions">
                  <button type="button" onClick={() => set({ cols: choices.map((f) => f.path) })}>
                    {t("ws.table.all")}
                  </button>
                  <button type="button" onClick={() => set({ cols: [] })}>
                    {t("ws.table.none")}
                  </button>
                </div>
              </div>
              <div className="col-pop-list">
                {choices.map((f) => {
                  const on = cols.includes(f.path);
                  return (
                    <label key={f.path} className="col-pop-item">
                      <input
                        type="checkbox"
                        checked={on}
                        onChange={() =>
                          set({
                            cols: on ? cols.filter((c) => c !== f.path) : [...cols, f.path],
                          })
                        }
                      />
                      <span className="col-pop-check">
                        {on ? <Icon name="check" size={12} /> : null}
                      </span>
                      <span className="col-pop-name">{f.path}</span>
                      <span className="col-pop-type">{f.type}</span>
                    </label>
                  );
                })}
              </div>
            </div>
          ) : null}
        </div>
        {applied.query ? (
          <span className="applied-where" title={said}>
            {said}
          </span>
        ) : (
          <span className="applied-where empty">{t("elastic.docs.noFilters")}</span>
        )}
        <div style={{ flex: 1 }} />
        {applied.query ? (
          <IconBtn icon="filter_alt_off" title={t("ws.table.clearFilters")} onClick={clear} />
        ) : null}
        {timeField ? (
          <IconBtn
            icon="bar_chart"
            title={t(state.chartOpen ? "elastic.chart.hide" : "elastic.chart.show")}
            active={state.chartOpen}
            aria-pressed={state.chartOpen}
            onClick={() => set({ chartOpen: !state.chartOpen })}
          />
        ) : null}
        <IconBtn
          icon="add_box"
          title={noWrite ?? t("elastic.doc.add")}
          aria-label={t("elastic.doc.add")}
          disabled={noWrite !== null}
          onClick={() => setEditor({})}
        />
        <IconBtn icon="refresh" title={t("common.refresh")} onClick={changed} />
        {tools}
        <span className="table-rowcount" aria-live="polite">
          {page.data
            ? (page.data.atLeast ? "≥ " : "") + t("elastic.count.docs", { count: total })
            : ""}
        </span>
      </div>

      <EsFilterPanel
        fields={fields}
        state={state}
        problem={problem}
        dirty={dirty}
        path={searchPath(name, skipClosed)}
        body={searchBody(draft, state.pendingSort, 0, pageSize, fields, several)}
        onChange={set}
        onApply={apply}
        onClear={clear}
        onCopy={() =>
          copy(
            curl(
              all.cluster.baseUrl,
              signIn,
              "POST",
              searchPath(name, skipClosed),
              searchBody(draft, state.pendingSort, 0, pageSize, fields, several),
            ),
            t("elastic.flt.curlCopied"),
          )
        }
      />

      {timeField && state.chartOpen && !page.error ? (
        <EsTimeChart
          name={name}
          query={applied.query}
          field={timeField}
          skipClosed={skipClosed}
          zoomed={zoomed}
          onZoom={zoom}
          onReset={zoomOut}
          onHide={() => set({ chartOpen: false })}
        />
      ) : null}
      {page.error ? <EsError message={page.error} /> : null}
      {page.data?.failure ? (
        <div className="ckv-note es-err" role="status">
          <Icon name="warning" size={15} />
          <span>
            <b>
              {t("elastic.docs.partial", {
                failed: page.data.failure.failed,
                total: page.data.failure.total,
              })}
            </b>{" "}
            <EsErrorText message={page.data.failure.reason} />
          </span>
        </div>
      ) : null}

      <div className={"es-results" + (page.loading ? " busy" : "")} aria-busy={page.loading}>
        {hits.length ? (
          <SqlResultGrid
            result={grid}
            sort={sort ? { column: sort.path, direction: sort.dir } : null}
            onSort={(s) => sortBy(s && { path: s.column, dir: s.direction })}
            exportName={name + ".csv"}
            editing={{ onCommit: commitCell, dirty: gridDirty }}
            inspecting={{ onOpen: openRow, openRow: inspect, dirty: inspectDirty }}
            selectionActions={(rows) =>
              noWrite !== null ? null : (
                <Btn
                  icon="delete"
                  variant="tonal"
                  small
                  className="dg-selbar-del"
                  onClick={() => setDel(rows.flatMap((i) => hits[i] ?? []))}
                >
                  {t("grid.deleteSelected")}
                </Btn>
              )
            }
            table={table}
          />
        ) : page.data ? (
          <div className="ckv-empty">
            <Icon name="search_off" size={28} />
            <b>{t(applied.query ? "elastic.docs.noMatch" : "elastic.docs.empty")}</b>
            <span>{t(applied.query ? "elastic.docs.noMatchText" : "elastic.docs.emptyText")}</span>
            {applied.query ? (
              <Btn variant="tonal" icon="filter_alt_off" onClick={clear}>
                {t("elastic.docs.clearFilters")}
              </Btn>
            ) : null}
          </div>
        ) : null}
      </div>
      {rowMenu.element}

      {failures.length ? (
        <div className="ckv-note bad es-err" role="alert">
          <Icon name="error" size={15} />
          <span>
            <b>{t("elastic.docs.notSaved", { count: failures.length })}</b>
            {failures.map(([key, why]) => (
              <span key={key} className="es-why">
                <code>{staged[key]?.id ?? key}</code> <EsErrorText message={why} />
                {why.includes("version_conflict") ? " " + t("elastic.docs.conflict") : ""}
                <button type="button" onClick={() => discard(key)}>
                  {t("elastic.docs.discardOne")}
                </button>
              </span>
            ))}
          </span>
        </div>
      ) : null}
      {pending.length ? (
        <div className="save-bar">
          <Icon name="edit_note" size={16} style={{ color: "var(--accent)" }} />
          <span className="save-bar-count">
            {t("elastic.docs.staged", { count: pending.length })}
          </span>
          <span className="save-bar-hint">{t("elastic.docs.stagedHint")}</span>
          <div style={{ flex: 1 }} />
          <Btn variant="text" small disabled={saving} onClick={() => discard()}>
            {t("grid.discard")}
          </Btn>
          <Btn
            variant="filled"
            small
            icon="save"
            disabled={saving || noWrite !== null}
            title={noWrite ?? undefined}
            onClick={() => void save()}
          >
            {t("grid.saveBtn")}
          </Btn>
        </div>
      ) : null}
      <RowInspector
        open={showing && values !== null}
        columns={columns}
        values={values}
        rowId={hit ? keyOf(hit) : ""}
        focusColumn={inspectCol}
        isStagedNew={false}
        pkLabel={"_id = " + (hit?.id ?? "")}
        position={(inspect ?? 0) + 1}
        total={hits.length}
        canPrev={(inspect ?? 0) > 0}
        canNext={inspect !== null && inspect < hits.length - 1}
        schemaName={hit?.index ?? name}
        tableName={name}
        onPrev={() => setInspect((i) => (i === null ? i : i - 1))}
        onNext={() => setInspect((i) => (i === null ? i : i + 1))}
        onClose={() => setInspect(null)}
        onRefresh={changed}
        refreshing={page.loading}
        onCopyRow={copyRow}
        copyFormats={COPY_FORMATS}
        onStage={onStage}
        onDirtyChange={setInspectDirty}
        readOnlyNote={cannotEdit}
        stageHint={t("elastic.docs.stageHint")}
      />
      <div className="table-footer">
        <span className="table-hint">
          {t(cannotEdit ? "elastic.docs.hintRead" : "elastic.docs.hint")}
          {page.data ? " · " + page.data.tookMs + " ms" : ""}
          {total > WINDOW ? " · " + t("elastic.docs.window", { max: fmtNumber(WINDOW) }) : ""}
        </span>
        <div className="pager">
          <span className="pager-label" id={"pager-label-" + tabId}>
            {t("ws.pager.rowsPerPage")}
          </span>
          <Select
            className="pager-size"
            placement="up"
            aria-labelledby={"pager-label-" + tabId}
            value={String(pageSize)}
            options={PAGE_SIZES.map((n) => ({ value: String(n), label: String(n) }))}
            onChange={(v) => {
              setInspect(null);
              set({ pageSize: Number(v), from: 0 });
            }}
          />
          <span className="pager-range">
            {!page.data
              ? t("ws.pager.none")
              : total === 0
                ? t("ws.pager.zero")
                : t("ws.pager.range", {
                    from: fmtNumber(from + 1),
                    to: fmtNumber(from + hits.length),
                    total: fmtNumber(total),
                    page: fmtNumber(Math.floor(from / pageSize) + 1),
                    pages: fmtNumber(pages),
                  })}
          </span>
          <IconBtn
            icon="chevron_left"
            title={t("ws.pager.prev")}
            disabled={from === 0}
            onClick={() => turn(Math.max(0, from - pageSize))}
          />
          <IconBtn
            icon="chevron_right"
            title={t("ws.pager.next")}
            disabled={next >= total || next >= WINDOW}
            onClick={() => turn(next)}
          />
        </div>
      </div>

      {editor ? (
        <EsDocEditor
          info={info}
          fields={fields}
          hit={editor.hit}
          copyOf={editor.copyOf}
          readOnlyNote={editor.hit ? cannotEdit : null}
          onClose={() => setEditor(null)}
        />
      ) : null}
      {del ? (
        <BulkDeleteModal
          count={del.length}
          target={name}
          noun="document"
          isProduction={production}
          onConfirm={deleteDocs}
          onClose={() => setDel(null)}
          onDone={() => setDel(null)}
        />
      ) : null}
      {jsonCell ? (
        <JsonEditorModal
          schemaName={jsonCell.hit.index}
          table={jsonCell.hit.id}
          column={jsonCell.field.path}
          type={jsonCell.field.type}
          value={JSON.stringify(valueOf(jsonCell.hit, jsonCell.field.path) ?? null)}
          readOnly={cannotEdit !== null}
          onSave={(text) => {
            const v = text === null ? null : (JSON.parse(text) as Json);
            stageEdits(jsonCell.hit, { [jsonCell.field.path]: v });
            setJsonCell(null);
          }}
          onClose={() => setJsonCell(null)}
        />
      ) : null}
    </div>
  );
}

/** Whether a query scores its matches: only `must` does. A query written as
 *  JSON that is not a bool is a scoring one too. */
function hasMust(query: JsonObject | null): boolean {
  if (!query || "match_all" in query) return false;
  const bool = query.bool;
  if (typeof bool !== "object" || bool === null || Array.isArray(bool)) return true;
  return "must" in bool || "should" in bool;
}
