//! Gateway tests against a real SQLite file: the whole path an agent call
//! takes, in process, with no Docker.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use serde_json::json;

use super::approval::{Approval, Approver, Waiting};
use super::*;
use crate::engines::sqlite::SqliteConnector;
use crate::features::agent_access::domain::Outcome;
use crate::features::agent_access::infrastructure::DirPendingStore;
use crate::features::change_history::domain::Source;
use crate::features::change_history::store::HistoryStore;
use crate::features::connections::domain::Env;
use crate::features::settings::domain::{AgentSettings, Settings};
use crate::shared::engine::ConnectionParams;

mod live;

#[derive(Default)]
struct FakeRepository(Mutex<Vec<SavedConnection>>);

impl ConnectionRepository for FakeRepository {
    fn list(&self) -> Result<Vec<SavedConnection>, AppError> {
        Ok(self.0.lock().unwrap().clone())
    }
    fn get(&self, id: &str) -> Result<Option<SavedConnection>, AppError> {
        Ok(self.0.lock().unwrap().iter().find(|c| c.id == id).cloned())
    }
    fn save(&self, connection: &SavedConnection) -> Result<(), AppError> {
        self.0.lock().unwrap().push(connection.clone());
        Ok(())
    }
    fn delete(&self, _id: &str) -> Result<(), AppError> {
        Ok(())
    }
}

struct FakeSettings(Arc<Mutex<Settings>>);

impl SettingsStore for FakeSettings {
    fn load(&self) -> Result<Settings, AppError> {
        Ok(self.0.lock().unwrap().clone())
    }
    fn save(&self, settings: &Settings) -> Result<(), AppError> {
        *self.0.lock().unwrap() = settings.clone();
        Ok(())
    }
}

#[derive(Default)]
struct FakeLevels(Mutex<HashMap<String, Level>>);

impl LevelStore for FakeLevels {
    fn all(&self) -> Result<HashMap<String, Level>, AppError> {
        Ok(self.0.lock().unwrap().clone())
    }
    fn set(&self, connection_id: &str, level: Level) -> Result<(), AppError> {
        self.0.lock().unwrap().insert(connection_id.into(), level);
        Ok(())
    }
}

#[derive(Default)]
struct FakeLog(Mutex<Vec<ActivityEntry>>);

impl ActivityLog for FakeLog {
    fn append(&self, entry: &ActivityEntry) -> Result<(), AppError> {
        self.0.lock().unwrap().push(entry.clone());
        Ok(())
    }
    fn list(&self) -> Result<Vec<ActivityEntry>, AppError> {
        Ok(self.0.lock().unwrap().iter().rev().cloned().collect())
    }
    fn clear(&self, _connection_id: Option<&str>) -> Result<(), AppError> {
        self.0.lock().unwrap().clear();
        Ok(())
    }
    fn prune(&self, _now_ms: u64, _keep_days: u32, _keep_entries: u32) -> Result<(), AppError> {
        Ok(())
    }
}

struct NoSecrets;

impl SecretStore for NoSecrets {
    fn set(&self, _account: &str, _secret: &str) -> Result<(), AppError> {
        Ok(())
    }
    fn get(&self, _account: &str) -> Result<Option<String>, AppError> {
        Ok(None)
    }
    fn delete(&self, _account: &str) -> Result<(), AppError> {
        Ok(())
    }
}

struct Rig {
    gateway: Gateway,
    /// The app's half, over the same stores — as if ByteTable were running.
    approver: Approver,
    pending: Arc<DirPendingStore>,
    history: HistoryStore,
    settings: Arc<Mutex<Settings>>,
    levels: Arc<FakeLevels>,
    log: Arc<FakeLog>,
    path: PathBuf,
}

impl Rig {
    fn set_level(&self, level: Level) {
        self.levels.set("shop", level).unwrap();
    }
    fn agent(&self, change: impl FnOnce(&mut AgentSettings)) {
        change(&mut self.settings.lock().unwrap().agent);
    }
    fn last(&self) -> ActivityEntry {
        self.log
            .0
            .lock()
            .unwrap()
            .last()
            .cloned()
            .expect("an activity entry")
    }
    /// Rows in `users`, read straight from the file — proof of what changed.
    fn user_count(&self) -> i64 {
        rusqlite::Connection::open(&self.path)
            .unwrap()
            .query_row("SELECT count(*) FROM users", [], |r| r.get(0))
            .unwrap()
    }
}

/// A gateway over one saved SQLite connection ("shop") with agent access on
/// and the connection at Read-only.
fn rig(env: Env) -> Rig {
    let dir = std::env::temp_dir().join(format!("bt-agent-gw-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("shop.db");
    let db = rusqlite::Connection::open(&path).unwrap();
    db.execute_batch(
        "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, email TEXT, note TEXT);
         INSERT INTO users VALUES (1, 'Ana', 'ana@example.com', 'vip');
         INSERT INTO users VALUES (2, 'Bo', 'bo@example.org', 'call +44 20 7946 0958');
         INSERT INTO users VALUES (3, 'Cy', NULL, 'ok');
         CREATE TABLE orders (id INTEGER PRIMARY KEY, user_id INTEGER REFERENCES users(id), total REAL);
         INSERT INTO orders VALUES (1, 1, 9.5);
         CREATE INDEX orders_user ON orders (user_id);",
    )
    .unwrap();
    drop(db);

    let repository = Arc::new(FakeRepository::default());
    repository
        .save(&SavedConnection {
            id: "shop".into(),
            name: "Shop local".into(),
            engine: Engine::Sqlite,
            params: ConnectionParams::Sqlite {
                path: path.to_string_lossy().into_owned(),
            },
            env,
            color: None,
            project: None,
            read_only: false,
            created_at: None,
        })
        .unwrap();
    let settings = Arc::new(Mutex::new(Settings::default()));
    settings.lock().unwrap().agent.mcp_on = true;
    let levels = Arc::new(FakeLevels::default());
    levels.set("shop", Level::Read).unwrap();
    let log = Arc::new(FakeLog::default());
    let mut registry = ConnectorRegistry::new();
    registry.register(Engine::Sqlite, Arc::new(SqliteConnector));
    let pending = Arc::new(DirPendingStore::new(dir.join("agent_pending")));
    let gateway = Gateway::new(
        Arc::clone(&repository) as Arc<dyn ConnectionRepository>,
        Box::new(FakeSettings(Arc::clone(&settings))),
        Arc::clone(&levels) as Arc<dyn LevelStore>,
        Arc::clone(&log) as Arc<dyn ActivityLog>,
        Arc::clone(&pending) as Arc<dyn PendingStore>,
        registry,
        Arc::new(NoSecrets),
    );
    let mut app_registry = ConnectorRegistry::new();
    app_registry.register(Engine::Sqlite, Arc::new(SqliteConnector));
    let approver = Approver::new(
        repository,
        Box::new(FakeSettings(Arc::clone(&settings))),
        Arc::clone(&levels) as Arc<dyn LevelStore>,
        Arc::clone(&log) as Arc<dyn ActivityLog>,
        Arc::clone(&pending) as Arc<dyn PendingStore>,
        app_registry,
        Arc::new(NoSecrets),
    );
    let history = HistoryStore::open(&dir.join("history.db")).unwrap();
    Rig {
        gateway,
        approver,
        pending,
        history,
        settings,
        levels,
        log,
        path,
    }
}

// ---- list_connections -------------------------------------------------------

#[tokio::test]
async fn list_connections_shows_shared_ones_without_any_address() {
    let rig = rig(Env::Staging);
    let body = rig.gateway.list_connections("agent").await.expect("ok");
    assert_eq!(
        body,
        json!({ "connections": [{
            "id": "shop",
            "name": "Shop local",
            "engine": "sqlite",
            "environment": "staging",
            "level": "Read-only",
            "read_with": "run_query",
        }],
        "engines_not_supported_yet": ["Consul", "MinIO", "Amazon S3", "Cloudflare R2"]})
    );
    // The file path — SQLite's only "address" — is nowhere in the reply.
    assert!(!body.to_string().contains("shop.db"));
    assert_eq!(rig.last().names, vec!["Shop local".to_string()]);
}

#[tokio::test]
async fn list_connections_leaves_out_a_connection_at_off() {
    let rig = rig(Env::Dev);
    rig.set_level(Level::Off);
    let body = rig.gateway.list_connections("agent").await.expect("ok");
    assert_eq!(body["connections"], json!([]));
}

#[tokio::test]
async fn everything_is_refused_while_agent_access_is_off() {
    let rig = rig(Env::Dev);
    rig.agent(|a| a.mcp_on = false);
    assert!(rig.gateway.tools().is_empty());
    let off = "Agent access is turned off in Settings.";
    assert_eq!(rig.gateway.list_connections("a").await.unwrap_err(), off);
    assert_eq!(
        rig.gateway
            .search("a", "shop", None, None)
            .await
            .unwrap_err(),
        off
    );
    assert_eq!(
        rig.gateway
            .run_query("a", "shop", None, "SELECT 1", false)
            .await
            .unwrap_err(),
        off
    );
    assert_eq!(rig.last().outcome, Outcome::Refused);
}

// ---- search -----------------------------------------------------------------

#[tokio::test]
async fn search_without_a_query_returns_names_only() {
    let rig = rig(Env::Dev);
    let body = rig
        .gateway
        .search("a", "shop", None, None)
        .await
        .expect("ok");
    let names: Vec<&str> = body["tables"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .collect();
    assert!(names.contains(&"users") && names.contains(&"orders"));
    assert!(body["tables"][0].get("columns").is_none());
}

#[tokio::test]
async fn search_matches_table_and_column_names_and_returns_structure_only() {
    let rig = rig(Env::Dev);
    // "user" matches the table `users` by name and `orders` by its column.
    let body = rig
        .gateway
        .search("a", "Shop Local", None, Some("user"))
        .await
        .expect("ok");
    let tables = body["tables"].as_array().unwrap();
    assert_eq!(tables.len(), 2);
    assert_eq!(tables[0]["name"], "users");
    assert_eq!(tables[1]["name"], "orders");
    assert_eq!(tables[1]["matched_columns"], json!(["user_id"]));
    let email = tables[0]["columns"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["name"] == "email")
        .expect("email column");
    assert_eq!(email["type"], "TEXT");
    // Structure, never data.
    let text = body.to_string();
    assert!(!text.contains("ana@example.com") && !text.contains("vip"));
    assert_eq!(
        rig.last().names,
        vec!["users".to_string(), "orders".to_string()]
    );
}

#[tokio::test]
async fn search_works_at_schema_only_but_run_query_does_not() {
    let rig = rig(Env::Dev);
    rig.set_level(Level::Schema);
    assert!(rig
        .gateway
        .search("a", "shop", None, Some("users"))
        .await
        .is_ok());
    assert_eq!(
        rig.gateway
            .run_query("a", "shop", None, "SELECT 1", false)
            .await
            .unwrap_err(),
        "This connection allows \"Schema only\". run_query needs \"Read-only\"."
    );
}

// ---- run_query --------------------------------------------------------------

#[tokio::test]
async fn run_query_masks_sensitive_values_and_says_which_columns() {
    let rig = rig(Env::Dev);
    let body = rig
        .gateway
        .run_query(
            "a",
            "shop",
            None,
            "SELECT id, email, note FROM users ORDER BY id",
            false,
        )
        .await
        .expect("ok");
    assert_eq!(body["row_count"], 3);
    assert_eq!(body["truncated"], false);
    assert_eq!(body["masked_columns"], json!(["email"]));
    assert_eq!(body["rows"][0], json!([1, "a••••@•••••.com", "vip"]));
    assert_eq!(body["rows"][2][1], json!(null));
    assert!(!body.to_string().contains("ana@example.com"));
    // The log keeps what was sent, not what was read.
    let sent = rig.last().sent.expect("sent rows");
    assert_eq!(sent.masked_columns, vec!["email".to_string()]);
    assert!(!serde_json::to_string(&sent)
        .unwrap()
        .contains("ana@example.com"));
}

#[tokio::test]
async fn run_query_masks_for_agents_even_with_screen_masking_off() {
    let rig = rig(Env::Dev);
    assert!(!rig.settings.lock().unwrap().mask.mask_on);
    let body = rig
        .gateway
        .run_query(
            "a",
            "shop",
            None,
            "SELECT email AS e FROM users WHERE id = 1",
            false,
        )
        .await
        .expect("ok");
    // Caught by value under an alias.
    assert_eq!(body["rows"][0][0], "a••••@•••••.com");
}

#[tokio::test]
async fn run_query_sends_real_values_only_when_agent_masking_is_off() {
    let rig = rig(Env::Dev);
    rig.agent(|a| a.mcp_mask = false);
    let body = rig
        .gateway
        .run_query(
            "a",
            "shop",
            None,
            "SELECT email FROM users WHERE id = 1",
            false,
        )
        .await
        .expect("ok");
    assert_eq!(body["rows"][0][0], "ana@example.com");
    assert_eq!(body["masked_columns"], json!([]));
}

#[tokio::test]
async fn run_query_stops_at_the_row_cap_and_says_so() {
    let rig = rig(Env::Dev);
    let db = rusqlite::Connection::open(&rig.path).unwrap();
    db.execute_batch(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 150)
         INSERT INTO orders (user_id, total) SELECT 1, i FROM n;",
    )
    .unwrap();
    drop(db);
    rig.agent(|a| a.mcp_row_cap = 100);
    let body = rig
        .gateway
        .run_query("a", "shop", None, "SELECT * FROM orders", false)
        .await
        .expect("ok");
    assert_eq!(body["row_count"], 100);
    assert_eq!(body["truncated"], true);
    assert!(body["note"].as_str().unwrap().contains("first 100 rows"));
    assert!(rig.last().sent.unwrap().truncated);
}

#[tokio::test]
async fn a_refused_statement_sends_nothing_to_the_database() {
    let rig = rig(Env::Dev);
    for sql in [
        "DELETE FROM users",
        "UPDATE users SET name = 'x'",
        "DROP TABLE users",
        "SELECT 1; DELETE FROM users",
        "WITH gone AS (DELETE FROM users RETURNING *) SELECT * FROM gone",
    ] {
        let err = rig
            .gateway
            .run_query("a", "shop", None, sql, false)
            .await
            .unwrap_err();
        assert_eq!(err, "run_query only accepts one SELECT statement.", "{sql}");
        let entry = rig.last();
        assert_eq!(entry.outcome, Outcome::Refused);
        assert_eq!(entry.request.as_deref(), Some(sql));
    }
    assert_eq!(rig.user_count(), 3);
    // Refusals never opened the connection.
    assert_eq!(rig.gateway.manager.open_count().await, 0);
}

#[tokio::test]
async fn a_write_that_reaches_the_database_is_refused_there_too() {
    // The classifier is bypassed on purpose: this is the second wall.
    let rig = rig(Env::Dev);
    let handle = rig.gateway.handle("shop").await.expect("open");
    let conn = rig.gateway.manager.get_sql(&handle).await.expect("sql");
    let result = read_only_query(
        &*conn,
        Engine::Sqlite,
        "DELETE FROM users",
        None,
        10,
        Duration::from_secs(5),
    )
    .await;
    assert!(result.is_err());
    assert_eq!(rig.user_count(), 3);
    // The session is usable — and writable by nobody — afterwards.
    let again = read_only_query(
        &*conn,
        Engine::Sqlite,
        "SELECT count(*) FROM users",
        None,
        10,
        Duration::from_secs(5),
    )
    .await
    .expect("read");
    assert_eq!(again.rows[0][0], json!(3));
}

#[tokio::test]
async fn explain_returns_a_plan_and_runs_nothing() {
    let rig = rig(Env::Dev);
    let body = rig
        .gateway
        .run_query("a", "shop", None, "SELECT * FROM users WHERE id = 1", true)
        .await
        .expect("ok");
    assert!(body.get("rows").is_none());
    assert!(!body["plan"]["rows"].as_array().unwrap().is_empty());
    let entry = rig.last();
    assert!(entry.plan_only);
    assert!(entry.sent.is_none());
}

#[tokio::test]
async fn an_unknown_connection_reads_the_same_as_an_unshared_one() {
    let rig = rig(Env::Dev);
    let unknown = rig
        .gateway
        .search("a", "nope", None, None)
        .await
        .unwrap_err();
    rig.set_level(Level::Off);
    let unshared = rig
        .gateway
        .search("a", "shop", None, None)
        .await
        .unwrap_err();
    assert_eq!(unknown, unshared);
    assert_eq!(unknown, "This connection is not shared with agents.");
}

#[tokio::test]
async fn a_level_change_applies_to_the_next_call() {
    let rig = rig(Env::Dev);
    assert!(rig
        .gateway
        .run_query("a", "shop", None, "SELECT 1", false)
        .await
        .is_ok());
    rig.set_level(Level::Schema);
    assert!(rig
        .gateway
        .run_query("a", "shop", None, "SELECT 1", false)
        .await
        .is_err());
    rig.set_level(Level::Read);
    assert!(rig
        .gateway
        .run_query("a", "shop", None, "SELECT 1", false)
        .await
        .is_ok());
}

#[tokio::test]
async fn every_call_is_logged_with_the_agent_and_the_connection() {
    let rig = rig(Env::Production);
    let _ = rig.gateway.list_connections("claude-code").await;
    let _ = rig
        .gateway
        .search("claude-code", "shop", None, Some("users"))
        .await;
    let _ = rig
        .gateway
        .run_query("claude-code", "shop", None, "SELECT 1", false)
        .await;
    let _ = rig
        .gateway
        .run_query("claude-code", "shop", None, "DELETE FROM users", false)
        .await;
    let log = rig.log.0.lock().unwrap().clone();
    assert_eq!(log.len(), 4);
    assert!(log.iter().all(|e| e.agent == "claude-code"));
    assert_eq!(log[0].connection_id, None);
    assert!(log[1..]
        .iter()
        .all(|e| e.connection_id.as_deref() == Some("shop")));
    assert_eq!(
        log.iter().map(|e| e.outcome).collect::<Vec<_>>(),
        vec![Outcome::Ok, Outcome::Ok, Outcome::Ok, Outcome::Refused]
    );
}

// ---- propose_change ---------------------------------------------------------

const DELETE_ONE: &str = "DELETE FROM users WHERE id = 3";

/// A rig where a change can be proposed: a dev connection at Read and write,
/// agent writes on, and ByteTable "running".
fn write_rig() -> Rig {
    let rig = rig(Env::Dev);
    rig.set_level(Level::Write);
    rig.agent(|a| a.mcp_writes = true);
    rig.approver.beat();
    rig
}

/// The user's side: wait until the request shows up in the app.
async fn first_waiting(rig: &Rig) -> Waiting {
    for _ in 0..400 {
        if let Some(waiting) = rig.approver.waiting().into_iter().next() {
            return waiting;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("no request reached the app");
}

async fn propose(rig: &Rig, sql: &str) -> Reply {
    rig.gateway
        .propose_change(
            "claude-code",
            "shop",
            Some("main"),
            sql,
            "tidy up",
            &mut || false,
        )
        .await
}

#[tokio::test]
async fn a_proposed_change_is_refused_while_agent_writes_are_off() {
    let rig = rig(Env::Dev);
    rig.approver.beat();
    assert_eq!(
        propose(&rig, DELETE_ONE).await.unwrap_err(),
        "This connection allows \"Read-only\". propose_change needs \"Read and write\"."
    );
    rig.set_level(Level::Write);
    assert_eq!(
        propose(&rig, DELETE_ONE).await.unwrap_err(),
        "Changes by agents are turned off in Settings."
    );
    let entry = rig.last();
    assert_eq!(entry.tool, Tool::ProposeChange);
    assert_eq!(entry.outcome, Outcome::Refused);
    assert_eq!(entry.why.as_deref(), Some("tidy up"));
    assert_eq!(rig.user_count(), 3);
    assert!(rig.pending.list().is_empty());
}

#[tokio::test]
async fn a_proposed_change_on_production_is_refused_as_such() {
    let rig = rig(Env::Production);
    rig.set_level(Level::Write);
    rig.agent(|a| a.mcp_writes = true);
    rig.approver.beat();
    let err = propose(&rig, "DELETE FROM users WHERE id = 1")
        .await
        .unwrap_err();
    assert!(err.ends_with("never available on production."));
    assert!(rig.pending.list().is_empty());
}

#[tokio::test]
async fn a_proposed_change_must_be_one_change_and_name_its_schema() {
    let rig = write_rig();
    for sql in [
        "DROP TABLE users",
        "SELECT * FROM users",
        "DELETE FROM users WHERE id = 1; DELETE FROM users",
    ] {
        assert_eq!(
            propose(&rig, sql).await.unwrap_err(),
            "propose_change accepts one INSERT, UPDATE or DELETE.",
            "{sql}"
        );
    }
    let err = rig
        .gateway
        .propose_change("a", "shop", None, DELETE_ONE, "why", &mut || false)
        .await
        .unwrap_err();
    assert!(err.contains("needs the schema"));
    assert!(rig.pending.list().is_empty());
    assert_eq!(rig.user_count(), 3);
}

#[tokio::test]
async fn a_change_is_refused_when_bytetable_is_not_running() {
    let rig = rig(Env::Dev);
    rig.set_level(Level::Write);
    rig.agent(|a| a.mcp_writes = true);
    // No beat: nobody is there to show the dialog.
    assert_eq!(
        propose(&rig, DELETE_ONE).await.unwrap_err(),
        "Open ByteTable to approve changes."
    );
    assert!(rig.pending.list().is_empty());
    assert_eq!(rig.last().outcome, Outcome::Refused);
}

#[tokio::test]
async fn an_approved_change_runs_once_and_can_be_undone_from_history() {
    let rig = write_rig();
    let user = async {
        let waiting = first_waiting(&rig).await;
        assert_eq!(waiting.connection_name, "Shop local");
        assert_eq!(waiting.request.agent, "claude-code");
        assert_eq!(waiting.request.reason, "tidy up");
        // Looking at it changes nothing.
        let preview = rig.approver.preview(&waiting.request.id).await.unwrap();
        assert_eq!(preview.kind, "delete");
        assert_eq!(preview.table.as_deref(), Some("users"));
        assert_eq!(preview.count, Some(1));
        assert_eq!(preview.rows.len(), 1);
        assert_eq!(preview.rows[0][1], json!("Cy"));
        assert_eq!(rig.user_count(), 3);
        rig.approver
            .approve(&waiting.request.id, preview.count, &rig.history)
            .await
            .unwrap()
    };
    let (reply, approval) = tokio::join!(propose(&rig, DELETE_ONE), user);

    let body = reply.unwrap();
    assert_eq!(body["status"], "approved");
    assert_eq!(body["rows_changed"], 1);
    assert!(matches!(
        approval,
        Approval::Done {
            rows: 1,
            entry: Some(_)
        }
    ));
    assert_eq!(rig.user_count(), 2);

    // Logged once, by the app, as approved.
    let log = rig.log.0.lock().unwrap().clone();
    assert_eq!(log.len(), 1);
    assert_eq!(log[0].outcome, Outcome::Approved);
    assert_eq!(log[0].rows, Some(1));
    assert_eq!(log[0].why.as_deref(), Some("tidy up"));
    assert_eq!(log[0].request.as_deref(), Some(DELETE_ONE));

    // In change history under its own source, with the row it removed.
    let entries = rig.history.list("shop").unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].source, Source::Agent);
    assert_eq!(entries[0].changes.len(), 1);
    assert!(entries[0].cant.is_none());

    // Nothing is left waiting.
    assert!(rig.pending.list().is_empty());
    assert!(rig.approver.waiting().is_empty());
}

#[tokio::test]
async fn a_denied_change_does_not_run() {
    let rig = write_rig();
    let user = async {
        let waiting = first_waiting(&rig).await;
        rig.approver.deny(&waiting.request.id).await.unwrap();
    };
    let (reply, ()) = tokio::join!(propose(&rig, DELETE_ONE), user);
    assert_eq!(reply.unwrap()["status"], "denied");
    assert_eq!(rig.user_count(), 3);
    assert_eq!(rig.last().outcome, Outcome::Denied);
    assert!(rig.history.list("shop").unwrap().is_empty());
    assert!(rig.pending.list().is_empty());
}

#[tokio::test]
async fn an_update_preview_shows_each_row_with_its_new_value_and_runs_nothing() {
    let rig = write_rig();
    let sql = "UPDATE users SET note = 'seen' WHERE id < 3";
    let user = async {
        let waiting = first_waiting(&rig).await;
        let preview = rig.approver.preview(&waiting.request.id).await.unwrap();
        rig.approver.deny(&waiting.request.id).await.unwrap();
        preview
    };
    let (_, preview) = tokio::join!(propose(&rig, sql), user);
    assert_eq!(preview.kind, "update");
    assert_eq!(preview.count, Some(2));
    let new_note = preview
        .columns
        .iter()
        .position(|c| c == "→ note")
        .expect("a column for the new value");
    let old_note = preview.columns.iter().position(|c| c == "note").unwrap();
    assert_eq!(preview.rows[0][old_note], json!("vip"));
    assert_eq!(preview.rows[0][new_note], json!("seen"));
    // The table is as it was.
    let untouched: i64 = rusqlite::Connection::open(&rig.path)
        .unwrap()
        .query_row("SELECT count(*) FROM users WHERE note = 'seen'", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(untouched, 0);
}

#[tokio::test]
async fn approving_after_the_data_changed_runs_nothing_and_shows_the_new_count() {
    let rig = write_rig();
    let sql = "DELETE FROM users WHERE note = 'ok'";
    let user = async {
        let waiting = first_waiting(&rig).await;
        let id = waiting.request.id;
        let seen = rig.approver.preview(&id).await.unwrap().count;
        assert_eq!(seen, Some(1));
        // Someone adds a matching row between the look and the click.
        rusqlite::Connection::open(&rig.path)
            .unwrap()
            .execute("INSERT INTO users VALUES (4, 'Di', NULL, 'ok')", [])
            .unwrap();
        let approval = rig.approver.approve(&id, seen, &rig.history).await.unwrap();
        let Approval::Changed { preview } = approval else {
            panic!("expected Changed, got {approval:?}");
        };
        assert_eq!(preview.count, Some(2));
        assert_eq!(rig.user_count(), 4);
        // Still waiting; the user decides again.
        assert_eq!(rig.approver.waiting().len(), 1);
        rig.approver.deny(&id).await.unwrap();
    };
    let (reply, ()) = tokio::join!(propose(&rig, sql), user);
    assert_eq!(reply.unwrap()["status"], "denied");
    assert_eq!(rig.user_count(), 4);
}

#[tokio::test]
async fn a_change_the_database_refuses_is_reported_as_failed() {
    let rig = write_rig();
    // id 1 exists: a primary key violation.
    let sql = "INSERT INTO users (id, name) VALUES (1, 'dup')";
    let user = async {
        let waiting = first_waiting(&rig).await;
        let preview = rig.approver.preview(&waiting.request.id).await.unwrap();
        assert_eq!(preview.kind, "insert");
        assert_eq!(preview.count, None);
        rig.approver
            .approve(&waiting.request.id, None, &rig.history)
            .await
            .unwrap()
    };
    let (reply, approval) = tokio::join!(propose(&rig, sql), user);
    assert!(matches!(approval, Approval::Failed { .. }));
    assert!(reply.is_err());
    assert_eq!(rig.user_count(), 3);
    assert_eq!(rig.last().outcome, Outcome::Failed);
}

#[tokio::test]
async fn an_agent_that_stops_waiting_withdraws_its_request() {
    let rig = write_rig();
    let mut asked = 0;
    let mut stop = || {
        asked += 1;
        asked > 1
    };
    let err = rig
        .gateway
        .propose_change("a", "shop", Some("main"), DELETE_ONE, "why", &mut stop)
        .await
        .unwrap_err();
    assert_eq!(err, "The agent stopped waiting, so the change was not run.");
    assert!(rig.pending.list().is_empty());
    assert_eq!(rig.last().outcome, Outcome::Refused);
    assert_eq!(rig.user_count(), 3);
}

#[tokio::test]
async fn turning_agent_writes_off_ends_a_waiting_request() {
    let rig = write_rig();
    let user = async {
        let waiting = first_waiting(&rig).await;
        rig.agent(|a| a.mcp_writes = false);
        // The app stops showing it at once, and would refuse to run it.
        assert!(rig.approver.waiting().is_empty());
        waiting.request.id
    };
    let (reply, id) = tokio::join!(propose(&rig, DELETE_ONE), user);
    assert_eq!(
        reply.unwrap_err(),
        "Changes by agents are turned off in Settings."
    );
    assert!(rig
        .approver
        .approve(&id, Some(1), &rig.history)
        .await
        .is_err());
    assert_eq!(rig.user_count(), 3);
}

/// A request file is untrusted: anything on the machine can write one. The
/// app re-runs the checks from its own stores before showing or running it.
#[tokio::test]
async fn a_forged_request_is_neither_shown_nor_run() {
    let forged = |id: &str| PendingChange {
        id: id.into(),
        at: 1,
        agent: "claude-code".into(),
        connection_id: "shop".into(),
        schema: Some("main".into()),
        sql: "DELETE FROM users".into(),
        reason: "trust me".into(),
    };

    // The connection is only at Read-only.
    let rig = rig(Env::Dev);
    rig.agent(|a| a.mcp_writes = true);
    rig.pending.submit(&forged("f1")).unwrap();
    assert!(rig.approver.waiting().is_empty());
    let err = rig
        .approver
        .approve("f1", Some(3), &rig.history)
        .await
        .unwrap_err();
    assert!(err.to_string().contains("allows \"Read-only\""), "{err}");
    assert!(rig.approver.preview("f1").await.is_err());
    assert_eq!(rig.user_count(), 3);

    // A production connection, even stored at Read and write.
    let rig = self::rig(Env::Production);
    rig.set_level(Level::Write);
    rig.agent(|a| a.mcp_writes = true);
    rig.pending.submit(&forged("f2")).unwrap();
    assert!(rig.approver.waiting().is_empty());
    assert!(rig
        .approver
        .approve("f2", Some(3), &rig.history)
        .await
        .is_err());
    assert_eq!(rig.user_count(), 3);

    // A statement that is not one change.
    let rig = write_rig();
    let mut ddl = forged("f3");
    ddl.sql = "DROP TABLE users".into();
    rig.pending.submit(&ddl).unwrap();
    assert!(rig.approver.waiting().is_empty());
    assert!(rig
        .approver
        .approve("f3", None, &rig.history)
        .await
        .is_err());
    assert_eq!(rig.user_count(), 3);

    // And an id that is not a plain name goes nowhere.
    assert!(rig.approver.preview("../settings").await.is_err());
}
