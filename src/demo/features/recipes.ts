// "Show me": each recipe opens (or focuses) the right demo connection the way
// the desktop tray does, waits for its workspace, then drives the real app
// through its own store actions or keyboard shortcuts. The app runs in the
// window's iframe; recipes reach it only through its bridge (`__demoApp`):
// the workspaces/settings stores (their public state.ts contract), native
// events, and the shortcuts a user could press.

import type { Settings } from "../../features/settings/api";
import { CONN_ID } from "../backend/types";
import { appBridge, appFrame, type AppBridge } from "../bridge";
import { setWindowState } from "../windowState";
import { COPY_RECIPES } from "./recipesCopy";
import { HISTORY_RECIPES } from "./recipesHistory";
import { TABLE_RECIPES } from "./recipesTable";

type ConnKey = keyof typeof CONN_ID;

const WAIT_MS = 10_000;
let app: AppBridge;
const store = (): ReturnType<AppBridge["workspaces"]["getState"]> => app.workspaces.getState();

/** Resolve once `probe` returns a value, polling; reject after `ms`. */
function waitFor<T>(probe: () => T | null | undefined, ms = WAIT_MS): Promise<T> {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const tick = () => {
      const value = probe();
      if (value) return resolve(value);
      if (performance.now() - started > ms) return reject(new Error("timed out"));
      window.setTimeout(tick, 80);
    };
    tick();
  });
}

/** Bring the ByteTable window up and make `key`'s workspace the active one. */
async function open(key: ConnKey): Promise<void> {
  setWindowState({ mode: "open" });
  // The window's iframe mounts on first open; wait for the app inside it.
  app = await waitFor(appBridge);
  const id = CONN_ID[key];
  const find = () => store().workspaces.find((w) => w.saved.id === id && !w.parentId);
  const existing = find();
  if (existing) {
    store().setActive(existing.id);
    return;
  }
  // The app's tray bridge only listens once it has mounted; wait for that.
  await waitFor(() => app.hasListener("tray://select-workspace"));
  app.emitFromNative("tray://select-workspace", id);
  const ws = await waitFor(find);
  store().setActive(ws.id);
}

/** Bring the app up without opening a connection (for app-level dialogs). */
async function ready(): Promise<void> {
  setWindowState({ mode: "open" });
  app = await waitFor(appBridge);
  // The app's command and tray listeners register in the same mount.
  await waitFor(() => app.hasListener("tray://select-workspace"));
}

/**
 * File → New Connection: the engine picker with all sixteen engines, and the TLS /
 * SSH / paste-a-URL controls. Test and Save are desktop-only in the demo.
 * Shared by the four recipes above, so moving between them keeps the dialog.
 */
async function openNewConnection(): Promise<void> {
  await ready();
  app.command("new-connection");
}

/** The connect screen (saved connections, folders, search). */
async function showConnectScreen(): Promise<void> {
  await open("sqlite");
  store().startAdding();
}

/** The app with no dialog left open. One Escape closes one, and they stack. */
async function clear(): Promise<void> {
  await ready();
  for (let i = 0; i < 4 && app.hasOverlay(); i++) {
    app.dismissOverlays();
    await new Promise((r) => setTimeout(r, 120));
  }
}

/** One of the demo's databases, brought to the front (the engines menu). */
async function openSample(key: ConnKey): Promise<void> {
  await clear();
  await open(key);
}

/** A sample CSV as its own workspace, through the app's Open data file sheet. */
async function openSampleCsv(): Promise<void> {
  await clear();
  const opened = () => store().workspaces.find((w) => w.file);
  const existing = opened();
  if (existing) return store().setActive(existing.id);
  await openNewConnection();
  // The CSV tile sits on the picker's second page; its click opens the sheet.
  await waitFor(() => app.has(".engine-picker"));
  app.click('.eng-pg-arrow[aria-label="More engines"]:not([disabled])');
  await waitFor(() => app.click('.engine-choice[data-engine="csv"]'));
  await waitFor(() => app.click(".csvo-sample"));
  await waitFor(() => app.click(".csvo-sheet .btn-filled:not([disabled])|Open viewer"));
  const ws = await waitFor(opened);
  await clear();
  store().setActive(ws.id);
}

/** ByteShop's brainstorm board (shared by the board and its rail). */
async function openBoard(): Promise<void> {
  await open("sqlite");
  store().openBoardTab(SHOP);
}

/** Catalog (MongoDB) with its analytics database open as a sub-workspace. */
async function openAnalytics(): Promise<void> {
  await open("mongo");
  const parent = store().activeWorkspaceId;
  if (parent) store().openSchemaWorkspace(parent, "analytics");
}

const FAILING_SCRIPT = [
  "SELECT COUNT(*) AS users FROM users;",
  "SELECT * FROM customer_orders;",
  "SELECT COUNT(*) AS orders FROM orders;",
].join("\n");

/** ByteShop with the app's example notebook open (File ▸ Example notebook). */
async function openExampleNotebook(): Promise<void> {
  await open("sqlite");
  app.command("example-notebook");
  await waitFor(() => app.has(".nb-cell"));
}

/** ByteShop: revenue by country, a join + filter + group + order query. */
async function openRevenueQuery(): Promise<void> {
  await open("sqlite");
  store().openSqlTabWith(
    "-- Press ⌘↩ to run, or try Explain / Debug above\nSELECT u.country, COUNT(*) AS orders, ROUND(SUM(o.total), 2) AS revenue\nFROM orders o\nJOIN users u ON u.id = o.user_id\nWHERE o.status <> 'cancelled'\nGROUP BY u.country\nORDER BY revenue DESC;",
    null,
    "Revenue by country",
  );
}

/**
 * Run the open SQL tab (the app's own `run` command, what ⌘↩ sends) and move
 * the ring to the results once they arrive; false if none came.
 */
async function runAndRingResults(): Promise<boolean> {
  app.command("run");
  const ok = await waitFor(() => app.has(".sql-results .sql-result-bar"), 4000).catch(() => false);
  if (ok) void app.spotlight(".sql-results");
  return ok;
}

/** Press a shortcut the way a user would, with focus in the app window. */
function press(code: string, key: string, mods: { shift?: boolean } = {}): void {
  window.setTimeout(() => {
    appFrame()?.focus();
    app.press(code, key, mods.shift ?? false);
  }, 60);
}

/**
 * A Show me: `run` drives the app; `ring` is the selector of what it's about,
 * which gets the ring light once it has run.
 */
export interface Recipe {
  ring: string;
  run: () => Promise<void>;
  /** Reverse an app-wide change `run` made (tabs/dialogs are undone for all). */
  undo?: () => void;
  /**
   * Act on the ringed control once the visitor has seen it (AFTER_MS into
   * the ring), e.g. click the button the feature is about.
   */
  after?: () => void | Promise<void>;
}

const SHOP = "main";
const BILLING = "billing";

// ---------------------------------------------------------------------------
// The AI assistant: the real drawer, Settings pane and lock card over the
// demo's simulated model (backend/assistant.ts). It is off by default, so each
// recipe switches it on for its connection and `undo` puts the visitor's
// assistant settings back.
// ---------------------------------------------------------------------------

type AiSaved = Pick<Settings, "aiEnabledFor" | "aiAllowed">;
let aiSaved: AiSaved | null = null;

/** Remember the assistant settings a recipe is about to change (once). */
function aiRemember(): void {
  const s = app.settings.getState().settings;
  aiSaved ??= { aiEnabledFor: s.aiEnabledFor, aiAllowed: s.aiAllowed };
}

/** Switch the assistant on for `key`'s connection, as Settings → AI does. */
function aiOn(key: ConnKey): void {
  aiRemember();
  const st = app.settings.getState();
  st.setSetting("aiEnabledFor", { ...st.settings.aiEnabledFor, [CONN_ID[key]]: true });
}

/** Put the assistant settings back the way the visitor had them. */
function aiRestore(): void {
  if (!aiSaved) return;
  const st = app.settings.getState();
  st.setSetting("aiEnabledFor", aiSaved.aiEnabledFor);
  st.setSetting("aiAllowed", aiSaved.aiAllowed);
  aiSaved = null;
}

const activeWs = () => store().workspaces.find((w) => w.id === store().activeWorkspaceId);

const AI_INPUT = ".ai-panel.open .ai-ask-input";
const AI_LAST = ".ai-panel.open .ai-thread > .ai-msg.ai:last-child";

/**
 * `key`'s workspace with the assistant on, a query tab holding `sql`, and its
 * drawer open on a fresh chat. Resolves once the drawer can take a message
 * (or shows its lock card, for a locked workspace).
 */
async function openAiDrawer(key: ConnKey, sql: string, title: string): Promise<void> {
  await open(key);
  aiOn(key);
  store().openSqlTabWith(sql, null, title);
  const ws = activeWs();
  const tabId = ws?.ui.activeTabId;
  if (!ws || !tabId) return;
  app.assistant.getState().newSession(ws.id);
  app.assistant.getState().setOpen(tabId, true);
  await waitFor(() => app.has(AI_INPUT) || app.has(".ai-panel.open .ai-lock"), 4000).catch(
    () => undefined,
  );
}

/** The active workspace's current chat. */
function aiThread() {
  const ws = activeWs();
  const a = app.assistant.getState();
  return a.thread((ws && a.sessions[ws.id]?.active) || null);
}

/** Type into a field a character at a time, the way a visitor would. */
async function typeSlowly(target: string, text: string, from = ""): Promise<void> {
  for (let i = from.length + 1; i <= text.length; i++) {
    app.type(target, text.slice(0, i));
    await sleep(text[i - 1] === " " ? 45 : 28);
  }
}

/** Send what the review card holds, and wait for the answer to finish. */
async function aiSendPending(): Promise<boolean> {
  const before = aiThread().msgs.length;
  if (!(await waitFor(() => app.has(".ai-panel.open .ai-pending"), 4000).catch(() => false))) {
    return false;
  }
  await sleep(500);
  app.click(".ai-panel.open .ai-pending .btn-filled");
  return waitFor(() => {
    const t = aiThread();
    return t.msgs.length > before && !t.streaming;
  }, 15_000).catch(() => false);
}

/** Type a message in the drawer, send it, and send its review. */
async function aiAsk(text: string): Promise<boolean> {
  await typeSlowly(AI_INPUT, text);
  await sleep(250);
  app.key(AI_INPUT, "Enter");
  return aiSendPending();
}

const FIX_SQL = [
  "-- Run it: one column name is wrong, so it fails",
  "SELECT u.name, u.email, o.total",
  "FROM orders o",
  "JOIN users u ON u.id = o.user_id",
  "WHERE o.state = 'pending'",
  "ORDER BY o.total DESC;",
].join("\n");

const REVENUE_SQL =
  "SELECT u.country, COUNT(*) AS orders, ROUND(SUM(o.total), 2) AS revenue\nFROM orders o\nJOIN users u ON u.id = o.user_id\nWHERE o.status <> 'cancelled'\nGROUP BY u.country\nORDER BY revenue DESC;";

export const RECIPES: Record<string, Recipe> = {
  // The engine picker, then its second page with the rest of the engines.
  newConnection: {
    ring: ".eng-pg-track",
    run: openNewConnection,
    after: async () => {
      // A replay keeps the dialog, so it may still be on the last page.
      if (app.click('.eng-pg-arrow[aria-label="Previous engines"]:not([disabled])')) {
        await sleep(900);
      }
      const next = '.eng-pg-arrow[aria-label="More engines"]:not([disabled])';
      if (!app.has(next)) return;
      void app.spotlight(next);
      await sleep(1000);
      app.click(next);
      // The pages slide: ring them once they have settled.
      await sleep(700);
      void app.spotlight(".eng-pg-track");
    },
  },
  // The picker's search: by name, then by kind of store.
  engineSearch: {
    ring: ".eng-pg-head",
    run: async () => {
      await openNewConnection();
      const button = '.eng-pg-arrow[aria-label="Search engines"]';
      await waitFor(() => app.has(button));
      app.click(button);
      await waitFor(() => app.has(".eng-pg-search input"), 2000).catch(() => false);
    },
    after: async () => {
      for (const query of ["mongo", "key-value"]) {
        for (let i = 1; i <= query.length; i++) {
          if (!app.type(".eng-pg-search input", query.slice(0, i))) return;
          await sleep(90);
        }
        await sleep(250);
        void app.spotlight(".eng-pg-track");
        await sleep(1700);
      }
    },
  },
  newConnectionTls: {
    ring: '.modal .form-field:has([aria-label="TLS mode"])',
    run: openNewConnection,
  },
  newConnectionSsh: {
    ring: ".modal .modal-tab|SSH tunnel",
    run: openNewConnection,
  },
  // DynamoDB picked in New connection: the AWS / Local endpoint switch, then
  // region and credentials (profile or static keys).
  newConnectionDynamo: {
    ring: ".modal .form-grid:has(> .ddb-mode-seg)",
    run: async () => {
      await openNewConnection();
      await waitFor(() => app.has(".modal .engine-choice|DynamoDB"));
      app.click(".modal .engine-choice|DynamoDB");
    },
  },
  // The Read-only chip in New connection's title row: a connection saved
  // this way always opens as a locked workspace.
  newConnectionReadOnly: {
    ring: ".modal .conn-ro-toggle",
    run: openNewConnection,
  },
  newConnectionUrl: {
    ring: ".modal button|Import From URL",
    run: openNewConnection,
  },
  // The ByteShop project folder on the connect screen: its header and cards.
  connectFolders: {
    ring: ".connect-list .proj-acc",
    run: showConnectScreen,
  },
  // The connect screen's "Open file" menu: SQLite files and CSV / TSV.
  openFile: {
    ring: ".conn-openfile-pop",
    run: async () => {
      await showConnectScreen();
      await waitFor(() => app.has(".conn-openfile-btn"));
      if (!app.has(".conn-openfile-pop")) app.click(".conn-openfile-btn");
    },
    undo: () => {
      if (app.has(".conn-openfile-pop")) app.click(".conn-openfile-btn");
    },
  },
  // Connect screen → Export: the encrypted-bundle dialog (choose connections,
  // set a passphrase). Exporting itself is desktop-only in the demo.
  exportBundle: {
    ring: ".bundle-modal",
    run: async () => {
      await showConnectScreen();
      await waitFor(() => app.has(".connect-transfer button"));
      app.click(".connect-transfer button");
    },
  },
  // The connect screen's search box (shares the action above, so moving
  // between the two keeps the same screen and just moves the ring).
  connectFilter: {
    ring: ".connect-search",
    run: showConnectScreen,
  },
  workspaces: {
    ring: ".rail",
    run: async () => {
      await open("sqlite");
      await open("redis");
      await open("mysql");
    },
  },
  // Environment section of New connection, with Production chosen so the
  // dialog shows its "destructive actions will require confirmation" warning.
  newConnectionEnv: {
    ring: ".modal .ee-block:has(.env-seg)",
    run: async () => {
      await openNewConnection();
      await waitFor(() => app.has(".modal .env-seg-btn|Production"));
      app.click(".modal .env-seg-btn|Production");
    },
  },
  palette: {
    ring: ".palette",
    run: async () => {
      await open("sqlite");
      press("KeyK", "k");
    },
  },
  tabs: {
    ring: ".tabbar",
    run: async () => {
      await open("sqlite");
      store().openTableTab(SHOP, "orders");
      store().openTableTab(SHOP, "users");
    },
  },
  masking: {
    ring: ".mask-chip.on",
    run: async () => {
      await open("mysql");
      store().openTableTab(BILLING, "customers");
      // Only switch it on if it isn't already (it's app-wide).
      if (!app.has(".mask-chip.on")) press("KeyM", "m", { shift: true });
    },
    // Synchronous: the cleanup closes this workspace right after, taking the
    // masking shortcut's listener with it.
    undo: () => {
      if (app.has(".mask-chip.on")) app.press("KeyM", "m", true);
    },
  },
  // The status bar's own CPU / memory readout for ByteTable itself.
  appMetrics: {
    ring: ".status-metrics",
    run: async () => {
      await open("sqlite");
    },
  },
  // Catalog's second MongoDB database opened as a sub-workspace: same
  // connection, nested under Catalog in the rail, with its own tabs.
  subWorkspace: {
    ring: ".ws-tile-wrap.ws-child",
    run: openAnalytics,
  },
  // The nested tile's ⋯ popover: sub-workspaces start temporary, and "Keep
  // this workspace" is how one outlives its parent.
  subWorkspaceKeep: {
    ring: ".ws-edit-pop .ws-edit-keep",
    run: async () => {
      await openAnalytics();
      await waitFor(() => app.has(".ws-tile-wrap.ws-child .ws-tile-opts"));
      if (!app.has(".ws-edit-pop")) app.click(".ws-tile-wrap.ws-child .ws-tile-opts");
    },
    // The ⋯ button toggles the popover shut.
    undo: () => {
      if (app.has(".ws-edit-pop")) app.click(".ws-tile-wrap.ws-child .ws-tile-opts");
    },
  },
  // "Search all tables": paste a value, sweep every table in the database.
  // Opened the way the sidebar's right-click does (value_search store).
  valueSearch: {
    ring: ".vs-modal",
    run: async () => {
      await open("mysql");
      const ws = store().workspaces.find((w) => w.id === store().activeWorkspaceId);
      if (ws) app.valueSearch.getState().openModal(ws.handleId, BILLING);
    },
  },
  // ⌘B: the sidebar collapses to a thin edge; ring that edge and its restore
  // tab (drag it, double-click it, or click the tab to bring it back).
  sidebarCollapse: {
    ring: ".sidebar-resizer",
    run: async () => {
      await open("sqlite");
      app.setSidebarCollapsed(true);
      await waitFor(() => app.has(".sidebar-expand"));
    },
    undo: () => app.setSidebarCollapsed(false),
  },
  // The rail's bug button: Report an issue, with OS, version and engine
  // already filled in.
  reportIssue: {
    ring: ".bug-modal",
    run: async () => {
      await open("sqlite");
      await waitFor(() => app.has(".rail-bug"));
      app.click(".rail-bug");
    },
  },
  // Billing's schema switcher (sidebar top), opened: its databases and the
  // "Show system schemas" opt-in (MySQL offers it).
  schemaSwitcher: {
    ring: ".schema-pop",
    run: async () => {
      await open("mysql");
      await waitFor(() => app.has(".sidebar .schema-btn"));
      if (!app.has(".schema-pop")) app.click(".sidebar .schema-btn");
    },
    undo: () => {
      if (app.has(".schema-pop")) app.click(".sidebar .schema-btn");
    },
  },
  board: {
    ring: ".bb-root",
    run: openBoard,
  },
  // The board's inspector, folded into its right-hand icon rail.
  boardRail: {
    ring: ".bb-srail",
    run: openBoard,
  },
  settings: {
    ring: ".set-modal",
    run: async () => {
      await open("sqlite");
      app.settings.getState().openSettings("appearance");
    },
  },
  settingsFonts: {
    ring: ".set-modal",
    run: async () => {
      await open("sqlite");
      app.settings.getState().openSettings("fonts");
    },
  },
  // The EN chip in the workspace sidebar: one click switches language.
  languageChip: {
    ring: ".lang-chip",
    run: async () => {
      await open("sqlite");
    },
  },
  // Settings → Behavior: the connection timeout (3s / 5s / 10s / 30s).
  settingsTimeout: {
    ring: ".set-modal .set-row|Connection timeout",
    run: async () => {
      await open("sqlite");
      app.settings.getState().openSettings("behavior");
    },
  },
  settingsLanguage: {
    ring: ".set-modal",
    run: async () => {
      await open("sqlite");
      app.settings.getState().openSettings("language");
    },
  },
  settingsMasking: {
    ring: ".set-modal",
    run: async () => {
      await open("mysql");
      app.settings.getState().openSettings("masking");
    },
  },
  settingsHistory: {
    ring: ".set-modal",
    run: async () => {
      await open("sqlite");
      app.settings.getState().openSettings("history");
    },
  },
  // Cursor after `SELECT i`, autocomplete opened: the dropdown mixes the
  // invoices table's key (`id`, key icon), a column (`issued_at`), the table
  // itself and keywords — tables, columns and keys from the real schema.
  autocomplete: {
    ring: ".cm-tooltip-autocomplete",
    run: async () => {
      await open("mysql");
      store().openSqlTabWith(
        "SELECT i\n  FROM invoices\n WHERE status = 'open';",
        null,
        "Autocomplete",
      );
      await waitFor(() => app.has(".sql-editor-wrap .cm-editor"));
      // The editor fetches a table's columns in the background the first
      // time the query names it; reopen until they're in the list.
      await waitFor(() => {
        app.showCompletion("SELECT i");
        return app.has(".cm-tooltip-autocomplete li|issued_at");
      }, 4000).catch(() => undefined);
    },
  },
  // A query full of MySQL-only syntax, highlighted by the MySQL dialect:
  // `#` comments, `backtick` identifiers, @user variables, 0x hex, INTERVAL,
  // REGEXP, LIMIT offset, count. The ring spans just the lines of code.
  // The editor's Beautify button over a deliberately cramped one-liner; the
  // demo then clicks it, so the query visibly reformats.
  formatter: {
    ring: ".sql-format-fab",
    // Then press it: the one-liner snaps into a formatted query.
    after: () => {
      app.click(".sql-format-fab");
    },
    run: async () => {
      await open("mysql");
      store().openSqlTabWith(
        "select c.company,count(*) as invoices,sum(i.amount) as billed from invoices i join subscriptions s on s.id=i.subscription_id join customers c on c.id=s.customer_id where i.status='paid' group by c.company order by billed desc limit 10;",
        null,
        "Format me",
      );
    },
  },
  mysqlQuery: {
    ring: ".sql-editor-wrap .cm-line*",
    run: async () => {
      await open("mysql");
      store().openSqlTabWith(
        [
          "# MySQL dialect: # comments, `backticks`, @variables, 0x hex",
          "SET @since = NOW() - INTERVAL 90 DAY;",
          "SELECT `c`.`company`, i.`number`, i.amount, 0xFF AS flags",
          "FROM `invoices` AS i",
          "JOIN `customers` AS c ON c.id = i.subscription_id",
          "WHERE i.issued_at >= @since AND c.email REGEXP '^billing@'",
          "ORDER BY i.amount DESC",
          "LIMIT 0, 25;",
        ].join("\n"),
        null,
        "MySQL dialect",
      );
    },
  },
  query: {
    ring: ".sql-editor-wrap",
    run: openRevenueQuery,
  },
  // Same query, then run (⌘↩); the ring moves to the results as they land.
  runQuery: {
    ring: ".sql-editor-wrap",
    run: openRevenueQuery,
    after: async () => {
      await runAndRingResults();
    },
  },
  // Run a query, then sort its result by clicking the email header: the
  // users with no email (NULL) sink to the bottom.
  sortResults: {
    ring: ".sql-editor-wrap",
    run: async () => {
      await open("sqlite");
      store().openSqlTabWith(
        "-- Click a header to sort; NULLs sink to the bottom\nSELECT id, name, email, country FROM users;",
        null,
        "Sort results",
      );
    },
    after: async () => {
      if (!(await runAndRingResults())) return;
      await sleep(1100);
      const header = ".sql-results .dg-th.sortable|email";
      if (!app.click(header)) return;
      void app.spotlight(header);
      // Then down to the end, where the NULL emails now sit.
      await sleep(900);
      app.scrollToEnd(".sql-results");
    },
  },
  // Three cursors at once: every `o.` in the select list selected together,
  // as ⌥-click / ⌥-drag would build (typing would edit all three).
  multiCursor: {
    ring: ".sql-editor-wrap .cm-line*",
    run: async () => {
      await open("sqlite");
      store().openSqlTabWith(
        "-- ⌥-click adds a cursor; ⌥-drag selects a column\nSELECT\n  o.total,\n  o.status,\n  o.method\nFROM orders o;",
        null,
        "Multi-cursor",
      );
      await waitFor(() => app.selectAll("o."), 3000).catch(() => undefined);
    },
  },
  // Settings → Keybindings: Vim, switched on — the editor gains vim's mode /
  // command status line. Switched back off for the next demo.
  vimMode: {
    ring: ".sql-editor-wrap .cm-vim-panel",
    run: async () => {
      await openRevenueQuery();
      app.settings.getState().setSetting("editorKeymap", "vim");
    },
    undo: () => app.settings.getState().setSetting("editorKeymap", "default"),
  },
  // The snippet library drawer (Query → Snippets), with a starter set.
  snippets: {
    ring: ".sq-drawer.open",
    run: async () => {
      await openRevenueQuery();
      app.command("snippets");
    },
    undo: () => {
      if (app.has(".sq-drawer.open")) app.command("snippets");
    },
  },
  // Run a query, then open the workspace's run history (tab strip → history).
  runHistory: {
    ring: ".sq-drawer.open",
    run: async () => {
      await openRevenueQuery();
      await waitFor(() => app.has(".sql-editor-wrap .cm-editor"));
      app.command("run");
      await waitFor(() => app.has(".sql-results .sql-result-bar"), 4000).catch(() => undefined);
      app.command("query-history");
    },
    undo: () => {
      if (app.has(".sq-drawer.open")) app.command("query-history");
    },
  },
  // The saved-queries drawer: one global query, others scoped to a connection.
  savedQueries: {
    ring: ".sq-drawer.open",
    run: async () => {
      await open("sqlite");
      app.command("saved-queries");
    },
    undo: () => {
      if (app.has(".sq-drawer.open")) app.command("saved-queries");
    },
  },
  // The tab strip's saved-queries button (bookmarks icon), then pressed.
  savedFromStrip: {
    ring: ".tabbar-tool|bookmarks",
    // The strip's tools show once a tab is open, so open the revenue query.
    run: () => openRevenueQuery(),
    after: async () => {
      app.click(".tabbar-tool|bookmarks");
      if (await waitFor(() => app.has(".sq-drawer.open"), 2000).catch(() => false)) {
        void app.spotlight(".sq-drawer.open");
      }
    },
    undo: () => {
      if (app.has(".sq-drawer.open")) app.click(".tabbar-tool|bookmarks");
    },
  },
  // Run, tick three rows, and the export button switches from "Export all
  // CSV" to "Export CSV" (just those, in the sorted order). Saving the file
  // itself is a desktop dialog.
  csvExport: {
    ring: ".sql-editor-wrap",
    run: () => openRevenueQuery(),
    after: async () => {
      if (!(await runAndRingResults())) return;
      await sleep(900);
      for (const n of [1, 2, 3]) app.click(`.sql-results [aria-label="Select row ${n}"]`);
      await sleep(300);
      void app.spotlight(".sql-results button|Export");
    },
  },
  // A three-statement script whose middle statement fails: run them all, the
  // failed result tab is badged red, and clicking it puts the caret on the
  // statement that failed.
  failedStatement: {
    ring: ".sql-editor-wrap",
    run: async () => {
      await open("sqlite");
      store().openSqlTabWith(FAILING_SCRIPT, null, "Failing script");
      await waitFor(() => app.has(".sql-editor-wrap .cm-editor"));
    },
    after: async () => {
      app.selectAll(FAILING_SCRIPT);
      app.command("run");
      if (!(await waitFor(() => app.has(".sqlres-tab.failed"), 4000).catch(() => false))) return;
      void app.spotlight(".sqlres-tab.failed");
      await sleep(1300);
      app.click(".sqlres-tab.failed");
      // Its "Go to statement" puts the caret on the SQL that failed.
      await sleep(600);
      if (app.click(".sql-results button|Go to statement")) {
        await sleep(300);
        void app.spotlight(".sql-editor-wrap .cm-selectionBackground*");
      }
    },
  },
  // A JSON cell in a result opens a read-only viewer (tree / text).
  jsonViewer: {
    ring: ".sql-editor-wrap",
    run: async () => {
      await open("mysql");
      store().openSqlTabWith(
        "-- Click a JSON cell to open it in the viewer\nSELECT number, amount, status, meta\nFROM invoices\nORDER BY issued_at DESC\nLIMIT 25;",
        null,
        "JSON cells",
      );
    },
    after: async () => {
      if (!(await runAndRingResults())) return;
      if (!(await waitFor(() => app.has(".sql-results .json-cell"), 3000).catch(() => false)))
        return;
      await sleep(700);
      void app.spotlight(".sql-results .json-cell");
      await sleep(1300);
      app.click(".sql-results .json-cell");
      if (await waitFor(() => app.has(".json-modal"), 2000).catch(() => false)) {
        void app.spotlight(".json-modal");
      }
    },
  },
  // Scheduled queries: the rail's clock opens the manager (reports + checks).
  schedules: {
    ring: ".sched-modal",
    run: async () => {
      await open("sqlite");
      await waitFor(() => app.has(".rail-schedules"));
      app.click(".rail-schedules");
    },
  },
  // The failing check: rail badge first, then its run history and the failing
  // rows of the latest run.
  scheduledCheck: {
    ring: ".rail-schedules",
    run: async () => {
      await open("sqlite");
    },
    after: async () => {
      app.click(".rail-schedules");
      await waitFor(() => app.has(".sched-row:has(.sched-chip-bad)"), 3000).catch(() => undefined);
      void app.spotlight(".sched-row:has(.sched-chip-bad)");
      await sleep(1200);
      app.click(".sched-row:has(.sched-chip-bad) button|history");
      await waitFor(() => app.has(".sched-run-sample-toggle"), 2000).catch(() => undefined);
      app.click(".sched-run-sample-toggle");
      if (await waitFor(() => app.has(".sched-sample"), 2000).catch(() => false)) {
        void app.spotlight(".sched-sample");
      }
    },
  },
  // An UPDATE stepped in Debug as a dry run: the rows it would change, each
  // with its `→ status` preview. Only SELECTs run; the data is untouched.
  debugDryRun: {
    ring: ".sql-toolbar button[aria-pressed]|bug_report",
    run: async () => {
      await open("mysql");
      store().openSqlTabWith(
        "-- Debug (F10) steps this as a dry run: nothing is written\nUPDATE invoices\nSET status = 'void'\nWHERE status = 'open' AND due_at < '2026-11-30';",
        null,
        "Dry run",
      );
    },
    after: async () => {
      app.click(".sql-toolbar button[aria-pressed]|bug_report");
      if (await waitFor(() => app.has(".sql-results.dbg-host"), 3000).catch(() => false)) {
        void app.spotlight(".sql-results.dbg-host");
      }
    },
    undo: () => {
      if (app.has(".sql-results.dbg-host"))
        app.click(".sql-toolbar button[aria-pressed]|bug_report");
    },
  },
  // The toolbar's Explain button, then pressed: the engine's real plan for
  // the written query (tree, table and raw output) with the minimap.
  explain: {
    ring: ".sql-toolbar button|account_tree",
    // Its own run (not shared), so it always starts on a fresh editor view.
    run: () => openRevenueQuery(),
    after: async () => {
      app.click(".sql-toolbar button|account_tree");
      if (await waitFor(() => app.has(".explain-panel"), 3000).catch(() => false)) {
        void app.spotlight(".explain-panel");
      }
    },
  },
  // The toolbar's Debug button (bug icon), then pressed: the query is
  // replayed step by step in the order the database runs it.
  debug: {
    ring: ".sql-toolbar button[aria-pressed]|bug_report",
    run: openRevenueQuery,
    after: async () => {
      app.click(".sql-toolbar button[aria-pressed]|bug_report");
      if (await waitFor(() => app.has(".sql-results.dbg-host"), 3000).catch(() => false)) {
        void app.spotlight(".sql-results.dbg-host");
      }
    },
    undo: () => {
      if (app.has(".sql-results.dbg-host"))
        app.click(".sql-toolbar button[aria-pressed]|bug_report");
    },
  },
  params: {
    ring: ".sql-editor-wrap",
    run: async () => {
      await open("mysql");
      store().openSqlTabWith(
        "-- Run it: ByteTable asks for :status\nSELECT number, amount, due_at\nFROM invoices\nWHERE status = :status\nORDER BY due_at;",
        null,
        "Invoices by status",
      );
    },
  },
  chart: {
    ring: ".sql-editor-wrap",
    run: async () => {
      await open("mysql");
      store().openSqlTabWith(
        "-- Monthly recurring revenue per plan\nSELECT plan, mrr FROM mrr_by_plan;",
        null,
        "MRR chart",
      );
    },
    // Then run it, switch the result to Chart, and ring the chart.
    after: async () => {
      if (!(await runAndRingResults())) return;
      app.command("result-chart");
      if (await waitFor(() => app.has(".sql-results .ch"), 3000).catch(() => false)) {
        void app.spotlight(".sql-results .ch");
      }
    },
  },
  // The four notebook items each open a fresh copy of the app's example
  // notebook (notes, queries, stored results and a write Run all skips) and
  // ring their own part of it.
  notebook: {
    ring: ".nb-cell*",
    run: openExampleNotebook,
  },
  // A note, then its query cell: run that cell (what ⌘↩ does) and ring the result.
  notebookCells: {
    ring: ".nb-note-view",
    run: () => openExampleNotebook(),
    after: async () => {
      void app.spotlight(".nb-q");
      await sleep(1200);
      app.click(".nb-q .nb-run");
      await sleep(700);
      void app.spotlight(".nb-result");
    },
  },
  // Run all: ring the button, press it, then ring the write it skipped.
  notebookRunAll: {
    ring: ".nb-head button|playlist_play",
    run: () => openExampleNotebook(),
    after: async () => {
      app.click(".nb-head button|playlist_play");
      // Ring the skipped write once Run all has finished scrolling through.
      const done = () => app.has(".nb-skip") && app.has(".nb-head button|playlist_play");
      if (await waitFor(done, 6000).catch(() => false)) {
        await sleep(400);
        void app.spotlight(".nb-skip");
      }
    },
  },
  // The raw Markdown file beside the cells.
  notebookRaw: {
    ring: ".nb-head .ch-switch button|File",
    run: () => openExampleNotebook(),
    after: async () => {
      app.click(".nb-head .ch-switch button|File");
      if (await waitFor(() => app.has(".nb-filepane"), 2000).catch(() => false)) {
        void app.spotlight(".nb-filepane");
      }
    },
  },
  grid: {
    ring: ".datagrid-wrap",
    run: async () => {
      await open("sqlite");
      store().openTableTab(SHOP, "orders");
    },
  },
  // Sort by a header click, hide a column from the Columns picker, then pick
  // 100 rows per page in the footer.
  gridControls: {
    ring: ".dg-th.sortable|total",
    run: async () => {
      await open("sqlite");
      store().openTableTab(SHOP, "orders");
    },
    after: async () => {
      app.click(".dg-th.sortable|total");
      // Ring the header once the sorted page is back (it re-renders).
      await waitFor(() => app.has(".dg-th.sortable|arrow_upward"), 3000).catch(() => undefined);
      await sleep(250);
      void app.spotlight(".dg-th.sortable|arrow_upward");
      await sleep(1500);
      app.click(".col-btn");
      if (await waitFor(() => app.has(".col-pop"), 2000).catch(() => false)) {
        void app.spotlight(".col-pop");
        await sleep(1100);
        app.click(".col-pop-item|paid");
        await sleep(1100);
        app.click(".col-btn");
      }
      await sleep(400);
      app.click(".pager-size .sel-trigger");
      if (await waitFor(() => app.has(".sel-opt"), 2000).catch(() => false)) {
        void app.spotlight(".sel-opt*");
        await sleep(1100);
        app.click(".sel-opt|100");
        await sleep(300);
        void app.spotlight(".pager");
      }
    },
  },
  filter: {
    ring: ".filter-toggle.has-applied",
    run: async () => {
      await open("mysql");
      store().openTableTabWithFilter(BILLING, "invoices", "status", "open");
    },
  },
  edit: {
    ring: ".datagrid-wrap",
    run: async () => {
      await open("sqlite");
      store().openTableTab(SHOP, "products");
    },
  },
  fk: {
    ring: ".fk-link",
    run: async () => {
      await open("mysql");
      store().openTableTab(BILLING, "subscriptions");
    },
  },
  json: {
    ring: ".json-cell",
    run: async () => {
      await open("mysql");
      store().openTableTab(BILLING, "invoices");
    },
  },
  history: {
    ring: ".tab-content",
    run: async () => {
      await open("sqlite");
      store().openHistoryTab();
    },
  },
  structure: {
    ring: ".table-tab",
    run: async () => {
      await open("mysql");
      store().openTableTab(BILLING, "invoices", "structure");
    },
  },
  overview: {
    ring: ".tov",
    run: async () => {
      await open("mysql");
      store().openTableOverview(BILLING);
    },
  },
  objects: {
    ring: ".oe-wrap",
    run: async () => {
      await open("mysql");
      store().openObjExplorer(BILLING, "all");
    },
  },
  map: {
    ring: ".schema-map",
    run: async () => {
      await open("mysql");
      store().openMapTab(BILLING);
    },
  },
  redis: {
    ring: ".redis-sidebar",
    run: async () => {
      await open("redis");
    },
  },
  mongo: {
    ring: ".sidebar",
    run: async () => {
      await open("mongo");
    },
  },
  processes: {
    ring: ".proc-tab",
    run: async () => {
      await open("mysql");
      store().openProcessesTab(BILLING);
    },
  },
  // Settings → AI assistant on ByteShop: off by default, and the switch is
  // per connection. Then flip it on.
  aiOptIn: {
    ring: ".set-modal .ai-set-hero",
    run: async () => {
      await open("sqlite");
      aiRemember();
      app.settings.getState().openSettings("ai");
    },
    after: async () => {
      if (!app.has(".set-modal .ai-set-hero .set-switch.on")) {
        app.click(".set-modal .ai-set-hero .set-switch");
      }
      if (await waitFor(() => app.has(".set-modal .ai-set-state.on"), 2000).catch(() => false)) {
        void app.spotlight(".set-modal .ai-set-hero");
      }
    },
    undo: aiRestore,
  },
  // The model picker: local runtimes, your own endpoint, or a key. The local
  // Ollama answers with its models; then Test it.
  aiModels: {
    ring: ".set-modal .ai-prov",
    run: async () => {
      await open("sqlite");
      aiOn("sqlite");
      app.settings.getState().openSettings("ai");
    },
    after: async () => {
      if (!(await waitFor(() => app.has(".set-modal .ai-models"), 3000).catch(() => false))) return;
      void app.spotlight(".set-modal .ai-models");
      await sleep(1600);
      if (!app.click(".set-modal button|Test model")) return;
      await waitFor(() => app.has(".set-modal button|Replied"), 3000).catch(() => undefined);
      void app.spotlight(".set-modal .ai-detect:has(button)");
    },
    undo: aiRestore,
  },
  // Plain language in, SQL out — then a follow-up refines the same draft.
  aiAsk: {
    ring: ".ai-panel.open .ai-composer",
    run: () => openAiDrawer("sqlite", "", "Ask"),
    after: async () => {
      if (!(await aiAsk("revenue by country"))) return;
      void app.spotlight(AI_LAST);
      await sleep(1800);
      if (await aiAsk("only Germany")) void app.spotlight(AI_LAST);
    },
    undo: aiRestore,
  },
  // Redis: the same drawer writes a Redis command, and "Use in terminal" puts
  // it on redis-cli's prompt line — not run.
  aiEngines: {
    ring: ".ai-panel.open .ai-composer",
    run: async () => {
      await open("redis");
      aiOn("redis");
      const ws = activeWs();
      if (!ws) return;
      app.assistant.getState().newSession(ws.id);
      app.assistant.getState().setOpen("ws:" + ws.id, true);
      await waitFor(() => app.has(AI_INPUT), 4000).catch(() => undefined);
    },
    after: async () => {
      if (!(await aiAsk("top 5 best-selling products"))) return;
      void app.spotlight(AI_LAST);
      await sleep(1800);
      if (!app.click(".ai-panel.open .ai-msg-actions button|Use in terminal")) return;
      const ws = activeWs();
      if (ws) app.assistant.getState().setOpen("ws:" + ws.id, false);
      if (await waitFor(() => app.has(".rcli-inputline"), 3000).catch(() => false)) {
        await sleep(300);
        void app.spotlight(".rcli-inputline");
      }
    },
    undo: () => {
      const ws = activeWs();
      if (ws) app.assistant.getState().setOpen("ws:" + ws.id, false);
      aiRestore();
    },
  },
  // A failed statement: Fix with assistant proposes a one-line diff; apply it,
  // then ask the drawer to explain the fixed query.
  aiFix: {
    ring: ".ai-fix-actions .ai-ask-btn:not(.off)",
    run: async () => {
      await open("sqlite");
      aiOn("sqlite");
      store().openSqlTabWith(FIX_SQL, null, "Fix me");
      await waitFor(() => app.has(".sql-editor-wrap .cm-editor"));
      app.selectAll(FIX_SQL);
      app.command("run");
      await waitFor(() => app.has(".ai-fix-actions .ai-ask-btn:not(.off)"), 4000).catch(
        () => undefined,
      );
    },
    after: async () => {
      app.click(".ai-fix-actions .ai-ask-btn:not(.off)");
      if (!(await waitFor(() => app.has(".ai-fix button|send"), 3000).catch(() => false))) return;
      void app.spotlight(".ai-fix");
      await sleep(1000);
      app.click(".ai-fix button|send");
      if (!(await waitFor(() => app.has(".ai-fix .ai-diff"), 8000).catch(() => false))) return;
      void app.spotlight(".ai-fix");
      await sleep(2200);
      app.click(".ai-fix button|Apply");
      await sleep(500);
      const tabId = activeWs()?.ui.activeTabId;
      if (!tabId) return;
      app.assistant.getState().setOpen(tabId, true);
      if (
        !(await waitFor(() => app.has(".ai-panel.open .ai-quick button|menu_book"), 3000).catch(
          () => false,
        ))
      )
        return;
      await sleep(500);
      app.click(".ai-panel.open .ai-quick button|menu_book");
      if (await aiSendPending()) void app.spotlight(AI_LAST);
    },
    undo: aiRestore,
  },
  // `@` lists the schema's tables; a mention focuses what this message sends.
  // `/` lists commands and the endpoint's models: /index asks for an index.
  aiMentions: {
    ring: ".ai-panel.open .ai-suggest",
    run: async () => {
      await openAiDrawer("sqlite", REVENUE_SQL, "Revenue by country");
      // The table list loads with the drawer.
      await waitFor(() => app.has(".ai-panel.open .ai-starter"), 3000).catch(() => undefined);
      app.type(AI_INPUT, "@ord");
    },
    after: async () => {
      app.key(AI_INPUT, "Enter");
      await sleep(300);
      // Enter picked `orders`: the box now holds "@orders ".
      await typeSlowly(AI_INPUT, "@orders per status", "@orders ");
      void app.spotlight(".ai-panel.open .ai-chip.focus");
      await sleep(1200);
      app.key(AI_INPUT, "Enter");
      if (!(await aiSendPending())) return;
      void app.spotlight(".ai-panel.open .ai-thread > .ai-msg.user:nth-last-child(2) .ai-sent");
      await sleep(1800);
      app.type(AI_INPUT, "/");
      if (!(await waitFor(() => app.has(".ai-panel.open .ai-suggest"), 2000).catch(() => false)))
        return;
      void app.spotlight(".ai-panel.open .ai-suggest");
      await sleep(1800);
      await typeSlowly(AI_INPUT, "/index");
      app.key(AI_INPUT, "Enter");
      if (await aiSendPending()) void app.spotlight(AI_LAST);
    },
    undo: aiRestore,
  },
  // Rows are off: only structure is sent. The per-message switch adds sample
  // rows to this one message, and the review opens to show them.
  aiRows: {
    ring: ".ai-panel.open .ai-chip[aria-pressed]",
    run: () => openAiDrawer("sqlite", "", "Rows"),
    after: async () => {
      app.click(".ai-panel.open .ai-chip[aria-pressed]");
      await sleep(900);
      await typeSlowly(AI_INPUT, "how many pending orders");
      app.key(AI_INPUT, "Enter");
      if (
        !(await waitFor(() => app.has(".ai-panel.open .ai-pending .ai-prompt"), 4000).catch(
          () => false,
        ))
      )
        return;
      // The sample rows sit near the end of the prompt.
      app.scrollToEnd(".ai-panel.open .ai-pending .ai-prompt");
      void app.spotlight(".ai-panel.open .ai-pending");
      await sleep(2400);
      if (await aiSendPending()) {
        void app.spotlight(".ai-panel.open .ai-thread > .ai-msg.user:nth-last-child(2) .ai-sent");
      }
    },
    undo: aiRestore,
  },
  // The exact prompt, opened in review before anything is sent; then sent,
  // and found again in Settings' prompt log.
  aiReview: {
    ring: ".ai-panel.open .ai-pending",
    run: async () => {
      await openAiDrawer("sqlite", "", "Review");
      app.type(AI_INPUT, "revenue by country");
      app.key(AI_INPUT, "Enter");
      if (
        await waitFor(() => app.has(".ai-panel.open .ai-pending .ai-sum"), 3000).catch(() => false)
      ) {
        app.click(".ai-panel.open .ai-pending .ai-sum .ai-link");
      }
    },
    after: async () => {
      await sleep(1200);
      if (!(await aiSendPending())) return;
      void app.spotlight(AI_LAST);
      await sleep(1800);
      app.settings.getState().openSettings("ai");
      if (
        !(await waitFor(() => app.has(".set-modal .set-row|Keep a log"), 3000).catch(() => false))
      )
        return;
      await sleep(400);
      app.click(".set-modal .set-row:has(.set-switch) button|Open");
      if (await waitFor(() => app.has(".set-modal .ai-log"), 2000).catch(() => false)) {
        void app.spotlight(".set-modal .ai-log");
      }
    },
    undo: () => {
      app.settings.getState().closeSettings();
      aiRestore();
    },
  },
  // Generated SQL is checked against the schema it was written for, and only
  // goes into the editor when you say — nothing runs.
  aiValidate: {
    ring: ".ai-panel.open .ai-composer",
    run: () => openAiDrawer("sqlite", "", "Checked"),
    after: async () => {
      if (!(await aiAsk("top 5 customers by revenue"))) return;
      void app.spotlight(".ai-panel.open .ai-valid");
      await sleep(2000);
      app.click(".ai-panel.open .ai-msg-actions button|keyboard_return");
      await sleep(400);
      const tabId = activeWs()?.ui.activeTabId;
      if (tabId) app.assistant.getState().setOpen(tabId, false);
      await sleep(300);
      void app.spotlight(".sql-editor-wrap");
    },
    undo: aiRestore,
  },
  // Billing is production: the drawer stays locked until you type its name.
  aiLock: {
    ring: ".ai-panel.open .ai-lock",
    run: () => openAiDrawer("mysql", "SELECT number, amount, due_at\nFROM invoices;", "Locked"),
    after: async () => {
      app.click(".ai-panel.open .ai-lock button|Allow");
      if (!(await waitFor(() => app.has(".ai-panel.open .ai-gate"), 2000).catch(() => false)))
        return;
      void app.spotlight(".ai-panel.open .ai-gate");
      await sleep(700);
      await typeSlowly(".ai-panel.open #ai-gate-in", "Billing");
    },
    undo: aiRestore,
  },
  // Each workspace keeps its chats: two quick questions, a new chat between
  // them, then the history list.
  aiSessions: {
    ring: ".ai-panel.open .ai-starters",
    run: () => openAiDrawer("sqlite", "", "Chats"),
    after: async () => {
      app.click(".ai-panel.open .ai-starter");
      if (!(await aiSendPending())) return;
      await sleep(900);
      const ws = activeWs();
      if (ws) app.assistant.getState().newSession(ws.id);
      if (!(await waitFor(() => app.has(".ai-panel.open .ai-starter"), 2000).catch(() => false)))
        return;
      app.click(".ai-panel.open .ai-starters .ai-starter:nth-child(2)");
      if (!(await aiSendPending())) return;
      await sleep(900);
      app.click(".ai-panel.open .sq-drawer-head button|history");
      if (await waitFor(() => app.has(".ai-panel.open .ai-sessions"), 2000).catch(() => false)) {
        void app.spotlight(".ai-panel.open .ai-sessions");
      }
    },
    undo: aiRestore,
  },
  // Agent access: the switch, off until turned on, and its limits.
  agentSettings: {
    ring: ".set-modal .set-pane, .set-modal",
    run: async () => {
      await open("sqlite");
      app.settings.getState().openSettings("agents");
    },
  },
  // A DELETE with no WHERE, run: the app stops and asks.
  riskyRun: {
    ring: ".risky-list",
    run: async () => {
      await open("sqlite");
      store().openSqlTabWith("DELETE FROM order_items;", null, "No WHERE");
      await waitFor(() => app.has(".sql-editor-wrap"), 3000).catch(() => false);
      await sleep(300);
      app.command("run");
      await waitFor(() => app.has(".risky-list"), 3000).catch(() => false);
    },
  },
  // Table-data, change-history and copy items live in their own modules.
  ...TABLE_RECIPES,
  ...HISTORY_RECIPES,
  ...COPY_RECIPES,
};

// ---------------------------------------------------------------------------
// One demo at a time: each Show me records what it opened (tabs, workspaces,
// a dialog, Settings) and the next one closes those first. Anything the
// visitor opened themselves is left alone.
// ---------------------------------------------------------------------------

interface Opened {
  recipe: Recipe;
  workspaces: string[];
  /** Tabs added to workspaces that already existed: [workspace id, tab id]. */
  tabs: [string, string][];
  overlay: boolean;
}

/** How long the ring shows before a recipe's `after` step acts. */
const AFTER_MS = 1200;
/** Bumped by every Show me, so a pending `after` from an older one is dropped. */
let showToken = 0;

/** Longest the swap waits for the new feature to appear before revealing it. */
const REVEAL_WAIT_MS = 1500;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let previous: Opened | null = null;
let previousRun: Recipe["run"] | null = null;

function snapshot(): Map<string, Set<string>> {
  return new Map(
    store().workspaces.map((w) => [w.id, new Set((w.ui.tabs ?? []).map((t) => t.id))]),
  );
}

function undo(prev: Opened): void {
  prev.recipe.undo?.();
  if (prev.overlay) app.dismissOverlays();
  const ws = () => store().workspaces;
  for (const [wsId, tabId] of prev.tabs) {
    if (!ws().some((w) => w.id === wsId)) continue;
    store().setActive(wsId);
    store().closeTab(tabId);
  }
  for (const id of prev.workspaces) {
    const w = ws().find((x) => x.id === id);
    if (!w) continue;
    store().closeWorkspace(id);
    // Reopening a connection restores its tabs (a ByteTable feature); forget
    // them so the next Show me on this connection starts clean.
    app.forgetSession(w.saved.id);
  }
}

/** Run one Show me: undo the previous one, run this one, ring its target. */
export async function runShowMe(id: string): Promise<void> {
  const recipe = RECIPES[id];
  if (!recipe) throw new Error(`no recipe ${id}`);
  await ready();
  showToken++;
  app.clearSpotlight();
  // Same action as the one already showing (several features share one, e.g.
  // the New connection dialog) and its target is on screen: just move the
  // ring rather than closing and reopening the same thing.
  if (previous && previousRun === recipe.run && app.has(recipe.ring)) {
    await ringThen(recipe);
    return;
  }
  // Swap as a crossfade: the app keeps showing a snapshot of the previous demo
  // while it's undone and this one opens underneath, then dissolves into the
  // result (app.transition; a quick fade where View Transitions are missing).
  let before = new Map<string, Set<string>>();
  let hadOverlay = false;
  await app.transition(async () => {
    if (previous) {
      undo(previous);
      previous = null;
      previousRun = null;
      // Let the app settle (closing tabs/dialogs re-renders) before reopening.
      await sleep(120);
    }
    before = snapshot();
    hadOverlay = app.hasOverlay();
    await recipe.run();
    // Shortcut-driven recipes (palette, masking) land a beat later.
    await sleep(150);
    // Reveal once the feature is actually on screen (data may still load).
    await waitFor(() => app.has(recipe.ring), REVEAL_WAIT_MS).catch(() => undefined);
  });
  const opened: Opened = {
    recipe,
    workspaces: [],
    tabs: [],
    overlay: !hadOverlay && app.hasOverlay(),
  };
  for (const w of store().workspaces) {
    const had = before.get(w.id);
    if (!had) {
      opened.workspaces.push(w.id);
      continue;
    }
    for (const t of w.ui.tabs ?? []) if (!had.has(t.id)) opened.tabs.push([w.id, t.id]);
  }
  previous = opened;
  previousRun = recipe.run;
  await ringThen(recipe);
}

/** Ring the recipe's target, then run its `after` step unless superseded. */
async function ringThen(recipe: Recipe): Promise<void> {
  void app.spotlight(recipe.ring);
  if (!recipe.after) return;
  const token = showToken;
  await sleep(AFTER_MS);
  if (token === showToken) await recipe.after();
}

// Helpers for the recipe modules (recipesTable.ts, recipesHistory.ts). They
// only call these from inside recipes, so the import cycle is harmless.
export {
  app,
  BILLING,
  open,
  openSample,
  openSampleCsv,
  runAndRingResults,
  SHOP,
  sleep,
  store,
  waitFor,
};
