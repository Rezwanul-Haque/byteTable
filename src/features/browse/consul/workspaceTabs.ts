// Per-workspace tab state for the Consul workspace, keyed by workspace id. The
// App renders only the ACTIVE workspace, so ConsulWorkspace unmounts on every
// workspace switch — local `useState` would be lost. Mirroring the other
// engine workspaces, the open tabs, the active tab, the datacenter and the
// open folder and key live here so they survive switching workspaces (and only
// drop when the workspace is closed).

import { create } from "zustand";

import type { StringKey } from "../../../shared/i18n";

export type CsTabKind =
  | "kv"
  | "dashboard"
  | "service"
  | "nodes"
  | "health"
  | "intentions"
  | "sessions"
  | "acl";

export interface CsTab {
  id: string;
  kind: CsTabKind;
  /** The service a `service` tab shows. */
  service?: string;
  /** What a `health` or `intentions` tab opens focused on. */
  focus?: string;
}

/** Key-value is the home tab: always there, always first, never closed. */
export const KV_TAB_ID = "cs-kv";

export const TAB_ICON: Record<CsTabKind, string> = {
  kv: "key",
  dashboard: "hub",
  service: "lan",
  nodes: "dns",
  health: "monitor_heart",
  intentions: "shield",
  sessions: "lock",
  acl: "badge",
};

/** Tab titles. A `service` tab is titled with its service's name instead. */
export const TAB_TITLE: Record<Exclude<CsTabKind, "service">, StringKey> = {
  kv: "consul.tab.kv",
  dashboard: "consul.tab.dashboard",
  nodes: "consul.tab.nodes",
  health: "consul.tab.health",
  intentions: "consul.tab.intentions",
  sessions: "consul.tab.sessions",
  acl: "consul.tab.acl",
};

export interface CsTabsState {
  /** The datacenter in view. "" until the agent's own is known. */
  dc: string;
  tabs: CsTab[];
  activeId: string;
  /** The open folder ("" is the top), with its trailing slash. */
  kvPath: string;
  /** The open key, or null when a folder is shown. */
  kvSel: string | null;
  /** Bumped when keys changed outside the key-value tab (the API console), so
   *  the tab and the tree read them again. */
  kvNonce: number;
}

export function initialCsTabs(): CsTabsState {
  return {
    dc: "",
    tabs: [{ id: KV_TAB_ID, kind: "kv" }],
    activeId: KV_TAB_ID,
    kvPath: "",
    kvSel: null,
    kvNonce: 0,
  };
}

interface Store {
  byWorkspace: Record<string, CsTabsState>;
  /** Seed a workspace's tab state once (no-op if it already exists). */
  ensure: (workspaceId: string) => void;
  /** Patch a workspace's tab state. */
  patch: (workspaceId: string, patch: Partial<CsTabsState>) => void;
  /** Drop a workspace's tab state (called when the workspace is closed). */
  prune: (workspaceId: string) => void;
}

export const useCsTabsStore = create<Store>((set) => ({
  byWorkspace: {},
  ensure: (id) =>
    set((s) =>
      s.byWorkspace[id] ? s : { byWorkspace: { ...s.byWorkspace, [id]: initialCsTabs() } },
    ),
  patch: (id, patch) =>
    set((s) => {
      const cur = s.byWorkspace[id] ?? initialCsTabs();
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

/**
 * The tabs after closing one, and the tab to show next. The home tab is never
 * closed. Closing the active tab moves to the one before it.
 */
export function closeCsTab(
  tabs: readonly CsTab[],
  activeId: string,
  id: string,
): { tabs: CsTab[]; activeId: string } {
  if (id === KV_TAB_ID) return { tabs: [...tabs], activeId };
  const idx = tabs.findIndex((t) => t.id === id);
  if (idx < 0) return { tabs: [...tabs], activeId };
  const next = tabs.filter((t) => t.id !== id);
  const fallback = next[Math.max(0, idx - 1)]?.id ?? KV_TAB_ID;
  return { tabs: next, activeId: id === activeId ? fallback : activeId };
}
