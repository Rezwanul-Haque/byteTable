// Agent access runtime (ADR-0055): the stored level per connection and the
// activity log, as the app last read them.
//
// Both live in files another process also uses (the `bytetable mcp` server),
// so this store is a cache with explicit refreshes, not a source of truth:
// `loadLevels` after anything that may have changed a level, `loadActivity`
// on a timer while an activity view is open.

import { create } from "zustand";

import {
  agentActivity,
  agentActivityClear,
  agentLevels,
  agentLevelSet,
  agentPending,
  type ActivityEntry,
  type Level,
  type PendingChange,
} from "./api";

interface AgentAccessState {
  /** Stored levels by connection id; a missing id is Off. */
  levels: Record<string, Level>;
  /** Newest first. `null` until the first read settles. */
  entries: ActivityEntry[] | null;
  loadLevels: () => Promise<void>;
  /** Store a level, then re-read. Rejections bubble to the caller. */
  setLevel: (connectionId: string, level: Level) => Promise<void>;
  loadActivity: () => Promise<void>;
  /** Forget one connection's activity, or all of it for `null`. */
  clearActivity: (connectionId: string | null) => Promise<void>;
  /** What the app-wide activity dialog shows, if it is open: one connection's
   *  calls, or every call for a `null` id. */
  viewing: { connectionId: string | null } | null;
  openActivity: (connectionId: string | null) => void;
  closeActivity: () => void;
  /** Changes agents proposed that wait for an answer, oldest first. */
  pending: PendingChange[];
  /** Requests whose dialog the user closed without answering. They stay
   *  pending; the status chip brings them back. */
  setAside: readonly string[];
  loadPending: () => Promise<void>;
  /** Close the dialog for one request without answering it. */
  setAsideRequest: (id: string) => void;
  /** Show every waiting request again. */
  showPending: () => void;
}

export const useAgentAccessStore = create<AgentAccessState>((set, get) => ({
  levels: {},
  entries: null,
  loadLevels: async () => {
    try {
      set({ levels: await agentLevels() });
    } catch {
      // No backend (plain browser dev, the landing demo): nothing is shared.
      set({ levels: {} });
    }
  },
  setLevel: async (connectionId, level) => {
    await agentLevelSet(connectionId, level);
    await get().loadLevels();
  },
  loadActivity: async () => {
    try {
      const next = await agentActivity();
      // Polled every few seconds: keep the same array when nothing changed so
      // subscribers do not re-render for an identical log.
      const prev = get().entries;
      if (prev && prev.length === next.length && prev[0]?.id === next[0]?.id) return;
      set({ entries: next });
    } catch {
      if (get().entries === null) set({ entries: [] });
    }
  },
  clearActivity: async (connectionId) => {
    await agentActivityClear(connectionId);
    set({ entries: null });
    await get().loadActivity();
  },
  viewing: null,
  openActivity: (connectionId) => set({ viewing: { connectionId } }),
  closeActivity: () => set({ viewing: null }),
  pending: [],
  setAside: [],
  loadPending: async () => {
    let next: PendingChange[];
    try {
      next = await agentPending();
    } catch {
      next = [];
    }
    const prev = get().pending;
    const same = prev.length === next.length && prev.every((p, i) => p.id === next[i]!.id);
    if (same) return;
    // Forget set-aside ids that are no longer waiting.
    const waiting = new Set(next.map((p) => p.id));
    set({ pending: next, setAside: get().setAside.filter((id) => waiting.has(id)) });
  },
  setAsideRequest: (id) => {
    if (!get().setAside.includes(id)) set({ setAside: [...get().setAside, id] });
  },
  showPending: () => set({ setAside: [] }),
}));
