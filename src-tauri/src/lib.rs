pub mod engines;
pub mod features;
pub mod shared;

use std::sync::Arc;

use tauri::menu::{CheckMenuItemBuilder, Menu, MenuBuilder, MenuItemBuilder, SubmenuBuilder};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, Runtime, WindowEvent};

use engines::cassandra::CassandraConnector;
use engines::clickhouse::ClickhouseConnector;
use engines::consul::ConsulConnector;
use engines::dynamo::DynamoConnector;
use engines::elasticsearch::ElasticsearchConnector;
use engines::minio::MinioConnector;
use engines::mongo::MongoConnector;
use engines::mssql::MssqlConnector;
use engines::mysql::MysqlConnector;
use engines::postgres::PostgresConnector;
use engines::r2::R2Connector;
use engines::redis::RedisConnector;
use engines::s3::S3Connector;
use engines::sqlite::SqliteConnector;
use engines::typesense::TypesenseConnector;
use features::connection_bundle::commands::ConnectionBundleState;
use features::connections::application::{ConnectionManager, ConnectorRegistry};
use features::connections::commands::ConnectionsState;
use features::connections::infrastructure::JsonFileConnectionRepository;
use features::connections::ports::ConnectionRepository;
use features::connections::secrets::{KeyringSecretStore, SecretStore};
use features::preferences::commands::PreferencesState;
use features::preferences::infrastructure::JsonFilePreferencesStore;
use features::saved_queries::commands::SavedQueriesState;
use features::saved_queries::infrastructure::JsonFileSavedQueryRepository;
use features::schedules::commands::SchedulesState;
use features::schedules::infrastructure::{JsonFileRunLogRepository, JsonFileScheduleRepository};
use features::schedules::ports::{RunLogRepository, ScheduleRepository};
use features::schema_map::commands::SchemaMapState;
use features::schema_map::infrastructure::JsonFileMapLayoutRepository;
use features::settings::commands::SettingsState;
use features::settings::infrastructure::JsonFileSettingsStore;
use features::snippets::commands::SnippetsState;
use features::snippets::infrastructure::JsonFileSnippetRepository;
use shared::engine::Engine;

/// Bring the main window back to the foreground (from hidden/minimized tray state).
fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        #[cfg(target_os = "macos")]
        let _ = app.set_activation_policy(tauri::ActivationPolicy::Regular);
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// Tray left-click toggles the window: hide it if it's up front, otherwise restore it.
fn toggle_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let visible = window.is_visible().unwrap_or(false);
        let minimized = window.is_minimized().unwrap_or(false);
        if visible && !minimized {
            let _ = window.hide();
            #[cfg(target_os = "macos")]
            let _ = app.set_activation_policy(tauri::ActivationPolicy::Accessory);
        } else {
            #[cfg(target_os = "macos")]
            let _ = app.set_activation_policy(tauri::ActivationPolicy::Regular);
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
        }
    }
}

/// One saved connection as the tray's Workspaces submenu needs it: the
/// registry id (the menu-item payload), its display name, and whether a
/// workspace is currently open for it (so the item shows a check). The
/// frontend computes `open` by matching open workspaces to their saved id and
/// pushes the whole list via `tray_update` whenever it changes.
#[derive(serde::Deserialize)]
pub struct TrayWorkspace {
    id: String,
    name: String,
    open: bool,
}

/// The tray menu's own labels, already localized by the renderer (M31).
///
/// The tray is built in Rust, where the i18n layer does not reach, so the
/// frontend sends the four strings alongside the workspace list on every
/// `tray_update` — including after a language switch. Each field defaults to
/// its English text, which is what the startup build (before the renderer is
/// alive) and any older/partial payload get.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrayLabels {
    #[serde(default = "default_tray_show")]
    show: String,
    #[serde(default = "default_tray_workspaces")]
    workspaces: String,
    #[serde(default = "default_tray_no_connections")]
    no_connections: String,
    #[serde(default = "default_tray_quit")]
    quit: String,
}

fn default_tray_show() -> String {
    "Show ByteTable".to_string()
}
fn default_tray_workspaces() -> String {
    "Workspaces".to_string()
}
fn default_tray_no_connections() -> String {
    "No saved connections".to_string()
}
fn default_tray_quit() -> String {
    "Quit ByteTable".to_string()
}

impl Default for TrayLabels {
    fn default() -> Self {
        Self {
            show: default_tray_show(),
            workspaces: default_tray_workspaces(),
            no_connections: default_tray_no_connections(),
            quit: default_tray_quit(),
        }
    }
}

/// Build the tray's right-click menu: Show, a "Workspaces" submenu (one
/// checkable item per saved connection — checked = a workspace is open for
/// it), then Quit. Reused at startup (empty list) and on every `tray_update`.
/// Workspace items carry the id `ws:<connectionId>`; the menu-event handler
/// strips that prefix to know which connection was picked.
///
/// Item IDs are never localized — the event handler matches on them.
fn build_tray_menu<R: Runtime, M: Manager<R>>(
    manager: &M,
    workspaces: &[TrayWorkspace],
    labels: &TrayLabels,
) -> tauri::Result<Menu<R>> {
    let show = MenuItemBuilder::with_id("show", &labels.show).build(manager)?;
    let quit = MenuItemBuilder::with_id("quit", &labels.quit).build(manager)?;

    let mut ws_sub = SubmenuBuilder::new(manager, &labels.workspaces);
    if workspaces.is_empty() {
        // A disabled placeholder so the submenu is never empty/confusing.
        let none = MenuItemBuilder::with_id("ws-none", &labels.no_connections)
            .enabled(false)
            .build(manager)?;
        ws_sub = ws_sub.item(&none);
    } else {
        for w in workspaces {
            let item = CheckMenuItemBuilder::with_id(format!("ws:{}", w.id), &w.name)
                .checked(w.open)
                .build(manager)?;
            ws_sub = ws_sub.item(&item);
        }
    }
    let ws_menu = ws_sub.build()?;

    MenuBuilder::new(manager)
        .item(&show)
        .item(&ws_menu)
        .separator()
        .item(&quit)
        .build()
}

/// Rebuild the tray menu from the frontend's current saved-connection list.
/// The tray-icon's menu-event handler (registered once at build) keeps working
/// across `set_menu`, so this only swaps the menu contents.
#[tauri::command]
fn tray_update(
    app: AppHandle,
    workspaces: Vec<TrayWorkspace>,
    labels: Option<TrayLabels>,
) -> Result<(), String> {
    let tray = app
        .tray_by_id("main-tray")
        .ok_or_else(|| "tray icon not found".to_string())?;
    let labels = labels.unwrap_or_default();
    let menu = build_tray_menu(&app, &workspaces, &labels).map_err(|e| e.to_string())?;
    tray.set_menu(Some(menu)).map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
fn hide_to_tray(app: AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("main") {
        window.hide().map_err(|e| e.to_string())?;
        #[cfg(target_os = "macos")]
        let _ = app.set_activation_policy(tauri::ActivationPolicy::Accessory);
    }
    Ok(())
}

/// macOS window-chrome hook for the custom title bar (spec §1). The macOS window
/// is configured statically (`tauri.macos.conf.json`) as an opaque, natively
/// decorated window with a hiddenInset ("Overlay") title bar — the OS draws the
/// traffic lights and rounds the corners, our custom bar overlays the inset
/// area. There is no runtime chrome switch, so this is a no-op kept only so the
/// renderer's settings-apply call has a stable target. No-op off macOS too.
#[tauri::command]
fn set_mac_chrome(_app: AppHandle, _mode: String) -> Result<(), String> {
    Ok(())
}

/// One-time migration of the local data directory after the bundle identifier
/// changed from `com.bytetable.app` to `com.bytetable.desktop` — the `.app`
/// suffix collides with the macOS application-bundle extension (signing /
/// notarization). Tauri keys `app_config_dir()` on the identifier, so without
/// this a user updating from an old build would land in a fresh, empty data dir
/// and appear to "lose" their saved connections, settings, saved queries and
/// schema-map layouts (the OS-keychain secrets survive untouched — their
/// service name is the constant `"ByteTable"`, not the identifier).
///
/// The legacy dir is a sibling of the new one under the same platform base
/// (`~/Library/Application Support/` on macOS, `~/.config/` on Linux,
/// `%APPDATA%` on Windows), so it is resolved by name. Files are COPIED, not
/// moved, so an old build keeps working if the user downgrades. A `.migrated`
/// sentinel makes this idempotent: it never re-copies over data the user has
/// since changed in the new build (e.g. after deleting every connection).
///
/// Migration failures are logged, never fatal — a data-carry-over hiccup must
/// not stop the app from launching.
fn migrate_legacy_config_dir(new_dir: &std::path::Path) {
    const LEGACY_IDENTIFIER: &str = "com.bytetable.app";

    let Some(old_dir) = new_dir.parent().map(|p| p.join(LEGACY_IDENTIFIER)) else {
        return;
    };
    // Nothing to carry over: identifier unchanged, or the old build never ran.
    if old_dir == new_dir || !old_dir.is_dir() {
        return;
    }
    let sentinel = new_dir.join(".migrated");
    if sentinel.exists() {
        return;
    }
    if let Err(e) = std::fs::create_dir_all(new_dir) {
        eprintln!("config migration: could not create {new_dir:?}: {e}");
        return;
    }

    let entries = match std::fs::read_dir(&old_dir) {
        Ok(entries) => entries,
        Err(e) => {
            eprintln!("config migration: could not read {old_dir:?}: {e}");
            return;
        }
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        // Skip hidden files and the JSON stores' atomic-write temp files.
        if name.starts_with('.') || name.ends_with(".tmp") {
            continue;
        }
        let dest = new_dir.join(name);
        // Never clobber data the new build already owns.
        if dest.exists() {
            continue;
        }
        if let Err(e) = std::fs::copy(&path, &dest) {
            eprintln!("config migration: failed to copy {name}: {e}");
        }
    }

    // Best-effort: record completion so we never copy again.
    let _ = std::fs::write(&sentinel, b"com.bytetable.app -> com.bytetable.desktop\n");
}

/// Every engine's connector, registered once — the app's composition root and
/// the headless MCP server (`bytetable mcp`) build the same set.
fn connector_registry() -> ConnectorRegistry {
    let mut registry = ConnectorRegistry::new();
    registry.register(Engine::Sqlite, Arc::new(SqliteConnector));
    registry.register(Engine::Postgres, Arc::new(PostgresConnector));
    registry.register(Engine::Mysql, Arc::new(MysqlConnector));
    // SQL Server (M21): a fourth relational engine (T-SQL, `tiberius`
    // TDS driver). Its connector returns an `OpenConnection::Sql`, so it
    // flows through the same relational workspace host as Postgres/MySQL/
    // SQLite — only the dialect differs.
    registry.register(Engine::Mssql, Arc::new(MssqlConnector));
    // Redis (M13): a key-value engine. Its connector returns an
    // `OpenConnection::Kv`, kept apart from the SQL connections by the
    // manager's `get_sql` / `get_kv` kind seam.
    registry.register(Engine::Redis, Arc::new(RedisConnector));
    // DynamoDB (M17): a document-store engine. Its connector returns an
    // `OpenConnection::Document`, kept apart from SQL and Redis by the
    // manager's `get_document` kind seam.
    registry.register(Engine::Dynamodb, Arc::new(DynamoConnector));
    // MongoDB (M18): a document database. Its connector returns an
    // `OpenConnection::Mongo`, kept apart from SQL / Redis / DynamoDB by
    // the manager's `get_mongo` kind seam.
    registry.register(Engine::Mongodb, Arc::new(MongoConnector));
    // Cassandra (M19): a wide-column engine. Its connector returns an
    // `OpenConnection::WideColumn`, kept apart from SQL / Redis /
    // DynamoDB / MongoDB by the manager's `get_wide_column` kind seam.
    registry.register(Engine::Cassandra, Arc::new(CassandraConnector));
    // ClickHouse (M25): a columnar OLAP engine. Relational (SQL) — its
    // connector returns an `OpenConnection::Sql`, so it flows through the
    // same relational workspace host as Postgres/MySQL/SQLite/SQL Server;
    // only the dialect differs (ENGINE + ORDER BY DDL, `system.*`
    // catalog, `ALTER TABLE … UPDATE/DELETE` mutations). Reached over the
    // ClickHouse HTTP interface by the `reqwest`-based adapter.
    registry.register(Engine::Clickhouse, Arc::new(ClickhouseConnector));
    // Typesense (M30): a search engine. Its connector returns an
    // `OpenConnection::Search`, kept apart from every other family by
    // the manager's `get_search` kind seam. Reached over the Typesense
    // HTTP API by the `reqwest`-based adapter, like ClickHouse.
    registry.register(Engine::Typesense, Arc::new(TypesenseConnector));
    // Consul: a key-value store beside a service catalog. Its connector
    // returns an `OpenConnection::Registry`, kept apart from every
    // other family by the manager's `get_registry` kind seam. Reached
    // over the Consul HTTP API by the `reqwest`-based adapter.
    registry.register(Engine::Consul, Arc::new(ConsulConnector));
    // MinIO and other S3-compatible stores: buckets of files. Its
    // connector returns an `OpenConnection::Object`, kept apart from
    // every other family by the manager's `get_object_store` seam.
    registry.register(Engine::Minio, Arc::new(MinioConnector));
    // Amazon S3: the same adapter, one client per region.
    registry.register(Engine::S3, Arc::new(S3Connector));
    // Cloudflare R2: the same adapter, on Cloudflare's endpoint.
    registry.register(Engine::R2, Arc::new(R2Connector));
    // Elasticsearch: indices, data streams and aliases over its REST API.
    registry.register(Engine::Elasticsearch, Arc::new(ElasticsearchConnector));
    registry
}

/// The app's config directory, worked out without a running Tauri app — for
/// the headless MCP server, which has no `AppHandle` to ask.
///
/// Must resolve to the same place as `app.path().app_config_dir()`, which is
/// the platform config base joined with the bundle identifier:
/// `~/Library/Application Support/` on macOS, `%APPDATA%` on Windows, and
/// `$XDG_CONFIG_HOME` (or `~/.config`) elsewhere.
fn headless_config_dir() -> Option<std::path::PathBuf> {
    const IDENTIFIER: &str = "com.bytetable.desktop";
    let env_dir = |key: &str| {
        std::env::var_os(key)
            .filter(|v| !v.is_empty())
            .map(std::path::PathBuf::from)
    };
    let base = if cfg!(target_os = "macos") {
        env_dir("HOME")?.join("Library").join("Application Support")
    } else if cfg!(target_os = "windows") {
        env_dir("APPDATA")?
    } else {
        // An XDG base must be absolute; a relative one is ignored, per the spec.
        match env_dir("XDG_CONFIG_HOME").filter(|p| p.is_absolute()) {
            Some(dir) => dir,
            None => env_dir("HOME")?.join(".config"),
        }
    };
    Some(base.join(IDENTIFIER))
}

/// `bytetable mcp`: serve the MCP protocol on stdio, with no window (ADR-0055).
///
/// A composition root of its own, beside the app's: the same connection
/// registry, keychain and settings file, read by a process the agent's client
/// started. It exits when the client closes stdin.
///
/// With agent access off it does not serve at all — it says where the switch
/// is and exits, so a client configured while the feature is off is offered no
/// tool rather than a list of tools that all refuse.
fn run_mcp() -> std::process::ExitCode {
    use features::agent_access::application::Gateway;
    use features::agent_access::infrastructure::{
        DirPendingStore, JsonFileLevelStore, JsonlActivityLog,
    };
    use features::agent_access::server;

    let Some(config_dir) = headless_config_dir() else {
        eprintln!("ByteTable: could not find the configuration directory.");
        return std::process::ExitCode::FAILURE;
    };
    let gateway = Gateway::new(
        Arc::new(JsonFileConnectionRepository::new(
            config_dir.join("connections.json"),
        )),
        Box::new(JsonFileSettingsStore::new(config_dir.join("settings.json"))),
        Arc::new(JsonFileLevelStore::new(
            config_dir.join("agent_access.json"),
        )),
        Arc::new(JsonlActivityLog::new(
            config_dir.join("agent_activity.jsonl"),
        )),
        Arc::new(DirPendingStore::new(config_dir.join("agent_pending"))),
        connector_registry(),
        Arc::new(KeyringSecretStore::new()),
    );
    if !gateway.settings().agent.mcp_on {
        eprintln!(
            "ByteTable: agent access is turned off. Turn it on in ByteTable under \
             Settings > Agent access, then start this again."
        );
        return std::process::ExitCode::FAILURE;
    }
    gateway.prune_log();
    server::serve(&gateway);
    std::process::ExitCode::SUCCESS
}

/// The process entry point: the MCP server when started as `bytetable mcp`,
/// the desktop app otherwise.
pub fn main_entry() -> std::process::ExitCode {
    if std::env::args().nth(1).as_deref() == Some("mcp") {
        return run_mcp();
    }
    run();
    std::process::ExitCode::SUCCESS
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // WebKitGTK (Linux Tauri webview) on X11 has a broken accelerated-compositing
    // path: virtualized data-grid rows are absolutely positioned and moved with
    // `transform: translateY`, and the DMABUF renderer fails to repaint the
    // transformed layers on fast scroll. The result is stale tiles — "ghost rows"
    // and columns that appear swapped for a few rows (the prior row's text bleeds
    // through), plus a blank/laggy grid while scrolling. Hovering a cell forces a
    // local repaint and the row "fixes itself", proving the DOM is correct and the
    // fault is purely in the native compositor. The opaque `background` on `.dg-tr`
    // (see DataGrid.css) only partially masks it because the child text layers are
    // still not repainted.
    //
    // Disabling the DMABUF renderer forces WebKitGTK onto a repaint path that works.
    // Gated to Linux + X11 only: Wayland and macOS repaint correctly and keep full
    // GPU compositing. Must run before the webview is created (i.e. before the
    // Tauri builder), because WebKitGTK reads these env vars at webview init.
    #[cfg(target_os = "linux")]
    {
        let is_x11 = std::env::var("XDG_SESSION_TYPE")
            .map(|s| s.eq_ignore_ascii_case("x11"))
            .unwrap_or(false)
            // Fallback for sessions that don't set XDG_SESSION_TYPE: DISPLAY set
            // and no Wayland socket => X11.
            || (std::env::var_os("WAYLAND_DISPLAY").is_none()
                && std::env::var_os("DISPLAY").is_some());
        if is_x11 {
            // Primary fix: disable the DMABUF renderer.
            std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
            // Fallback: if tearing persists on some X11 drivers, also disabling
            // compositing mode resolves it (heavier — drops GPU compositing).
            // Uncomment to enable; kept off by default so the DMABUF fix can be
            // validated as a single variable first.
            // std::env::set_var("WEBKIT_DISABLE_COMPOSITING_MODE", "1");
        }
    }

    tauri::Builder::default()
        // Object previews: the page asks this scheme and Rust makes the S3
        // request, so no remote host has to be allowed in the CSP.
        .register_asynchronous_uri_scheme_protocol(
            features::object_store::preview::SCHEME,
            |ctx, request, responder| {
                let app = ctx.app_handle().clone();
                tauri::async_runtime::spawn(async move {
                    responder.respond(features::object_store::preview::serve(app, request).await);
                });
            },
        )
        // Managed HERE, on the builder, NOT in `setup` — and that is load-
        // bearing. macOS delivers the "open these documents" Apple Event
        // BEFORE the setup hook runs, so a double-clicked database reaches
        // `RunEvent::Opened` while setup has not yet managed anything. With
        // `panic = "abort"` in the release profile, the `state()` panic that
        // caused was an instant crash on every cold open.
        .manage(features::file_open::PendingOpens::default())
        .manage(features::query_debug::commands::QueryDebugState::default())
        .manage(features::result_compare::commands::CompareState::default())
        .manage(features::notebooks::commands::NotebooksState::default())
        .plugin(tauri_plugin_os::init())
        // Single-instance guard (MUST be the first plugin registered): a second
        // launch — e.g. clicking the AppImage again — does not spawn another
        // process; instead this callback fires in the already-running instance
        // and brings its window to the front.
        // The `args` are load-bearing on Windows/Linux: double-clicking a
        // database while ByteTable is already running starts a second process
        // whose argv holds the path, and this callback is where that argv
        // reaches the instance that will actually open it.
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            show_main_window(app);
            features::file_open::queue_open(app, features::file_open::paths_from_args(args));
        }))
        // Opener plugin: lets the frontend open external links (donate modal)
        // in the OS default browser. Scoped to https URLs in
        // capabilities/default.json.
        .plugin(tauri_plugin_opener::init())
        // Dialog plugin: native file pickers — `dialog:allow-open` ("Open
        // SQLite file…" on the connect screen) and `dialog:allow-save` (the
        // M9 schema-map "Export diagram…" save dialog) are granted in
        // capabilities/default.json.
        .plugin(tauri_plugin_dialog::init())
        // Clipboard plugin: a NATIVE clipboard read for the data-file sheet's
        // "Paste from clipboard" button. The webview's own
        // `navigator.clipboard.readText()` makes macOS pop a second "Paste"
        // bubble the user has to click; reading through the OS does not. Only
        // `clipboard-manager:allow-read-text` is granted.
        .plugin(tauri_plugin_clipboard_manager::init())
        // Updater + process plugins: the renderer checks GitHub releases for a
        // newer signed build, downloads/installs it, and relaunches. Updater is
        // desktop-only (no-op target on mobile, which we don't ship).
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        // OS notifications for scheduled checks. Sent from Rust only (the
        // schedules slice's `run_one`), so the renderer is granted no
        // notification permission.
        .plugin(tauri_plugin_notification::init())
        .setup(|app| {
            // Composition root: the only place concrete adapters are chosen.
            let config_dir = app.path().app_config_dir()?;

            // One-time carry-over of local data after the bundle identifier
            // changed (`com.bytetable.app` -> `com.bytetable.desktop`). Must run
            // before any store below reads `config_dir`, so a user updating from
            // an old build sees their existing connections/settings/queries.
            migrate_legacy_config_dir(&config_dir);

            let store = JsonFilePreferencesStore::new(config_dir.join("preferences.json"));
            app.manage(PreferencesState::new(Box::new(store)));

            // Settings slice (M20): the full theme/font/size/behavior contract.
            // localStorage in the renderer is the source of truth; this JSON
            // file is a mirror so settings survive a localStorage clear and are
            // editable as a file.
            let settings_store = JsonFileSettingsStore::new(config_dir.join("settings.json"));
            app.manage(SettingsState::new(Box::new(settings_store)));

            // Assistant slice (M44): model providers over one HTTP client, API
            // keys in the OS keychain under their own service, and the local
            // prompt log beside the other app data.
            let data_dir = app
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| config_dir.clone());
            // The change history (M48): a local file, never sent anywhere.
            app.manage(features::change_history::commands::HistoryState {
                store: features::change_history::store::HistoryStore::open(
                    &data_dir.join("change-history.db"),
                )?,
            });
            app.manage(features::assistant::commands::AssistantState::new(
                Box::new(features::assistant::application::HttpProviderFactory::new(
                    features::assistant::infrastructure::http_client(),
                )),
                Arc::new(
                    features::connections::secrets::KeyringSecretStore::with_service(
                        features::assistant::infrastructure::KEYCHAIN_SERVICE,
                    ),
                ),
                Box::new(features::assistant::infrastructure::JsonKeyIndex::new(
                    data_dir.join("assistant-keys.json"),
                )),
                Box::new(features::assistant::infrastructure::JsonlPromptLog::new(
                    data_dir.join("assistant-log.jsonl"),
                )),
            ));

            // Connections slice: JSON registry + per-engine connectors.
            // Every engine now has a registered connector: SQLite (rusqlite),
            // Postgres (M12 Task 1, sqlx) and MySQL (M12 Task 2, sqlx). An
            // unregistered engine would get a human "arrives in a later
            // milestone" error, but none remain.
            // Built as `Arc`s because the connection-bundle slice (M40) shares
            // these very instances — one registry adapter and, crucially, ONE
            // `KeyringSecretStore`, so its keychain cache (and the macOS access
            // prompts it suppresses) is shared rather than duplicated.
            let repository: Arc<dyn ConnectionRepository> = Arc::new(
                JsonFileConnectionRepository::new(config_dir.join("connections.json")),
            );
            let secret_store: Arc<dyn SecretStore> = Arc::new(KeyringSecretStore::new());
            let registry = connector_registry();

            // Agent access (ADR-0055): the app never serves an agent itself.
            // It shares files with the `bytetable mcp` process — levels, the
            // activity log, and the changes agents proposed — and it is the
            // only place an approved change runs.
            {
                use features::agent_access::application::approval::Approver;
                use features::agent_access::infrastructure::{
                    DirPendingStore, JsonFileLevelStore, JsonlActivityLog,
                };
                use features::agent_access::ports::{ActivityLog, LevelStore};
                let levels: Arc<dyn LevelStore> = Arc::new(JsonFileLevelStore::new(
                    config_dir.join("agent_access.json"),
                ));
                let log: Arc<dyn ActivityLog> = Arc::new(JsonlActivityLog::new(
                    config_dir.join("agent_activity.jsonl"),
                ));
                let settings_path = config_dir.join("settings.json");
                let approver = Arc::new(Approver::new(
                    Arc::clone(&repository),
                    Box::new(JsonFileSettingsStore::new(settings_path.clone())),
                    Arc::clone(&levels),
                    Arc::clone(&log),
                    Arc::new(DirPendingStore::new(config_dir.join("agent_pending"))),
                    connector_registry(),
                    Arc::clone(&secret_store),
                ));
                // A sign of life for the MCP server: with no app running there
                // is nobody to approve a change, and it refuses to file one.
                // A thread rather than a renderer timer, so a window hidden to
                // the tray still counts as running.
                let beating = Arc::clone(&approver);
                std::thread::spawn(move || loop {
                    beating.beat();
                    std::thread::sleep(std::time::Duration::from_secs(3));
                });
                app.manage(features::agent_access::commands::AgentAccessState::new(
                    Arc::clone(&repository),
                    Box::new(JsonFileSettingsStore::new(settings_path)),
                    levels,
                    log,
                    approver,
                ));
            }
            app.manage(ConnectionsState::new(
                Arc::clone(&repository),
                registry,
                ConnectionManager::new(),
                // Server-connection secrets (db password, SSH passphrase/
                // password) live in the OS keychain, never in the JSON
                // registry (M12 Task 3).
                Arc::clone(&secret_store),
            ));

            // Connection-bundle slice (M40): encrypted export/import of a set
            // of connections. No storage of its own — it reads and writes the
            // registry and the keychain through the two adapters above.
            app.manage(ConnectionBundleState::new(
                repository,
                secret_store,
                app.package_info().version.to_string(),
            ));

            // Saved-queries slice: a single global JSON store shared across
            // every workspace (save in workspace A, load from workspace B).
            let saved_queries =
                JsonFileSavedQueryRepository::new(config_dir.join("saved_queries.json"));
            app.manage(SavedQueriesState::new(Box::new(saved_queries)));

            // Schedules slice (M41): scheduled queries and exports. Two JSON
            // stores — the schedules themselves and their run history — shared
            // as `Arc`s with the background scheduler task spawned below, so
            // the loop and the user's edits go through the same write mutexes
            // rather than two instances racing the same files.
            let schedule_store: Arc<dyn ScheduleRepository> = Arc::new(
                JsonFileScheduleRepository::new(config_dir.join("schedules.json")),
            );
            let run_log: Arc<dyn RunLogRepository> = Arc::new(JsonFileRunLogRepository::new(
                config_dir.join("schedule_runs.json"),
            ));
            app.manage(SchedulesState::new(schedule_store, run_log));
            // Must come AFTER the manage above and after ConnectionsState /
            // SettingsState: the loop resolves all three from the app handle.
            features::schedules::scheduler::spawn(app.handle().clone());

            // Snippets slice: the global library of reusable SQL fragments.
            // Its own store, not part of saved_queries — a snippet is inserted
            // at the caret with tab stops, not loaded as a whole buffer.
            let snippets = JsonFileSnippetRepository::new(config_dir.join("snippets.json"));
            app.manage(SnippetsState::new(Box::new(snippets)));

            // Schema-map slice: per-(connectionId, schema) ER-diagram layouts
            // in one local JSON store. The connectionId is the persisted
            // SavedConnection id, so layouts survive restarts.
            let map_layouts = JsonFileMapLayoutRepository::new(config_dir.join("map_layouts.json"));
            app.manage(SchemaMapState::new(Box::new(map_layouts)));

            // Generate slice (M16): per-run cancellation flags for fake-data
            // generation, keyed by the renderer's run id.
            app.manage(features::generate::commands::GenerateState::default());
            // Masked copy: per-run cancel flags, table facts, the hash key.
            app.manage(features::subset::commands::SubsetState::default());

            // Value-search slice: per-run cancellation flags for the
            // across-all-tables value sweep, keyed by the renderer's run id.
            app.manage(features::value_search::commands::ValueSearchState::default());

            // App-metrics slice (M33): the sampler behind the status-bar CPU /
            // memory readout. Managed rather than built per call because CPU
            // usage is a delta and needs the previous sample to exist.
            app.manage(features::app_metrics::commands::AppMetricsState::default());

            // Object storage: running counts, finished counts, transfers.
            app.manage(features::object_store::commands::ObjectStoreState::default());

            // Windows / Linux cold start: the OS launched us WITH the file, so
            // the path is in our own argv. (macOS does not do this — it sends
            // an Apple Event instead; see the `Opened` arm in the run loop.)
            // Queued rather than emitted: there is no webview yet.
            #[cfg(not(target_os = "macos"))]
            {
                let paths = features::file_open::paths_from_args(std::env::args());
                app.state::<features::file_open::PendingOpens>().push(paths);
            }

            // System tray: persistent ByteTable icon. Left-click toggles the
            // window; right-click opens the menu (Show / Quit). The app keeps
            // running in the tray when the window is closed (see CloseRequested
            // below), so the tray is the way back in — and "Quit" is the only
            // path that actually exits (besides ⌘Q).
            // Starts with an empty Workspaces submenu and English labels; the
            // frontend repopulates it via `tray_update` once the saved-connection
            // list loads (and on every change after, including a language
            // switch), which is when the labels become localized.
            let menu = build_tray_menu(app, &[], &TrayLabels::default())?;
            let tray_icon = tauri::image::Image::from_bytes(include_bytes!("../icons/tray.png"))?;
            TrayIconBuilder::with_id("main-tray")
                .icon(tray_icon)
                .tooltip("ByteTable")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "show" => show_main_window(app),
                    // Unsaved notebooks hold the quit for the renderer's
                    // Save / Discard / Cancel prompt (it calls `app_quit`).
                    "quit" => {
                        if features::notebooks::commands::hold_quit(app) {
                            show_main_window(app);
                        } else {
                            app.exit(0);
                        }
                    }
                    // A Workspaces item: bring the window forward and tell the
                    // frontend which saved connection was picked (it focuses an
                    // open workspace or opens one from the connection).
                    other => {
                        if let Some(connection_id) = other.strip_prefix("ws:") {
                            show_main_window(app);
                            let _ = app.emit("tray://select-workspace", connection_id.to_string());
                        }
                    }
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        toggle_main_window(tray.app_handle());
                    }
                })
                .build(app)?;
            Ok(())
        })
        // Close-to-tray: the window close button hides the window instead of
        // quitting, so ByteTable lives on in the tray. ⌘Q / tray "Quit" still
        // exit the app (they go through RunEvent::ExitRequested, not this).
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
                #[cfg(target_os = "macos")]
                let _ = window
                    .app_handle()
                    .set_activation_policy(tauri::ActivationPolicy::Accessory);
            }
        })
        .invoke_handler(tauri::generate_handler![
            hide_to_tray,
            set_mac_chrome,
            tray_update,
            features::preferences::commands::prefs_get,
            features::preferences::commands::prefs_set,
            features::settings::commands::settings_load,
            features::assistant::commands::assistant_describe,
            features::assistant::commands::assistant_schema,
            features::assistant::commands::assistant_prepare,
            features::assistant::commands::assistant_send,
            features::assistant::commands::assistant_cancel,
            features::assistant::commands::assistant_discard,
            features::assistant::commands::assistant_models,
            features::assistant::commands::assistant_test,
            features::assistant::commands::assistant_key_info,
            features::assistant::commands::assistant_key_set,
            features::assistant::commands::assistant_key_remove,
            features::assistant::commands::assistant_log_read,
            features::assistant::commands::assistant_log_clear,
            features::settings::commands::settings_save,
            features::settings::commands::wallpaper_set,
            features::settings::commands::wallpaper_path_get,
            features::connections::commands::connection_list,
            features::connections::commands::connection_list_unsupported,
            features::connections::commands::connection_save,
            features::connections::commands::connection_duplicate,
            features::connections::commands::connection_delete,
            features::connections::commands::connection_test,
            features::connections::commands::connection_open,
            features::connections::commands::connection_close,
            features::connections::commands::connection_set_read_only,
            features::connections::commands::connection_schemas,
            features::connections::commands::connection_tables,
            features::connections::commands::query_run,
            features::connections::commands::query_run_batch,
            features::connection_bundle::commands::connection_bundle_export,
            features::connection_bundle::commands::connection_bundle_inspect,
            features::connection_bundle::commands::connection_bundle_import,
            features::introspection::commands::table_meta,
            features::introspection::commands::list_objects,
            features::introspection::commands::object_definition,
            features::introspection::commands::drop_object,
            features::introspection::commands::run_object_ddl,
            features::browse::commands::rows_fetch,
            features::browse::commands::row_lookup,
            features::explain::commands::explain_capabilities,
            features::explain::commands::explain_measure,
            features::explain::commands::explain_plan,
            features::explain::commands::explain_raw,
            features::query_debug::commands::debug_plan,
            features::query_debug::commands::debug_run_step,
            features::query_debug::commands::debug_cancel,
            features::result_compare::commands::compare_run,
            features::result_compare::commands::compare_cancel,
            features::notebooks::commands::notebook_query_run,
            features::notebooks::commands::notebook_query_cancel,
            features::notebooks::commands::notebook_classify,
            features::notebooks::commands::notebook_read,
            features::notebooks::commands::notebook_write,
            features::notebooks::commands::notebook_stat,
            features::notebooks::commands::app_set_unsaved,
            features::notebooks::commands::app_quit,
            features::change_history::commands::history_record,
            features::change_history::commands::history_truncate,
            features::change_history::commands::history_dynamo_put,
            features::change_history::commands::history_dynamo_delete,
            features::change_history::commands::history_dynamo_note,
            features::change_history::commands::history_mongo_insert,
            features::change_history::commands::history_mongo_replace,
            features::change_history::commands::history_mongo_delete,
            features::change_history::commands::history_note,
            features::change_history::commands::history_cassandra_insert,
            features::change_history::commands::history_cassandra_update,
            features::change_history::commands::history_cassandra_delete,
            features::change_history::commands::history_redis_edit,
            features::change_history::commands::history_typesense_upsert,
            features::change_history::commands::history_typesense_delete,
            features::change_history::commands::history_elasticsearch_save,
            features::change_history::commands::history_elasticsearch_delete,
            features::change_history::commands::history_consul_edit,
            features::change_history::commands::history_consul_earlier,
            features::change_history::commands::history_list,
            features::change_history::commands::history_get,
            features::change_history::commands::history_check,
            features::change_history::commands::history_apply,
            features::change_history::commands::history_clear,
            features::change_history::commands::history_prune,
            features::change_history::commands::history_totals,
            features::change_history::commands::history_set_recording,
            features::change_history::commands::history_recording,
            features::insights::commands::column_stats,
            features::mutate::commands::row_update,
            features::mutate::commands::rows_delete,
            features::mutate::commands::truncate_table,
            features::mutate::commands::drop_table,
            features::mutate::commands::drop_schema,
            features::mutate::commands::create_schema,
            features::mutate::commands::delete_schema,
            features::export::commands::export_table,
            features::export::commands::export_schema,
            features::export::commands::export_save,
            features::export::commands::export_save_bytes,
            features::export::commands::import_sql,
            features::export::commands::read_text_file,
            features::export::commands::save_text_file_atomic,
            features::export::commands::execute_script_text,
            features::structure::commands::alter_preview,
            features::structure::commands::alter_apply,
            features::processes::commands::process_list,
            features::processes::commands::process_kill,
            features::privileges::commands::privilege_snapshot,
            features::privileges::commands::privilege_preview,
            features::privileges::commands::privilege_apply,
            features::app_metrics::commands::app_metrics_read,
            features::release_notes::commands::release_latest,
            features::file_open::commands::file_open_take_pending,
            features::file_open::commands::file_open_read_script,
            features::saved_queries::commands::saved_query_list,
            features::saved_queries::commands::saved_query_save,
            features::saved_queries::commands::saved_query_delete,
            features::schedules::commands::schedule_list,
            features::schedules::commands::schedule_save,
            features::schedules::commands::schedule_delete,
            features::schedules::commands::schedule_set_enabled,
            features::schedules::commands::schedule_runs,
            features::schedules::commands::schedule_run_now,
            features::schedules::commands::schedule_reveal,
            features::agent_access::commands::agent_levels,
            features::agent_access::commands::agent_level_set,
            features::agent_access::commands::agent_activity,
            features::agent_access::commands::agent_activity_clear,
            features::agent_access::commands::agent_server_path,
            features::agent_access::commands::agent_pending,
            features::agent_access::commands::agent_pending_preview,
            features::agent_access::commands::agent_pending_approve,
            features::agent_access::commands::agent_pending_deny,
            features::snippets::commands::snippet_list,
            features::snippets::commands::snippet_save,
            features::snippets::commands::snippet_delete,
            features::schema_diff::commands::schema_snapshot,
            features::schema_diff::commands::schema_diff_compare,
            features::schema_diff::commands::schema_diff_apply,
            features::schema_map::commands::map_layout_get,
            features::schema_map::commands::map_layout_save,
            features::schema_map::commands::diagram_export,
            features::keyvalue::commands::kv_server_info,
            features::keyvalue::commands::kv_server_stats,
            features::keyvalue::commands::kv_keyspace,
            features::keyvalue::commands::kv_scan,
            features::keyvalue::commands::kv_get_key,
            features::keyvalue::commands::kv_set_string,
            features::keyvalue::commands::kv_hash_set,
            features::keyvalue::commands::kv_hash_del,
            features::keyvalue::commands::kv_list_set,
            features::keyvalue::commands::kv_set_add,
            features::keyvalue::commands::kv_set_remove,
            features::keyvalue::commands::kv_zset_add,
            features::keyvalue::commands::kv_zset_remove,
            features::keyvalue::commands::kv_delete_key,
            features::keyvalue::commands::kv_rename_key,
            features::keyvalue::commands::kv_expire,
            features::keyvalue::commands::kv_persist,
            features::keyvalue::commands::kv_create_key,
            features::keyvalue::commands::kv_command,
            features::keyvalue::commands::kv_client_list,
            features::keyvalue::commands::kv_client_kill,
            features::keyvalue::commands::kv_client_kill_ids,
            features::keyvalue::commands::kv_client_no_evict,
            features::keyvalue::commands::kv_client_unpause,
            features::keyvalue::commands::kv_cluster_topology,
            features::dynamo::commands::dynamo_list_table_names,
            features::dynamo::commands::dynamo_list_tables,
            features::dynamo::commands::dynamo_describe_table,
            features::dynamo::commands::dynamo_scan,
            features::dynamo::commands::dynamo_query,
            features::dynamo::commands::dynamo_get_item,
            features::dynamo::commands::dynamo_put_item,
            features::dynamo::commands::dynamo_delete_item,
            features::dynamo::commands::dynamo_batch_write,
            features::dynamo::commands::dynamo_batch_delete,
            features::dynamo::commands::dynamo_execute_statement,
            features::dynamo::commands::dynamo_create_table,
            features::dynamo::commands::dynamo_delete_table,
            features::dynamo::commands::dynamo_truncate_table,
            features::mongo::commands::mongo_list_databases,
            features::mongo::commands::mongo_list_collections,
            features::mongo::commands::mongo_find,
            features::mongo::commands::mongo_count,
            features::mongo::commands::mongo_aggregate,
            features::mongo::commands::mongo_explain,
            features::mongo::commands::mongo_explain_aggregate,
            features::mongo::commands::mongo_infer_schema,
            features::mongo::commands::mongo_list_indexes,
            features::mongo::commands::mongo_insert_one,
            features::mongo::commands::mongo_replace_one,
            features::mongo::commands::mongo_delete_one,
            features::mongo::commands::mongo_delete_many,
            features::mongo::commands::mongo_insert_many,
            features::mongo::commands::mongo_create_collection,
            features::mongo::commands::mongo_drop_collection,
            features::mongo::commands::mongo_truncate_collection,
            features::mongo::commands::mongo_empty_database,
            features::mongo::commands::mongo_drop_database,
            features::mongo::commands::mongo_create_index,
            features::mongo::commands::mongo_set_validator,
            features::cassandra::commands::cassandra_list_keyspaces,
            features::cassandra::commands::cassandra_list_tables,
            features::cassandra::commands::cassandra_table_meta,
            features::cassandra::commands::cassandra_cluster_status,
            features::cassandra::commands::cassandra_query,
            features::cassandra::commands::cassandra_insert_row,
            features::cassandra::commands::cassandra_update_row,
            features::cassandra::commands::cassandra_delete_row,
            features::cassandra::commands::cassandra_delete_rows,
            features::cassandra::commands::cassandra_run_cql,
            features::cassandra::commands::cassandra_describe_table,
            features::cassandra::commands::cassandra_create_index,
            features::cassandra::commands::cassandra_drop_index,
            features::cassandra::commands::cassandra_create_mv,
            features::cassandra::commands::cassandra_drop_mv,
            features::cassandra::commands::cassandra_drop_table,
            features::cassandra::commands::cassandra_drop_keyspace,
            features::cassandra::commands::cassandra_truncate_table,
            features::cassandra::commands::cassandra_empty_keyspace,
            features::cassandra::commands::cassandra_create_keyspace,
            features::cassandra::commands::cassandra_create_table,
            features::search::commands::typesense_capabilities,
            features::search::commands::typesense_health,
            features::search::commands::typesense_nodes,
            features::search::commands::typesense_cluster_stats,
            features::search::commands::typesense_collections,
            features::search::commands::typesense_collection,
            features::search::commands::typesense_aliases,
            features::search::commands::typesense_api_keys,
            features::search::commands::typesense_synonyms,
            features::search::commands::typesense_curations,
            features::search::commands::typesense_analytics,
            features::search::commands::typesense_search,
            features::search::commands::typesense_documents,
            features::search::commands::typesense_diagnose,
            features::search::commands::typesense_upsert_document,
            features::search::commands::typesense_delete_document,
            features::search::commands::typesense_raw_http,
            features::index_store::commands::es_overview,
            features::index_store::commands::es_mapping,
            features::index_store::commands::es_search,
            features::index_store::commands::es_time_bounds,
            features::index_store::commands::es_histogram,
            features::index_store::commands::es_shards,
            features::index_store::commands::es_nodes,
            features::index_store::commands::es_templates,
            features::index_store::commands::es_settings,
            features::index_store::commands::es_document,
            features::index_store::commands::es_save_docs,
            features::index_store::commands::es_delete_docs,
            features::index_store::commands::es_create_index,
            features::index_store::commands::es_delete_index,
            features::index_store::commands::es_delete_stream,
            features::index_store::commands::es_set_open,
            features::index_store::commands::es_put_settings,
            features::index_store::commands::es_put_fields,
            features::index_store::commands::es_set_alias,
            features::index_store::commands::es_request,
            features::registry::commands::consul_agent,
            features::registry::commands::consul_datacenters,
            features::registry::commands::consul_kv_keys,
            features::registry::commands::consul_kv_get,
            features::registry::commands::consul_kv_values,
            features::registry::commands::consul_kv_search,
            features::registry::commands::consul_kv_can_write,
            features::registry::commands::consul_kv_locks,
            features::registry::commands::consul_kv_export,
            features::registry::commands::consul_services,
            features::registry::commands::consul_service,
            features::registry::commands::consul_checks,
            features::registry::commands::consul_nodes,
            features::registry::commands::consul_raft_peers,
            features::registry::commands::consul_intentions,
            features::registry::commands::consul_sessions,
            features::registry::commands::consul_acl_tokens,
            features::registry::commands::consul_acl_policies,
            features::registry::commands::consul_acl_policy,
            features::registry::commands::consul_kv_put,
            features::registry::commands::consul_kv_delete,
            features::registry::commands::consul_kv_move,
            features::registry::commands::consul_kv_import,
            features::registry::commands::consul_raw_http,
            features::object_store::commands::minio_stop,
            features::object_store::commands::minio_list_buckets,
            features::object_store::commands::minio_bucket_names,
            features::object_store::commands::minio_server_usage,
            features::object_store::commands::minio_list,
            features::object_store::commands::minio_head,
            features::object_store::commands::minio_versions,
            features::object_store::commands::minio_existing,
            features::object_store::commands::minio_read_text,
            features::object_store::commands::minio_summary,
            features::object_store::commands::minio_bucket_stat,
            features::object_store::commands::minio_count_older,
            features::object_store::commands::minio_find,
            features::object_store::commands::minio_presign,
            features::object_store::commands::minio_bucket_settings,
            features::object_store::commands::minio_new_folder,
            features::object_store::commands::minio_relocate,
            features::object_store::commands::minio_delete,
            features::object_store::commands::minio_delete_folder,
            features::object_store::commands::minio_undelete,
            features::object_store::commands::minio_make_current,
            features::object_store::commands::minio_remove_version,
            features::object_store::commands::minio_set_metadata,
            features::object_store::commands::minio_set_class,
            features::object_store::commands::minio_restore,
            features::object_store::commands::minio_set_public_block,
            features::object_store::commands::minio_set_tags,
            features::object_store::commands::minio_create_bucket,
            features::object_store::commands::minio_empty_bucket,
            features::object_store::commands::minio_set_public,
            features::object_store::commands::minio_set_versioning,
            features::object_store::commands::minio_add_rule,
            features::object_store::commands::minio_remove_rule,
            features::object_store::commands::minio_set_bucket_tags,
            features::object_store::commands::minio_set_quota,
            features::object_store::commands::minio_clear_uploads,
            features::object_store::commands::minio_local_files,
            features::object_store::commands::minio_upload,
            features::object_store::commands::minio_download,
            features::object_store::commands::minio_transfers_watch,
            features::object_store::commands::minio_transfer_pause,
            features::object_store::commands::minio_transfer_resume,
            features::object_store::commands::minio_transfer_cancel,
            features::object_store::commands::minio_transfers_clear,
            features::object_store::commands::minio_transfers_stop,
            features::generate::commands::generate_preview,
            features::generate::commands::generate_run,
            features::generate::commands::generate_cancel,
            features::subset::commands::subset_tables,
            features::subset::commands::subset_plan,
            features::subset::commands::subset_destinations,
            features::subset::commands::subset_destination,
            features::subset::commands::subset_servers,
            features::subset::commands::subset_new_database,
            features::subset::commands::subset_copy,
            features::subset::commands::subset_cancel,
            features::value_search::commands::value_search_run,
            features::value_search::commands::value_search_cancel,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        // Teardown hook: `RunEvent::ExitRequested` is the reliable app-level
        // signal for a single-window app — it fires once when the last
        // window closes (and on programmatic `app.exit()`), unlike
        // `WindowEvent::Destroyed`, which is per-window and also fires
        // during window re-creation. `block_on` (not spawn) so every
        // connection's `close()` completes before the process exits.
        .run(|app_handle, event| match event {
            tauri::RunEvent::ExitRequested { ref api, .. } => {
                // ⌘Q with unsaved notebooks: hold it for the renderer's prompt.
                if features::notebooks::commands::hold_quit(app_handle) {
                    api.prevent_exit();
                    show_main_window(app_handle);
                    return;
                }
                let state = app_handle.state::<ConnectionsState>();
                tauri::async_runtime::block_on(state.manager().close_all());
            }
            // macOS: clicking the Dock icon when no window is visible fires
            // Reopen. Since close-to-tray hides (not destroys) the window, the
            // Dock click must bring it back — without this the tray icon is the
            // only way in. `has_visible_windows` is false exactly when hidden.
            // `Reopen` only exists on macOS, so gate the arm to that target.
            // macOS: Finder asking us to open files — a double-click, a drop on
            // the Dock icon, or "Open With". Fires whether or not the app was
            // already running, and is the ONLY delivery mechanism here: unlike
            // Windows/Linux, the path never appears in argv.
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Opened { ref urls } => {
                let paths: Vec<_> = urls.iter().filter_map(|u| u.to_file_path().ok()).collect();
                features::file_open::queue_open(app_handle, paths);
            }
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Reopen {
                has_visible_windows,
                ..
            } if !has_visible_windows => {
                show_main_window(app_handle);
            }
            _ => {}
        });
}

#[cfg(test)]
mod migration_tests {
    use super::migrate_legacy_config_dir;
    use std::fs;

    /// Lay out a fake platform base with the legacy `com.bytetable.app` dir
    /// populated, returning `(base, old_dir, new_dir)`. `new_dir` is the sibling
    /// the current build would resolve from its identifier.
    fn scaffold(files: &[(&str, &str)]) -> (tempfile::TempDir, std::path::PathBuf) {
        let base = tempfile::tempdir().expect("tempdir");
        let old_dir = base.path().join("com.bytetable.app");
        fs::create_dir_all(&old_dir).expect("old dir");
        for (name, body) in files {
            fs::write(old_dir.join(name), body).expect("seed file");
        }
        let new_dir = base.path().join("com.bytetable.desktop");
        (base, new_dir)
    }

    #[test]
    fn copies_user_files_and_writes_sentinel() {
        let (_base, new_dir) = scaffold(&[
            ("connections.json", "[conn]"),
            ("settings.json", "{settings}"),
            ("saved_queries.json", "[q]"),
        ]);

        migrate_legacy_config_dir(&new_dir);

        assert_eq!(
            fs::read_to_string(new_dir.join("connections.json")).unwrap(),
            "[conn]"
        );
        assert_eq!(
            fs::read_to_string(new_dir.join("settings.json")).unwrap(),
            "{settings}"
        );
        assert_eq!(
            fs::read_to_string(new_dir.join("saved_queries.json")).unwrap(),
            "[q]"
        );
        assert!(new_dir.join(".migrated").exists());
    }

    #[test]
    fn skips_temp_and_hidden_files() {
        let (_base, new_dir) = scaffold(&[
            ("connections.json", "[conn]"),
            ("connections.json.tmp", "half-written"),
            (".DS_Store", "junk"),
        ]);

        migrate_legacy_config_dir(&new_dir);

        assert!(new_dir.join("connections.json").exists());
        assert!(!new_dir.join("connections.json.tmp").exists());
        assert!(!new_dir.join(".DS_Store").exists());
    }

    #[test]
    fn never_clobbers_data_the_new_build_already_owns() {
        let (_base, new_dir) = scaffold(&[("connections.json", "[legacy]")]);
        fs::create_dir_all(&new_dir).unwrap();
        fs::write(new_dir.join("connections.json"), "[fresh]").unwrap();

        migrate_legacy_config_dir(&new_dir);

        // The new build's own data wins; legacy never overwrites it.
        assert_eq!(
            fs::read_to_string(new_dir.join("connections.json")).unwrap(),
            "[fresh]"
        );
    }

    #[test]
    fn is_idempotent_once_sentinel_exists() {
        let (_base, new_dir) = scaffold(&[("connections.json", "[legacy]")]);
        migrate_legacy_config_dir(&new_dir);

        // User deletes a connection in the new build; the file must NOT come back.
        fs::remove_file(new_dir.join("connections.json")).unwrap();
        migrate_legacy_config_dir(&new_dir);

        assert!(!new_dir.join("connections.json").exists());
    }

    #[test]
    fn no_op_when_legacy_dir_absent() {
        let base = tempfile::tempdir().expect("tempdir");
        let new_dir = base.path().join("com.bytetable.desktop");

        migrate_legacy_config_dir(&new_dir);

        // Fresh install: nothing created, no sentinel.
        assert!(!new_dir.exists());
    }
}
