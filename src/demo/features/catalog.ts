// The feature list, as data. One source for two places:
// - the demo desktop's Features window (with "Show me" buttons, via `demo`);
// - the static page HTML (search engines, phones), written in at build time
//   by vite.demo.config.ts.
// Pure data: no browser or app imports, so the Vite config can load it.
//
// The items are the v1 landing page's "Big list of features", word for word
// (168 in 12 sections: v1's 172 minus "MongoDB connection-string parsing",
// which "Paste a connection URL…" already covers; v1's open-a-file pair and
// its quick-search / command-palette pair and its two Debug items each merged
// into one); keep the two
// in step when features are added.
//
// Text may mark inline code with backticks (`⌘K`), or double backticks when the
// code itself contains one (``Ctrl+` ``). `demo` names a recipe in
// recipes.ts; items without one are desktop-only and say so in the window.

export interface FeatureItem {
  text: string;
  demo?: string;
}

export interface FeatureGroup {
  id: string;
  title: string;
  /** Material Symbols name for the window's group rail. */
  icon: string;
  /** Rail tile colour. */
  tint: string;
  items: FeatureItem[];
}

export const FEATURE_GROUPS: FeatureGroup[] = [
  {
    id: "connect",
    title: "Connect",
    icon: "power",
    tint: "#2dd4a7",
    items: [
      {
        text: "Easily connect with SSL/TLS — `prefer`, `require`, `verify-full`",
        demo: "newConnectionTls",
      },
      { text: "Connect through SSH tunnels (password or private key)", demo: "newConnectionSsh" },
      {
        text: "Sixteen engines supported, side by side — CSV files among them",
        demo: "newConnection",
      },
      {
        text: "Open a SQLite, CSV or TSV file straight from disk — a CSV or TSV opens as its own workspace, profiled, quality-checked and queryable with SQL",
        demo: "openFile",
      },
      {
        text: "Double-click a `.db`, `.sqlite` or `.sql` file in Finder, Explorer or your file manager",
      },
      {
        text: "Paste a connection URL or ODBC string and have the fields filled in",
        demo: "newConnectionUrl",
      },
      {
        text: "AWS profile, static-key or local-endpoint auth for DynamoDB",
        demo: "newConnectionDynamo",
      },
      { text: "Secrets in the OS keychain — never in a config file" },
      { text: "Project folders for connections, drag cards between them", demo: "connectFolders" },
      { text: "Filter your saved connections as you type", demo: "connectFilter" },
      {
        text: "Search the engines in New connection by name or type — `mongo`, `key-value`",
        demo: "engineSearch",
      },
      { text: "Mark a connection production — writes then ask first", demo: "newConnectionEnv" },
      {
        text: "Configurable connect timeout, so a bad host can't hang you",
        demo: "settingsTimeout",
      },
      {
        text: "Export connections as an encrypted bundle and import them on another machine — Argon2id + AES-256-GCM behind your passphrase",
        demo: "exportBundle",
      },
    ],
  },
  {
    id: "workspace",
    title: "Workspace & UI",
    icon: "dashboard",
    tint: "#60a5fa",
    items: [
      { text: "Multiple live connections as colored, renamable workspaces", demo: "workspaces" },
      {
        text: "Drag workspaces in the rail to put them in your own order",
        demo: "workspaces",
      },
      {
        text: "Open a schema, keyspace or database as its own sub-workspace — same connection, nested in the rail, with its own tabs",
        demo: "subWorkspace",
      },
      {
        text: "Sub-workspaces start temporary and close with their parent — `⌘`-click the tile to keep one",
        demo: "subWorkspaceKeep",
      },
      {
        text: "Lock a workspace read-only — every write affordance hides and the core refuses the command",
        demo: "newConnectionReadOnly",
      },
      { text: "Tabbed interface, one tab set per workspace", demo: "tabs" },
      { text: "Saves tabs between sessions — reopen a connection, get its tabs back" },
      {
        text: "Global quick search and command palette: jump to any table or run any menu command with `⌘K`, so any action is a few keystrokes away",
        demo: "palette",
      },
      {
        text: "Search a pasted value across every table in a database — right-click it in the sidebar, match exactly or anywhere in a value",
        demo: "valueSearch",
      },
      {
        text: "Jump between schemas from the sidebar switcher, with system schemas one opt-in away",
        demo: "schemaSwitcher",
      },
      {
        text: "Brainstorm board: a free-form canvas per schema for notes, diagrams and draft tables",
        demo: "board",
      },
      {
        text: "Brainstorm board inspector folds into an icon rail with floating drawers — or pin it to dock",
        demo: "boardRail",
      },
      {
        text: "Collapse the left sidebar with `⌘B` — drag or double-click the edge to bring it back",
        demo: "sidebarCollapse",
      },
      {
        text: "Data masking for screen sharing: hide emails, phone numbers and tokens in every grid with `⇧⌘M`",
        demo: "masking",
      },
      {
        text: "Choose what masking hides — names and addresses, or your own column list like `salary, *_note` — and reveal one column from its header",
        demo: "settingsMasking",
      },
      {
        text: "16 themes including three light ones and two glass materials, plus accent, fonts, size and density",
        demo: "settings",
      },
      {
        text: "8 interface languages — English, বাংলা, Español, Deutsch, 日本語, 简体中文, 繁體中文, العربية",
        demo: "settingsLanguage",
      },
      {
        text: "Full right-to-left layout for Arabic — SQL, data and identifiers stay left-to-right",
        demo: "settingsLanguage",
      },
      {
        text: "Region-aware dates, numbers, 12/24-hour clock and first day of the week",
        demo: "settingsLanguage",
      },
      {
        text: "Switch language from any workspace in one click — no restart",
        demo: "languageChip",
      },
      { text: "Keyboard-first: `⌘↩` run, `⌘S` save, `⌘,` settings, ``Ctrl+` `` terminal" },
      { text: "System tray, native window controls, auto-update" },
      {
        text: "ByteTable's own CPU and memory in the status bar — see what the app costs you",
        demo: "appMetrics",
      },
      {
        text: "Report an issue from inside the app, with the environment prefilled",
        demo: "reportIssue",
      },
    ],
  },
  {
    id: "sql",
    title: "SQL editor",
    icon: "code",
    tint: "#a78bfa",
    items: [
      { text: "Code highlighting (CodeMirror 6)", demo: "query" },
      { text: "Schema-aware autocomplete — tables, columns, keys", demo: "autocomplete" },
      {
        text: "Per-engine SQL dialect — keywords, functions and highlighting match the connection",
        demo: "mysqlQuery",
      },
      {
        text: "Multi-cursor editing — `⌥`-click for extra cursors, `⌥`-drag for a column selection",
        demo: "multiCursor",
      },
      { text: "Optional vim keybindings in the SQL editor", demo: "vimMode" },
      {
        text: "Run the statement at the caret, the selection, or the whole buffer",
        demo: "runQuery",
      },
      {
        text: "An `UPDATE` or `DELETE` with no `WHERE`, a `TRUNCATE` or a `DROP` asks first, and says exactly what it would change",
        demo: "riskyRun",
      },
      {
        text: "Query parameters — `:name`, `${name}` or `?` — prompted for when you run, and safely quoted",
        demo: "params",
      },
      {
        text: "Snippet library: save reusable SQL, insert it from autocomplete or the Query menu",
        demo: "snippets",
      },
      { text: "One-click SQL formatter", demo: "formatter" },
      {
        text: "Run history for the whole workspace, capped where you want it, from the tab strip",
        demo: "runHistory",
      },
      { text: "Saved queries — global, or scoped to one connection", demo: "savedQueries" },
      {
        text: "Open saved queries from the tab strip; saving updates the one you loaded",
        demo: "savedFromStrip",
      },
      {
        text: "Schedule saved queries — every few minutes, daily, weekly or monthly — and write each result to a folder as CSV or JSON",
        demo: "schedules",
      },
      {
        text: "Scheduled checks: a query should return no rows, at most or at least N — see the failing rows, get notified only when it starts failing or recovers, and a badge on the rail",
        demo: "scheduledCheck",
      },
      {
        text: "Debug mode: step through a query in the order the database runs it (`F10`) and see the rows left after each join, filter, group and limit — with where rows go: joins that drop or repeat rows, a condition that removes nothing, a `LIMIT` with no `ORDER BY`",
        demo: "debug",
      },
      {
        text: "Debug an `UPDATE` or `DELETE` as a dry run: see exactly which rows it would change, with nothing changed",
        demo: "debugDryRun",
      },
      {
        text: "Chart a result as bars, a line or a donut — pick the label and value columns, combine repeats with sum, average, min or max",
        demo: "chart",
      },
      {
        text: "Explain panel with the engine's real plan — table, tree and raw server output — plus a written-vs-run minimap",
        demo: "explain",
      },
      { text: "Editor font zoom and ligature toggle", demo: "settingsFonts" },
      {
        text: "Sortable query result tables — click a header, NULLs sink to the bottom",
        demo: "sortResults",
      },
      {
        text: "Download query results as CSV — selected rows or all, in the sorted order",
        demo: "csvExport",
      },
      {
        text: "A failed result tab points straight at the statement that failed",
        demo: "failedStatement",
      },
      { text: "Open a JSON or binary result cell in a read-only viewer", demo: "jsonViewer" },
    ],
  },
  {
    id: "notebooks",
    title: "Notebooks",
    icon: "menu_book",
    tint: "#f472b6",
    items: [
      {
        text: "Notes, queries and results in one notebook — saved as a plain Markdown file you can read anywhere",
        demo: "notebook",
      },
      {
        text: "Markdown notes between query cells; run a cell with `⌘↩`, or run all from top to bottom",
        demo: "notebookCells",
      },
      {
        text: "Run all only reads — statements that change data are skipped, and running one yourself shows how many rows it affects first",
        demo: "notebookRunAll",
      },
      { text: "Keep results in the file, so a notebook can be read without connecting" },
      { text: "The file stores the connection's name, never its password — share it as-is" },
      {
        text: "See and edit the raw Markdown file side by side, and start from an example notebook",
        demo: "notebookRaw",
      },
    ],
  },
  {
    id: "ai",
    title: "AI assistant (opt-in)",
    icon: "auto_awesome",
    tint: "#fbbf24",
    items: [
      {
        text: "Opt-in and off by default — switched on per connection, and never on with no workspace open",
        demo: "aiOptIn",
      },
      {
        text: "Bring your own model: Ollama, LM Studio, any OpenAI-compatible URL, or your own Anthropic / OpenAI-compatible key (Groq, OpenRouter, …)",
        demo: "aiModels",
      },
      {
        text: "Write SQL from plain language, then refine it with follow-ups — “only Germany”, “top 5”",
        demo: "aiAsk",
      },
      {
        text: "Works on every engine: SQL, CQL for Cassandra, PartiQL for DynamoDB, MongoDB shell, Typesense, Consul and Elasticsearch HTTP, Redis commands and the MinIO console — placed on the terminal's prompt line, never run for you",
        demo: "aiEngines",
      },
      {
        text: "Explain a query or its plan, suggest an index, and fix a failed statement with a one-line diff",
        demo: "aiFix",
      },
      {
        text: "`@table` mentions focus what's sent; `/` opens commands and switches models",
        demo: "aiMentions",
      },
      {
        text: "Structure, not data: table and column names only — rows need a per-message switch, and never leave a production workspace",
        demo: "aiRows",
      },
      {
        text: "See the exact prompt before it's sent, and keep a local log of every prompt",
        demo: "aiReview",
      },
      {
        text: "Generated SQL is checked against your real schema — and nothing runs until you press Run",
        demo: "aiValidate",
      },
      {
        text: "Production workspaces stay locked until you allow one by typing its name",
        demo: "aiLock",
      },
      {
        text: "Chat sessions per workspace, with history; API keys live in the OS keychain",
        demo: "aiSessions",
      },
      {
        text: "Agent access (alpha): let Claude Code, Cursor and other AI agents read your databases through a local MCP server — off by default, chosen per connection, with sensitive values masked and every change waiting for your approval",
        demo: "agentSettings",
      },
    ],
  },
  {
    id: "data",
    title: "Table data",
    icon: "table",
    tint: "#34d399",
    items: [
      { text: "View table data in a virtualized grid with server-side paging", demo: "grid" },
      {
        text: "Open the same table in a second tab, with its own filters and sort",
        demo: "secondTab",
      },
      { text: "Sortable columns, pickable columns, rows-per-page footer", demo: "gridControls" },
      {
        text: "Stackable filter builder — 13 operators, plus a raw `WHERE` escape hatch",
        demo: "filterBuilder",
      },
      { text: "See the exact SQL a filter will run before it runs", demo: "filterPreview" },
      { text: "Inline-editing of table data", demo: "inlineEdit" },
      {
        text: "Stage changes before applying — edits and new rows commit in one batch",
        demo: "stagedBatch",
      },
      { text: "Review the batch SQL before it touches production", demo: "reviewBatch" },
      {
        text: "Staged edits live per tab — unsaved tabs are marked, and one tool discards them all",
        demo: "discardAll",
      },
      {
        text: "Clickable foreign keys — peek the referenced row, or open it filtered",
        demo: "fkPeek",
      },
      {
        text: "Column insights from any header: distinct, nulls, min/max/avg and a top-5",
        demo: "insights",
      },
      {
        text: "Insights respect the filter you're looking at, not the whole table",
        demo: "insightsFiltered",
      },
      {
        text: "Output data formatting: JSON tree editor, `BINARY(16)` as UUID, date/time pickers",
        demo: "formats",
      },
      { text: "Row inspector, and copy any cell value", demo: "inspector" },
      { text: "Right-click any row to duplicate, copy or export just that row", demo: "rowMenu" },
      { text: "New rows come pre-keyed — auto-increment, UUID or `BINARY(16)`", demo: "prekeyed" },
      {
        text: "Change history: every grid edit and data-changing statement is recorded, and can be undone or redone even after commit",
        demo: "historyLog",
      },
      {
        text: "Undo shows the exact statements first, runs as one transaction, and leaves alone rows something else has changed since",
        demo: "historyUndo",
      },
      {
        text: "History stays on your machine, with limits on how long and how much to keep, and a recording switch per connection",
        demo: "historySettings",
      },
    ],
  },
  {
    id: "schema",
    title: "Schema & structure",
    icon: "account_tree",
    tint: "#38bdf8",
    items: [
      {
        text: "Structure view: columns, indexes, foreign keys, referenced-by, DDL",
        demo: "structure",
      },
      {
        text: "Table overview: size, row estimate, keys and indexes at a glance",
        demo: "overview",
      },
      {
        text: "Alter existing tables — staged into reviewable `ALTER` statements",
        demo: "alterTable",
      },
      { text: "No-code table creator" },
      { text: "Easy auto-increment column creation" },
      { text: "Create & edit indexes" },
      { text: "Create & edit relations" },
      {
        text: "Object explorer: views, materialized views, functions, procedures, triggers",
        demo: "objects",
      },
      {
        text: "Select views, functions or triggers in the Object explorer and drop them in one go — the confirm lists every `DROP` statement, and production asks you to type the count",
        demo: "bulkDrop",
      },
      { text: "Empty a table or drop it outright, behind a confirm that shows the SQL" },
      {
        text: "Opt in to your engine's foreign-key override — `CASCADE`, or checks off for the statement",
      },
      { text: "Empty a schema, or delete the schema itself — type its name to arm it" },
      {
        text: "Interactive schema map: draggable ER diagram, movable FK edges, fit to view",
        demo: "map",
      },
      {
        text: "Smooth canvas navigation on every map and board — two-finger scroll or drag to pan, pinch or `⌘`/`Ctrl`-scroll to zoom around the cursor",
        demo: "map",
      },
      {
        text: "Minimap on every schema map (SQL, DynamoDB, MongoDB, Cassandra) and the brainstorm board — click to jump, drag to pan, hide when you don't need it",
        demo: "minimap",
      },
      { text: "Export the schema map to PNG or SVG" },
      {
        text: "Group tables into labelled frames on the map, recolour them, and draw edges between groups",
        demo: "mapGroups",
      },
      {
        text: "Fit the whole schema to the window, or zoom with `⌘`/`Ctrl` plus and minus",
        demo: "mapFit",
      },
      {
        text: "Schema diff for PostgreSQL, MySQL & SQLite — compare two connections, or two schemas in one",
      },
      { text: "Read the exact change DDL for a diff and copy it out" },
    ],
  },
  {
    id: "access",
    title: "Users & access",
    icon: "admin_panel_settings",
    tint: "#fb923c",
    items: [
      {
        text: "Privileges tab for PostgreSQL, MySQL, SQL Server & ClickHouse — users, roles and a grants matrix",
      },
      { text: "Switch between direct grants and effective ones inherited through roles" },
      { text: "Grant, revoke and deny from the matrix, staged and reviewed as SQL before it runs" },
      { text: "Create or drop users, roles and server logins" },
      { text: "Follows the workspace schema, with a switcher to look at any other" },
    ],
  },
  {
    id: "io",
    title: "Import & export",
    icon: "swap_vert",
    tint: "#94a3b8",
    items: [
      {
        text: "Copy a few rows from production into your own database — with every row they depend on, so all the links still work",
        demo: "copyRows",
      },
      {
        text: "Or copy a whole database: the newest rows of every table, or all of them — missing tables are created for you, even on another engine",
        demo: "copyWhole",
      },
      {
        text: "Emails, names, phone numbers and tokens are replaced before anything is written, and the same value always becomes the same made-up one",
        demo: "copyMasked",
      },
      { text: "Export tables to multiple formats — CSV, SQL, JSON" },
      { text: "Export a whole schema as one SQL file" },
      { text: "Import CSV or a `.sql` dump, with a per-table preview first" },
      { text: "Progress bars on long exports" },
      { text: "Generate realistic fake data into any table" },
    ],
  },
  {
    id: "nosql",
    title: "Beyond SQL",
    icon: "hub",
    tint: "#ef4444",
    items: [
      {
        text: "Redis keyspace browser: db0–db15, `SCAN` tree/flat list, TTL & memory info",
        demo: "redis",
      },
      {
        text: "Type-aware Redis editors for string, hash, list, set, zset and stream",
        demo: "redis",
      },
      { text: "Redis Cluster view: slot coverage, per-shard health and the keys each node owns" },
      { text: "DynamoDB: key schema + GSI/LSI, scan/query, JSON item editor, PartiQL console" },
      {
        text: "MongoDB: find with projection/sort, tree ⇄ table views, JSON schema validation",
        demo: "mongo",
      },
      {
        text: "MongoDB aggregation-pipeline builder and a real `executionStats` explain",
        demo: "mongo",
      },
      {
        text: "Drop a MongoDB database or collection, with stage examples and a highlighted editor",
      },
      { text: "Cassandra: CQL query builder with an explicit `ALLOW FILTERING` opt-in" },
      { text: "Per-query consistency level, secondary indexes and materialized views" },
      { text: "Cassandra system keyspaces, plus drop, truncate and empty from the workspace" },
      {
        text: "ClickHouse: `ENGINE`, sort key, partitions, data-skipping indexes, `ALTER … UPDATE`",
      },
      {
        text: "Typesense: relevance playground with a per-hit x-ray, facets, curation and typo budgets",
      },
      {
        text: "Consul: a key-value tree with a JSON, YAML and HCL editor, check-and-set saves and compare with an earlier value",
      },
      {
        text: "Consul services, nodes, health checks, intentions, sessions and ACL tokens, read-only",
      },
      {
        text: "Elasticsearch: build a Query DSL filter row by row, chart matches over time and edit documents with a guard against overwriting",
      },
      {
        text: "Elasticsearch: see why a cluster is yellow in plain words, and fix it with one click",
      },
      {
        text: "MinIO: browse buckets as columns, a list or a map sized by space, with previews, versions and share links",
      },
      {
        text: "MinIO uploads and downloads that pause and resume, in parts for large files",
      },
      {
        text: "MinIO bucket settings: public or private, versioning, clean-up rules and size limits",
      },
      {
        text: "Amazon S3 in the same object browser: AWS profiles with SSO, buckets in every region, storage classes, Glacier restores and Block public access",
      },
      {
        text: "Cloudflare R2 in the same object browser: public addresses, storage classes and location hints",
      },
      { text: "Single-table-design and collection schema maps for DynamoDB and MongoDB" },
    ],
  },
  {
    id: "ops",
    title: "Terminal & ops",
    icon: "terminal",
    tint: "#22d3ee",
    items: [
      { text: "Docked terminal panel, VS Code-style (``Ctrl+` ``)" },
      { text: "A real per-engine REPL: psql, mysql, sqlite3, `sqlcmd`, `clickhouse-client`" },
      { text: "redis-cli, mongosh, cqlsh and PartiQL for the non-relational engines" },
      {
        text: "An HTTP console for Typesense, Consul and Elasticsearch — paste a `curl` and it runs as-is",
      },
      { text: "A read-only MinIO console that finds files by name, size and age" },
      {
        text: "Live process list — see who is connected and what they're running",
        demo: "processes",
      },
      { text: "Kill a runaway session from the UI" },
      {
        text: "Engine dashboards: size, keyspace, ring and cluster health at a glance",
        demo: "redis",
      },
    ],
  },
  {
    id: "private",
    title: "Private by design",
    icon: "lock",
    tint: "#a3e635",
    items: [
      { text: "Local-first: every query runs from the Rust core on your machine" },
      { text: "The UI only ever sees opaque connection ids — never your credentials" },
      { text: "No account, no cloud sync, no telemetry" },
      {
        text: "The AI assistant is off until you turn it on, runs on a model you choose (local works offline), and sends structure — not data",
      },
      { text: "Native builds for macOS, Windows and Linux" },
      { text: "Apache 2.0 — and no feature is ever paywalled" },
    ],
  },
];

/**
 * The groups as the Features drawer lists them: v1's group order (Connect
 * first, the screen the demo opens on), with each group's runnable items
 * (▶ Show me) ahead of its desktop-only ones. The static page keeps v1's item
 * order as-is.
 */
export function windowGroups(): FeatureGroup[] {
  return FEATURE_GROUPS.map((g) => ({
    ...g,
    items: [...g.items.filter((i) => i.demo), ...g.items.filter((i) => !i.demo)],
  }));
}

/** Escape text for HTML and turn `code` spans into <code>. */
export function featureHtml(text: string): string {
  const escaped = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return escaped.replace(
    /``(.+?)``|`([^`]+)`/g,
    (_, dbl: string | undefined, single: string | undefined) =>
      `<code>${(dbl ?? single ?? "").trim()}</code>`,
  );
}
