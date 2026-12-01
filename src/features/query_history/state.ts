// Which right-hand drawer each NoSQL workspace has open — query history, saved
// queries or the snippet library — keyed by workspace id. They share one slot,
// as in the SQL workspace: opening one closes the other. Shared by the drawers
// and their tab-bar buttons (which light while theirs is open), which sit in
// different parts of each workspace's tree.

import { create } from "zustand";

export type QueryPanel = "history" | "saved" | "snippets";

interface QueryPanelState {
  open: Record<string, QueryPanel | null>;
  /** Open `panel`, or close it when it is the one already open. */
  toggle: (workspaceId: string, panel: QueryPanel) => void;
  close: (workspaceId: string) => void;
}

export const useQueryPanelStore = create<QueryPanelState>((set) => ({
  open: {},
  toggle: (id, panel) =>
    set((s) => ({ open: { ...s.open, [id]: s.open[id] === panel ? null : panel } })),
  close: (id) => set((s) => (s.open[id] ? { open: { ...s.open, [id]: null } } : s)),
}));
