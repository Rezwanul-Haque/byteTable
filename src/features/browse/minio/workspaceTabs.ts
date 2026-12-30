// Per-workspace state for the MinIO workspace, keyed by workspace id. The App
// renders only the ACTIVE workspace, so what must survive a switch (the open
// tabs, the open bucket and folder, which buckets refused a write) lives here.

import { create } from "zustand";

import type { RestoreSpeed } from "./api";

export type MnTabKind = "objects" | "bucket" | "usage";

export interface MnTab {
  id: string;
  kind: MnTabKind;
  /** The bucket a `bucket` (settings) tab is about. */
  bucket?: string;
}

/** Objects is the home tab: always there, always first, never closed. */
export const OBJECTS_TAB_ID = "mn-objects";

export const TAB_ICON: Record<MnTabKind, string> = {
  objects: "inventory_2",
  bucket: "tune",
  usage: "donut_small",
};

export interface MnState {
  tabs: MnTab[];
  activeId: string;
  bucket: string | null;
  /** The open folder with its trailing slash; "" is the top of the bucket. */
  folder: string;
  /** The open object's key. */
  sel: string | null;
  transfersOpen: boolean;
  /** Bumped per bucket when ByteTable changed it, so views read it again. */
  revs: Record<string, number>;
  /** Buckets where this key was refused a write, with what the server said. */
  denied: Record<string, string>;
  /** Restores asked for in this session, by "bucket/key": S3 says neither when
   *  one was asked nor how fast it goes. */
  restores: Record<string, { at: number; speed: RestoreSpeed }>;
}

export function initialMnState(): MnState {
  return {
    tabs: [{ id: OBJECTS_TAB_ID, kind: "objects" }],
    activeId: OBJECTS_TAB_ID,
    bucket: null,
    folder: "",
    sel: null,
    transfersOpen: false,
    revs: {},
    denied: {},
    restores: {},
  };
}

interface Store {
  byWorkspace: Record<string, MnState>;
  ensure: (workspaceId: string) => void;
  patch: (
    workspaceId: string,
    patch: Partial<MnState> | ((s: MnState) => Partial<MnState>),
  ) => void;
  prune: (workspaceId: string) => void;
}

export const useMnStore = create<Store>((set) => ({
  byWorkspace: {},
  ensure: (id) =>
    set((s) =>
      s.byWorkspace[id] ? s : { byWorkspace: { ...s.byWorkspace, [id]: initialMnState() } },
    ),
  patch: (id, patch) =>
    set((s) => {
      const cur = s.byWorkspace[id] ?? initialMnState();
      const next = typeof patch === "function" ? patch(cur) : patch;
      return { byWorkspace: { ...s.byWorkspace, [id]: { ...cur, ...next } } };
    }),
  prune: (id) =>
    set((s) => {
      if (!s.byWorkspace[id]) return s;
      const next = { ...s.byWorkspace };
      delete next[id];
      return { byWorkspace: next };
    }),
}));

/** Open a tab, or show the one already open for the same thing. */
export function openMnTab(s: MnState, kind: MnTabKind, bucket?: string): Partial<MnState> {
  const open = s.tabs.find((t) => t.kind === kind && t.bucket === bucket);
  if (open) return { activeId: open.id };
  const tab: MnTab = {
    id: "mn-" + kind + (bucket ? "-" + bucket : ""),
    kind,
    ...(bucket ? { bucket } : {}),
  };
  return { tabs: [...s.tabs, tab], activeId: tab.id };
}

/** Close a tab. The home tab stays; closing the active one shows the one before. */
export function closeMnTab(s: MnState, id: string): Partial<MnState> {
  const at = s.tabs.findIndex((t) => t.id === id);
  if (id === OBJECTS_TAB_ID || at < 0) return {};
  const tabs = s.tabs.filter((t) => t.id !== id);
  return {
    tabs,
    activeId: s.activeId === id ? (tabs[at - 1]?.id ?? OBJECTS_TAB_ID) : s.activeId,
  };
}

/** Everything that was about a bucket that is gone. */
export function forgetBucket(s: MnState, bucket: string, next: string | null): Partial<MnState> {
  const settings = s.tabs.find((t) => t.kind === "bucket" && t.bucket === bucket);
  return {
    ...(settings ? closeMnTab(s, settings.id) : {}),
    ...(s.bucket === bucket ? { bucket: next, folder: "", sel: null } : {}),
  };
}
