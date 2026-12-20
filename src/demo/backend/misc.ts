// App-level commands the renderer calls regardless of which database is open:
// settings mirror, window/tray bookkeeping, and the background reads that feed
// empty panels. Each returns what a fresh desktop install would, so nothing the
// renderer does on its own (without a click) ever surfaces as "desktop only".

import { defaultPreferences } from "../../features/preferences/api";
import { DEFAULTS, type Settings } from "../../features/settings/api";
import type { SavedQuery } from "../../features/saved_queries/api";
import type { Snippet } from "../../features/snippets/api";
import { shell } from "../bridge";
import { latestRelease } from "../release";
import { historyHandlers } from "./history";
import { scheduleHandlers } from "./schedules";
import type { HandlerTable } from "./types";

// The demo's default theme and accent, also when localStorage is unavailable
// (see defaultTheme.ts, which seeds them there on a first visit).
let settings: Settings = { ...DEFAULTS, theme: "liquidGlass", accent: "#2dd4a7" };

// A few saved queries, kept for the visit (saves and deletes work): one
// global, the others scoped to a demo connection.
let savedQueries: SavedQuery[] = [
  {
    id: "demo-sq-1",
    name: "Rows per table",
    sql: "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name;",
    savedAt: Date.UTC(2026, 10, 4),
    connectionId: null,
  },
  {
    id: "demo-sq-2",
    name: "Revenue by country",
    sql: "SELECT u.country, ROUND(SUM(o.total), 2) AS revenue\nFROM orders o\nJOIN users u ON u.id = o.user_id\nGROUP BY u.country\nORDER BY revenue DESC;",
    savedAt: Date.UTC(2026, 10, 12),
    connectionId: "demo-byteshop",
  },
  {
    id: "demo-sq-3",
    name: "Open invoices",
    sql: "SELECT number, amount, due_at\nFROM invoices\nWHERE status = 'open'\nORDER BY due_at;",
    savedAt: Date.UTC(2026, 10, 20),
    connectionId: "demo-billing",
  },
];

// A starter snippet library, kept for the visit (saves and deletes work).
let snippets: Snippet[] = [
  {
    id: "demo-snip-1",
    name: "Revenue by month",
    abbreviation: "revm",
    body: "SELECT strftime('%Y-%m', created_at) AS month, SUM(total) AS revenue\nFROM ${1:orders}\nGROUP BY month\nORDER BY month;",
    savedAt: Date.UTC(2026, 10, 2),
  },
  {
    id: "demo-snip-2",
    name: "Top N by column",
    abbreviation: "topn",
    body: "SELECT *\nFROM ${1:table}\nORDER BY ${2:column} DESC\nLIMIT ${3:10};",
    savedAt: Date.UTC(2026, 10, 9),
  },
  {
    id: "demo-snip-3",
    name: "Find duplicates",
    abbreviation: "dupes",
    body: "SELECT ${2:column}, COUNT(*) AS n\nFROM ${1:table}\nGROUP BY ${2:column}\nHAVING COUNT(*) > 1;",
    savedAt: Date.UTC(2026, 10, 16),
  },
];

// Agent access (ADR-0055): the demo has no MCP server, so no agent ever calls
// in. Levels are kept in memory so the dropdowns behave; the log stays empty.
// Stubbed (rather than left to the "needs the desktop app" notice) because the
// status bar reads the levels on every workspace open.
let agentLevels: Record<string, string> = {};

export const miscHandlers: HandlerTable = {
  agent_levels: () => agentLevels,
  agent_level_set: (a) => {
    const id = a.connectionId as string;
    const next = { ...agentLevels };
    if (a.level === "off") delete next[id];
    else next[id] = a.level as string;
    agentLevels = next;
  },
  agent_activity: () => [],
  agent_activity_clear: () => undefined,
  agent_server_path: () => "/Applications/ByteTable.app/Contents/MacOS/bytetable",
  // No agent can reach the demo, so nothing ever waits for approval.
  agent_pending: () => [],
  saved_query_list: () => savedQueries,
  saved_query_save: (a) => {
    const q = a.query as SavedQuery;
    const saved: SavedQuery = {
      ...q,
      id: q.id || `demo-sq-${Date.now()}`,
      savedAt: q.savedAt || Date.now(),
    };
    savedQueries = [...savedQueries.filter((x) => x.id !== saved.id), saved];
    return saved;
  },
  saved_query_delete: (a) => {
    savedQueries = savedQueries.filter((x) => x.id !== a.id);
  },
  snippet_list: () => snippets,
  snippet_save: (a) => {
    const p = a.snippet as Partial<Snippet> & { name: string; body: string };
    const saved: Snippet = {
      id: p.id || `demo-snip-${Date.now()}`,
      name: p.name,
      abbreviation: p.abbreviation ?? null,
      body: p.body,
      engine: p.engine ?? null,
      savedAt: Date.now(),
    };
    snippets = [...snippets.filter((x) => x.id !== saved.id), saved];
    return saved;
  },
  snippet_delete: (a) => {
    snippets = snippets.filter((x) => x.id !== a.id);
  },
  // The renderer's localStorage copy is the source of truth; this is only the
  // fallback mirror, so an in-memory copy is enough.
  settings_load: () => settings,
  settings_save: (a) => {
    settings = a.settings as Settings;
  },
  prefs_get: () => defaultPreferences,
  prefs_set: () => undefined,

  // Native window / tray / OS integration: nothing to drive in a browser tab.
  app_set_unsaved: () => undefined,
  set_mac_chrome: () => undefined,
  // The shell's tray renders what the app pushes here, like the Rust tray.
  tray_update: (a) => shell()?.setTrayState({ items: a.workspaces, labels: a.labels }),
  file_open_take_pending: () => [],

  // Process stats for the status bar: a plausible, gently moving sample.
  app_metrics_read: () => ({
    cpuPercentOfCore: 2 + Math.random() * 4,
    cpuCoreCount: navigator.hardwareConcurrency || 8,
    memoryRssBytes: 182_000_000 + Math.round(Math.random() * 6_000_000),
    processCount: 3,
    webviewAttributed: true,
  }),

  // Libraries that start empty on a fresh install. Saving into them is a
  // desktop feature (they persist to disk).

  // Change history: a seeded in-memory log (history.ts).
  ...historyHandlers,

  // About → What's new: the latest GitHub release (see release.ts).
  release_latest: () => latestRelease(),

  // Schema-map layouts persist to disk on desktop; here every map starts from
  // its automatic layout and drags last until reload.
  map_layout_get: () => null,
  map_layout_save: () => undefined,

  // Scheduled queries and checks: a seeded in-memory store (schedules.ts).
  ...scheduleHandlers,
};
