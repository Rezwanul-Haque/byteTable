// Whether each NoSQL workspace's run-history drawer is open, keyed by
// workspace id. Shared by the drawer and its tab-bar button (which lights while
// the drawer is up), which sit in different parts of each workspace's tree.

import { create } from "zustand";

interface HistoryDrawerState {
  open: Record<string, boolean>;
  toggle: (workspaceId: string) => void;
  close: (workspaceId: string) => void;
}

export const useHistoryDrawerStore = create<HistoryDrawerState>((set) => ({
  open: {},
  toggle: (id) => set((s) => ({ open: { ...s.open, [id]: !s.open[id] } })),
  close: (id) => set((s) => (s.open[id] ? { open: { ...s.open, [id]: false } } : s)),
}));
