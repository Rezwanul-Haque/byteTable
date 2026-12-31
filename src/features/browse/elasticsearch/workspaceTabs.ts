// Per-workspace state for the Elasticsearch workspace, keyed by workspace id.
// The App renders only the ACTIVE workspace, so what must survive a switch lives
// here: the open tabs, and each data view's filters, columns and staged edits.

import { create } from "zustand";

import type { FieldInfo, Guard, Json, JsonObject, Overview } from "./api";
import { dateField, gridFields } from "./fields";
import { condsQuery, condsText, newCond, type Cond } from "./filter";
import type { Sort } from "./request";

export type EsView = "docs" | "mapping" | "settings" | "shards";

export interface EsTab {
  id: string;
  kind: "indices" | "name" | "cluster";
  /** The index, data stream or alias a `name` tab is about. */
  target?: string;
  view: EsView;
}

/** The edits staged for one document, and the version they were made against. */
export interface Staged {
  index: string;
  id: string;
  routing: string | null;
  guard: Guard;
  /** Field path → new value; null removes the field. */
  changes: JsonObject;
}

export interface Applied {
  query: JsonObject | null;
  /** The conditions in words; null for a query written as JSON. */
  text: string | null;
}

/** One data view. Made once its mapping is known. */
export interface DocsState {
  conds: Cond[];
  mode: "builder" | "raw";
  /** The Query DSL being written, in `raw` mode. */
  raw: string;
  applied: Applied;
  sort: Sort | null;
  /** The order chosen in the panel, before Apply. */
  pendingSort: Sort | null;
  from: number;
  pageSize: number;
  /** The fields shown as columns, in the mapping's order. */
  cols: string[];
  filtersOpen: boolean;
  chartOpen: boolean;
  staged: Record<string, Staged>;
  /** Why documents of the last save stayed staged, by the same key. */
  failed: Record<string, string>;
}

export interface EsState {
  tabs: EsTab[];
  activeId: string;
  /** Whether the first index was opened beside the home tab. */
  started: boolean;
  showHidden: boolean;
  /** The cluster as last read; the console reads names from it too. */
  overview: Overview | null;
  /** Bumped when ByteTable changed something, so open views read again. */
  rev: number;
  /** Actions this sign-in was refused, with what Elasticsearch said. */
  denied: Record<string, string>;
  docs: Record<string, DocsState>;
}

/** Indices is the home tab: always there, always first, never closed. */
export const HOME = "es-indices";

export const initialEsState = (): EsState => ({
  tabs: [{ id: HOME, kind: "indices", view: "docs" }],
  activeId: HOME,
  started: false,
  showHidden: false,
  overview: null,
  rev: 0,
  denied: {},
  docs: {},
});

/** A data view as it opens, with every column, as a SQL table does. A data stream
 *  starts on its last 24 hours. */
export function initialDocs(
  fields: readonly FieldInfo[],
  isStream: boolean,
  pageSize: number,
): DocsState {
  const time = isStream ? dateField(fields) : null;
  const conds = [newCond(time ? { col: time, op: "last", value: "24h" } : {})];
  return {
    conds,
    mode: "builder",
    raw: "",
    applied: { query: condsQuery(conds, fields), text: condsText(conds) },
    sort: null,
    pendingSort: null,
    from: 0,
    pageSize,
    cols: gridFields(fields).map((f) => f.path),
    filtersOpen: false,
    chartOpen: false,
    staged: {},
    failed: {},
  };
}

type Patch<T> = Partial<T> | ((s: T) => Partial<T>);
const apply = <T>(cur: T, patch: Patch<T>): T => ({
  ...cur,
  ...(typeof patch === "function" ? patch(cur) : patch),
});

interface Store {
  byWorkspace: Record<string, EsState>;
  ensure: (workspaceId: string) => void;
  patch: (workspaceId: string, patch: Patch<EsState>) => void;
  /** Patch one data view. Does nothing once its tab is closed. */
  patchDocs: (workspaceId: string, tabId: string, patch: Patch<DocsState>) => void;
  prune: (workspaceId: string) => void;
}

export const useEsStore = create<Store>((set) => ({
  byWorkspace: {},
  ensure: (id) =>
    set((s) =>
      s.byWorkspace[id] ? s : { byWorkspace: { ...s.byWorkspace, [id]: initialEsState() } },
    ),
  patch: (id, patch) =>
    set((s) => ({
      byWorkspace: {
        ...s.byWorkspace,
        [id]: apply(s.byWorkspace[id] ?? initialEsState(), patch),
      },
    })),
  patchDocs: (id, tabId, patch) =>
    set((s) => {
      const ws = s.byWorkspace[id];
      const docs = ws?.docs[tabId];
      if (!ws || !docs) return s;
      const next = { ...ws, docs: { ...ws.docs, [tabId]: apply(docs, patch) } };
      return { byWorkspace: { ...s.byWorkspace, [id]: next } };
    }),
  prune: (id) =>
    set((s) => {
      if (!s.byWorkspace[id]) return s;
      const next = { ...s.byWorkspace };
      delete next[id];
      return { byWorkspace: next };
    }),
}));

/** Open a name, or show the tab it already has. */
export function openName(s: EsState, target: string, view?: EsView): Partial<EsState> {
  const open = s.tabs.find((x) => x.kind === "name" && x.target === target);
  if (open) {
    return {
      activeId: open.id,
      ...(view ? { tabs: s.tabs.map((x) => (x === open ? { ...x, view } : x)) } : {}),
    };
  }
  const tab: EsTab = { id: "es-name-" + target, kind: "name", target, view: view ?? "docs" };
  return { tabs: [...s.tabs, tab], activeId: tab.id };
}

export function openCluster(s: EsState): Partial<EsState> {
  const id = "es-cluster";
  if (s.tabs.some((x) => x.id === id)) return { activeId: id };
  return { tabs: [...s.tabs, { id, kind: "cluster", view: "docs" }], activeId: id };
}

/** Close a tab and forget its data view. The home tab stays; closing the active
 *  one shows the one before. */
export function closeTab(s: EsState, id: string): Partial<EsState> {
  const at = s.tabs.findIndex((x) => x.id === id);
  if (id === HOME || at < 0) return {};
  const docs = { ...s.docs };
  delete docs[id];
  return {
    tabs: s.tabs.filter((x) => x.id !== id),
    docs,
    activeId: s.activeId === id ? s.tabs[at - 1]!.id : s.activeId,
  };
}

export const stageKey = (index: string, id: string) => index + "/" + id;

/** Add edits to a document. Setting a field back to what the document holds
 *  unstages it. */
export function stage(
  s: DocsState,
  doc: Omit<Staged, "changes">,
  changes: JsonObject,
  stored: (path: string) => Json | undefined,
): Partial<DocsState> {
  const key = stageKey(doc.index, doc.id);
  const same = (a: Json, b: Json | undefined) => JSON.stringify(a) === JSON.stringify(b ?? null);
  const before = s.staged[key];
  const merged = Object.fromEntries(
    Object.entries({ ...before?.changes, ...changes }).filter(([p, v]) => !same(v, stored(p))),
  );
  const staged = { ...s.staged };
  const failed = { ...s.failed };
  delete failed[key];
  if (Object.keys(merged).length) {
    // The first edit's version stays: it is what the user was looking at.
    staged[key] = { ...(before ?? doc), changes: merged };
  } else delete staged[key];
  return { staged, failed };
}
