// Per-workspace tab state for the DynamoDB workspace (M17), keyed by workspace
// id. The App renders only the ACTIVE workspace, so DynamoWorkspace unmounts on
// every workspace switch — local `useState` tabs would be lost (the SQL shell
// keeps its tabs in the workspaces store). Persist them here so open tabs + the
// active tab survive switching workspaces and only drop when the workspace is
// closed.

import { create } from "zustand";

import type { DynamoQueryPayload } from "./history";

export interface DynamoWorkspaceTab {
  id: string;
  kind: "dashboard" | "table" | "map" | "query" | "board";
  title: string;
  /** A board tab's own name, reported once the board has loaded. */
  name?: string;
  table?: string;
  mode?: "scan" | "query" | "structure";
  /** A Query tab opened from the run history: the table it ran on and the bar
   *  inputs to refill. Applied only while `table` is still that table. */
  seed?: DynamoQueryPayload;
}

/**
 * Titles for the whole strip, in tab order. "Open in new tab" puts the same
 * table on the strip twice, which would render two identical titles; repeats are
 * numbered (`ShopApp`, `ShopApp (2)`) and anything unique is left untouched.
 * Mirrors the SQL shell's `tabLabels`.
 *
 * The store keeps canonical (English) titles; `translate` maps each to the
 * active locale at render time, and the dedupe counts run on the TRANSLATED
 * titles so two tables translating to the same label still get numbered.
 */
export function dynamoTabTitles(
  tabs: DynamoWorkspaceTab[],
  translate: (tab: DynamoWorkspaceTab) => string = (tab) => tab.title,
): string[] {
  const seen = new Map<string, number>();
  return tabs.map((tab) => {
    const title = translate(tab);
    const nth = (seen.get(title) ?? 0) + 1;
    seen.set(title, nth);
    return nth > 1 ? title + " (" + nth + ")" : title;
  });
}

export interface DynamoTabsState {
  tabs: DynamoWorkspaceTab[];
  activeId: string;
}

function initialState(): DynamoTabsState {
  return {
    tabs: [{ id: "ddb-dash", kind: "dashboard", title: "Dashboard" }],
    activeId: "ddb-dash",
  };
}

interface Store {
  byWorkspace: Record<string, DynamoTabsState>;
  ensure: (workspaceId: string) => void;
  patch: (workspaceId: string, patch: Partial<DynamoTabsState>) => void;
  /** Drop a workspace's tab state (called when the workspace is closed). */
  prune: (workspaceId: string) => void;
}

export const useDynamoTabsStore = create<Store>((set) => ({
  byWorkspace: {},
  ensure: (id) =>
    set((s) =>
      s.byWorkspace[id] ? s : { byWorkspace: { ...s.byWorkspace, [id]: initialState() } },
    ),
  patch: (id, patch) =>
    set((s) => {
      const cur = s.byWorkspace[id] ?? initialState();
      return { byWorkspace: { ...s.byWorkspace, [id]: { ...cur, ...patch } } };
    }),
  prune: (id) =>
    set((s) => {
      if (!s.byWorkspace[id]) return s;
      const next = { ...s.byWorkspace };
      delete next[id];
      return { byWorkspace: next };
    }),
}));
