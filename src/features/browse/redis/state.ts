// Redis renderer slice's per-workspace UI store (M13). Separate from the
// workspaces store on purpose: REDIS_SPEC §11 keeps the relational and
// key-value renderers from importing each other. The shared workspaces store
// stays SQL-shaped (table/sql/map tabs); the Redis tab model + selected db
// live here, keyed by workspace id so they survive workspace switches exactly
// like the SQL tabs do (the workspaces store owns no Redis state, the App just
// routes `kind === "kv"` to the Redis workspace which reads this store).
//
// Tasks 3 (key viewers) and 4 (dashboard) fill the *content* of the tab kinds
// this store models; they consume `openKeyTab` / `openDashboardTab` +
// `setDbIndex` + the `bumpVersion` invalidation nonce.
//
// M14: the redis-cli console moved out of a tab kind into the shared docked
// console panel (`features/console/`). The `cli` tab kind + its per-tab state +
// `openCliTab`/`setCliState` are gone; Redis tab kinds are `{dashboard, key}`.

import { create } from "zustand";

import { useWorkspacesStore } from "../../workspaces/state";
import type { KeyType } from "./api";

/**
 * One rendered line of a redis-cli reply. `cls` is the CSS class that colors
 * the line exactly like redis-cli (`cli-status`/`cli-error`/`cli-int`/
 * `cli-bulk`/`cli-nil`/`cli-idx`); `text` is the already-formatted line. The
 * sole consumer is `helpers.formatReply` (the console panel renders these via
 * the structurally-identical `ConsoleReplyLine`).
 */
export interface CliLine {
  cls: string;
  text: string;
}

/**
 * One open Redis tab. Discriminated by `kind`; closed union so the content
 * router exhaustively switches.
 *
 * - **dashboard** — the keyspace dashboard. One per workspace, non-closable,
 *   the default tab (REDIS_SPEC §5).
 * - **key** — a single key's viewer, scoped to the db it was opened in (a key
 *   name is only unique within a db). `keyType` drives the leading type badge.
 */
export type RedisTab =
  | { id: string; kind: "dashboard"; closable: false }
  | { id: string; kind: "key"; db: number; key: string; keyType: KeyType }
  // The connected-clients list with kill actions (M26). Singleton, titled
  // "Clients".
  | { id: string; kind: "processes" }
  // The sketch-only brainstorm board, one per connection. Singleton; `name` is
  // the board's own, reported once it has loaded.
  | { id: string; kind: "board"; name?: string };

/** Per-workspace Redis UI state, preserved across workspace switches. */
export interface RedisWorkspaceState {
  /** Open tabs, left-to-right. Always starts with the non-closable dashboard. */
  tabs: RedisTab[];
  /** The focused tab id (always references a tab in `tabs`). */
  activeTabId: string;
  /** The selected logical db (0–15) the sidebar lists + tabs open against. */
  dbIndex: number;
  /**
   * Monotonic invalidation nonce. The sidebar + open tabs watch it; a write
   * (Tasks 3–4) or a manual "refresh keyspace" bumps it to force a re-scan /
   * re-fetch. Decouples refresh from a registered callback (the tabMeta seam
   * pattern), so any component can request a reload declaratively.
   */
  version: number;
  /**
   * Bumped whenever one of this store's own tabs is asked to show (opened,
   * re-focused, picked) — even the one already active, which leaves
   * `activeTabId` as it was. The workspace watches it to step off a hosted
   * tab (a notebook, the Change history) it shows over this store's tabs.
   */
  focused?: number;
}

/** `ws` with `id` focused (and `tabs`, when a tab was added). */
function focusTab(
  ws: RedisWorkspaceState,
  id: string,
  tabs: RedisTab[] = ws.tabs,
): RedisWorkspaceState {
  return { ...ws, tabs, activeTabId: id, focused: (ws.focused ?? 0) + 1 };
}

interface RedisBrowseState {
  /** Per-workspace Redis UI, keyed by workspace id. Sparse — populated lazily
   *  the first time a Redis workspace touches the store. */
  byWorkspace: Record<string, RedisWorkspaceState>;
  /**
   * Read a workspace's state, seeding the default (dashboard tab active, db at
   * `initialDb`) on first access. Pure read for render; the seed is written
   * lazily by the actions below, so a plain reader never mutates.
   */
  ensure: (workspaceId: string, initialDb: number) => RedisWorkspaceState;
  /** Switch the selected db and bump the version (re-scan). */
  setDbIndex: (workspaceId: string, initialDb: number, db: number) => void;
  /** Bump the version to force a sidebar re-scan / tab re-fetch. */
  bumpVersion: (workspaceId: string, initialDb: number) => void;
  /**
   * Open (or focus) a key tab for `db`+`key`. An already-open tab for the same
   * db+key is focused instead of duplicating (REDIS_SPEC §5). `keyType` sets
   * the tab's leading badge.
   */
  openKeyTab: (
    workspaceId: string,
    initialDb: number,
    db: number,
    key: string,
    keyType: KeyType,
  ) => void;
  /** Focus the (single) dashboard tab — it always exists. */
  openDashboardTab: (workspaceId: string, initialDb: number) => void;
  /** Open (or focus) the singleton Clients (processes) tab (M26). */
  openProcessesTab: (workspaceId: string, initialDb: number) => void;
  /** Open (or focus) the singleton brainstorm-board tab. */
  openBoardTab: (workspaceId: string, initialDb: number) => void;
  /** Record the board tab's name for its title (no-op when unchanged). */
  setBoardName: (workspaceId: string, initialDb: number, tabId: string, name: string) => void;
  /**
   * Close every key tab and bump the version (M36 — a cluster node switch).
   *
   * A key tab is bound to the key it opened, and in cluster mode a key lives on
   * exactly one shard: after attaching to a different node those tabs point at
   * keys the new node does not serve, so re-fetching them would only produce
   * `MOVED` errors. Dropping them is the honest outcome. The dashboard and the
   * clients tab survive — both are about "this node" and simply re-read.
   */
  dropKeyTabs: (workspaceId: string, initialDb: number) => void;
  /** Set the active tab (no-op if the id is unknown). */
  setActiveTab: (workspaceId: string, initialDb: number, tabId: string) => void;
  /**
   * Close a tab. The non-closable dashboard is never closed. The left (else
   * right) neighbour becomes active when the closed tab was active.
   */
  closeTab: (workspaceId: string, initialDb: number, tabId: string) => void;
  /** Drop a workspace's entry (workspace closed). */
  clear: (workspaceId: string) => void;
}

const DASHBOARD_ID = "redis-dashboard";

/** The default state a Redis workspace starts with: the dashboard tab only. */
function seed(initialDb: number): RedisWorkspaceState {
  return {
    tabs: [{ id: DASHBOARD_ID, kind: "dashboard", closable: false }],
    activeTabId: DASHBOARD_ID,
    dbIndex: initialDb,
    version: 0,
  };
}

/** A workspace-scoped unique tab id. */
function newTabId(kind: RedisTab["kind"]): string {
  return "rtab-" + kind + "-" + crypto.randomUUID();
}

export const useRedisBrowseStore = create<RedisBrowseState>((set, get) => {
  /** Get-or-seed a workspace's state without writing (for the actions below). */
  const current = (workspaceId: string, initialDb: number): RedisWorkspaceState =>
    get().byWorkspace[workspaceId] ?? seed(initialDb);

  /** Commit a workspace's next state. */
  const put = (workspaceId: string, next: RedisWorkspaceState) =>
    set((state) => ({ byWorkspace: { ...state.byWorkspace, [workspaceId]: next } }));

  return {
    byWorkspace: {},

    ensure: (workspaceId, initialDb) => current(workspaceId, initialDb),

    setDbIndex: (workspaceId, initialDb, db) => {
      const ws = current(workspaceId, initialDb);
      put(workspaceId, { ...ws, dbIndex: db, version: ws.version + 1 });
    },

    bumpVersion: (workspaceId, initialDb) => {
      const ws = current(workspaceId, initialDb);
      put(workspaceId, { ...ws, version: ws.version + 1 });
    },

    openKeyTab: (workspaceId, initialDb, db, key, keyType) => {
      const ws = current(workspaceId, initialDb);
      const existing = ws.tabs.find((t) => t.kind === "key" && t.db === db && t.key === key);
      if (existing) {
        put(workspaceId, focusTab(ws, existing.id));
        return;
      }
      const tab: RedisTab = { id: newTabId("key"), kind: "key", db, key, keyType };
      put(workspaceId, focusTab(ws, tab.id, [...ws.tabs, tab]));
    },

    openDashboardTab: (workspaceId, initialDb) => {
      const ws = current(workspaceId, initialDb);
      const dash = ws.tabs.find((t) => t.kind === "dashboard");
      if (dash) put(workspaceId, focusTab(ws, dash.id));
    },

    openProcessesTab: (workspaceId, initialDb) => {
      const ws = current(workspaceId, initialDb);
      const existing = ws.tabs.find((t) => t.kind === "processes");
      if (existing) {
        put(workspaceId, focusTab(ws, existing.id));
        return;
      }
      const tab: RedisTab = { id: newTabId("processes"), kind: "processes" };
      put(workspaceId, focusTab(ws, tab.id, [...ws.tabs, tab]));
    },

    openBoardTab: (workspaceId, initialDb) => {
      const ws = current(workspaceId, initialDb);
      const existing = ws.tabs.find((t) => t.kind === "board");
      if (existing) {
        put(workspaceId, focusTab(ws, existing.id));
        return;
      }
      const tab: RedisTab = { id: newTabId("board"), kind: "board" };
      put(workspaceId, focusTab(ws, tab.id, [...ws.tabs, tab]));
    },

    setBoardName: (workspaceId, initialDb, tabId, name) => {
      const ws = current(workspaceId, initialDb);
      const tab = ws.tabs.find((t) => t.id === tabId);
      // Same state when unchanged: the board reports its name from an effect.
      if (!tab || tab.kind !== "board" || tab.name === name) return;
      put(workspaceId, {
        ...ws,
        tabs: ws.tabs.map((t) => (t.id === tabId ? { ...t, name } : t)),
      });
    },

    dropKeyTabs: (workspaceId, initialDb) => {
      const ws = current(workspaceId, initialDb);
      const tabs = ws.tabs.filter((t) => t.kind !== "key");
      const activeTabId = tabs.some((t) => t.id === ws.activeTabId)
        ? ws.activeTabId
        : (tabs[0]?.id ?? DASHBOARD_ID);
      put(workspaceId, { ...ws, tabs, activeTabId, version: ws.version + 1 });
    },

    setActiveTab: (workspaceId, initialDb, tabId) => {
      const ws = current(workspaceId, initialDb);
      if (ws.tabs.some((t) => t.id === tabId)) put(workspaceId, focusTab(ws, tabId));
    },

    closeTab: (workspaceId, initialDb, tabId) => {
      const ws = current(workspaceId, initialDb);
      const idx = ws.tabs.findIndex((t) => t.id === tabId);
      if (idx === -1) return;
      const target = ws.tabs[idx];
      // The dashboard is non-closable (REDIS_SPEC §5).
      if (target?.kind === "dashboard") return;
      const tabs = ws.tabs.filter((t) => t.id !== tabId);
      const activeTabId =
        ws.activeTabId === tabId
          ? (tabs[Math.max(0, idx - 1)]?.id ?? DASHBOARD_ID)
          : ws.activeTabId;
      put(workspaceId, { ...ws, tabs, activeTabId });
    },

    clear: (workspaceId) => {
      set((state) => {
        if (!(workspaceId in state.byWorkspace)) return state;
        const byWorkspace = { ...state.byWorkspace };
        delete byWorkspace[workspaceId];
        return { byWorkspace };
      });
    },
  };
});

// Prune a workspace's Redis UI when it closes. Rather than have the SQL
// workspaces store reach into this slice (it must not — REDIS_SPEC §11), this
// slice subscribes to the workspaces store and drops entries for ids that no
// longer exist — the same one-way prune the SQL "Query N" counters use. Cheap
// (workspace count is tiny) and keeps both stores' actions pure.
useWorkspacesStore.subscribe((state) => {
  const store = useRedisBrowseStore.getState();
  const ids = Object.keys(store.byWorkspace);
  if (ids.length === 0) return;
  const live = new Set(state.workspaces.map((ws) => ws.id));
  for (const id of ids) {
    if (!live.has(id)) store.clear(id);
  }
});
