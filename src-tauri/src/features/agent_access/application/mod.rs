//! The gateway: the one path every agent call takes (ADR-0055).
//!
//! `Gateway` owns nothing agent-specific in memory except the connections it
//! has opened. Settings and levels are read from their stores on **every**
//! call, so a switch flipped or a level changed in the app applies to the
//! agent's very next call with no restart of the server process.
//!
//! Each tool method does the same five things in the same order: resolve the
//! connection, run the domain checks, do the work, shape what is sent back
//! (cap, mask), and write one activity entry — whether the call succeeded, was
//! refused or failed. A refused call never opens a connection.
//!
//! No Tauri here: the MCP server process drives this without a window.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};
use tokio::sync::Mutex;

use crate::features::connections::application::{
    close_connection, open_connection, ConnectionHandleId, ConnectionManager, ConnectorRegistry,
    OpenTarget, TransientSecrets,
};
use crate::features::connections::domain::SavedConnection;
use crate::features::connections::ports::ConnectionRepository;
use crate::features::connections::secrets::SecretStore;
use crate::features::explain;
use crate::features::settings::domain::Settings;
use crate::features::settings::ports::SettingsStore;
use crate::shared::engine::{
    ConnectionParams, Engine, EngineConnection, QueryOptions, QueryResult,
};
use crate::shared::error::AppError;

use super::domain::find::{self, FindArgs};
use super::domain::mask::{mask_doc, mask_nested_rows, mask_rows};
use super::domain::{
    check, effective_level, offered_tools, read_tool, ActivityEntry, AnswerKind, Call, Level,
    Outcome, PendingChange, Refusal, SentRows, Tool, LOG_SAMPLE_ROWS, NOT_YET,
};
use super::ports::{ActivityLog, LevelStore, PendingStore};
use reads::{Limits, Stopped};

pub mod approval;
mod catalog;
mod reads;

/// Tables one `search` returns with their full column lists.
pub const SEARCH_TABLE_CAP: usize = 50;
/// Table names an empty `search` returns.
pub const SEARCH_NAME_CAP: usize = 500;
/// Tables whose columns one `search` will read looking for a column-name match.
/// Bounds the catalog work on a very large schema; the reply says when it was hit.
pub const SEARCH_COLUMN_SCAN_CAP: usize = 200;
/// A table at or above this many rows is "very large" to the heavy-query guard.
pub const HEAVY_TABLE_ROWS: u64 = 1_000_000;
/// How long opening a connection for an agent may take.
pub(super) const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
/// How often a waiting `propose_change` looks for the user's answer.
const ANSWER_POLL: Duration = Duration::from_millis(250);

/// What a tool call hands back to the MCP layer: a JSON body on success, or
/// the one sentence of a refusal or failure.
pub type Reply = Result<Value, String>;

pub struct Gateway {
    repository: Arc<dyn ConnectionRepository>,
    settings: Box<dyn SettingsStore + Send + Sync>,
    levels: Arc<dyn LevelStore>,
    log: Arc<dyn ActivityLog>,
    pending: Arc<dyn PendingStore>,
    registry: ConnectorRegistry,
    secrets: Arc<dyn SecretStore>,
    manager: ConnectionManager,
    /// Connections this process opened for agents, by saved-connection id.
    open: Mutex<HashMap<String, ConnectionHandleId>>,
}

/// A call that got far enough to name a connection.
struct Target {
    saved: SavedConnection,
    stored: Level,
}

impl Gateway {
    pub fn new(
        repository: Arc<dyn ConnectionRepository>,
        settings: Box<dyn SettingsStore + Send + Sync>,
        levels: Arc<dyn LevelStore>,
        log: Arc<dyn ActivityLog>,
        pending: Arc<dyn PendingStore>,
        registry: ConnectorRegistry,
        secrets: Arc<dyn SecretStore>,
    ) -> Self {
        Self {
            repository,
            settings,
            levels,
            log,
            pending,
            registry,
            secrets,
            manager: ConnectionManager::new(),
            open: Mutex::new(HashMap::new()),
        }
    }

    /// The settings as they are on disk right now.
    pub fn settings(&self) -> Settings {
        self.settings.load().unwrap_or_default()
    }

    /// The tools to offer a client right now.
    pub fn tools(&self) -> Vec<Tool> {
        offered_tools(&self.settings().agent)
    }

    /// Trim the log to the change-history limits (ADR-0016). Best effort.
    pub fn prune_log(&self) {
        let settings = self.settings();
        let _ = self.log.prune(
            now_ms(),
            settings.history.undo_keep_days,
            settings.history.undo_keep_entries,
        );
    }

    /// Close every connection opened for agents.
    pub async fn shutdown(&self) {
        self.open.lock().await.clear();
        self.manager.close_all().await;
    }

    // ---- list_connections ---------------------------------------------------

    /// Every connection that is not Off: name, engine, environment and level.
    /// Never a host, port, user or path.
    pub async fn list_connections(&self, agent: &str) -> Reply {
        let started = Instant::now();
        let settings = self.settings();
        let mut entry = self.entry(agent, Tool::ListConnections, None);
        if !settings.agent.mcp_on {
            return self.refuse(entry, started, &Refusal::AccessOff);
        }
        let (saved, levels) = match self.registry_snapshot() {
            Ok(snapshot) => snapshot,
            Err(err) => return self.fail(entry, started, err.to_string()),
        };
        let shared: Vec<Value> = saved
            .iter()
            .filter_map(|conn| {
                let stored = levels.get(&conn.id).copied().unwrap_or_default();
                let level = effective_level(
                    stored,
                    conn.env,
                    conn.engine,
                    conn.read_only,
                    &settings.agent,
                );
                (level != Level::Off).then(|| {
                    json!({
                        "id": conn.id,
                        "name": conn.name,
                        "engine": conn.engine,
                        "environment": conn.env,
                        "level": level.label(),
                        "read_with": read_tool(conn.engine).map(Tool::name),
                    })
                })
            })
            .collect();
        entry.names = shared
            .iter()
            .filter_map(|c| c["name"].as_str().map(str::to_string))
            .collect();
        self.finish(entry, started, Outcome::Ok);
        Ok(json!({
            "connections": shared,
            "engines_not_supported_yet": NOT_YET
                .iter()
                .map(|e| e.display_name())
                .collect::<Vec<_>>(),
        }))
    }

    // ---- search -------------------------------------------------------------

    /// Tables and views whose name, or one of whose column names, contains
    /// `query`. Names and types only: never a row, a default or a comment.
    pub async fn search(
        &self,
        agent: &str,
        connection: &str,
        schema: Option<&str>,
        query: Option<&str>,
    ) -> Reply {
        let started = Instant::now();
        let query = query.map(str::trim).filter(|q| !q.is_empty());
        let mut entry = self.entry(agent, Tool::Search, None);
        entry.request = query.map(str::to_string);
        entry.schema = schema.map(str::to_string);

        let settings = self.settings();
        let target = match self.resolve(connection, &settings, &mut entry) {
            Ok(target) => target,
            Err(refusal) => return self.refuse(entry, started, &refusal),
        };
        let call = Call {
            tool: Tool::Search,
            stored: target.stored,
            env: target.saved.env,
            engine: target.saved.engine,
            read_only: target.saved.read_only,
            sql: None,
        };
        if let Err(refusal) = check(&call, &settings.agent) {
            return self.refuse(entry, started, &refusal);
        }

        // A table name is structure; a Redis key is data ("session:9f2c…").
        if target.saved.engine == Engine::Redis && target.stored < Level::Read {
            let why = format!(
                "Redis has no schema, and its key names can hold data, so search needs \"{}\" on \
                 this connection. It allows \"{}\".",
                Level::Read.label(),
                target.stored.label()
            );
            return self.refuse(entry, started, &Refusal::Other(why));
        }
        let db = match redis_db(&target.saved, schema) {
            Ok(db) => db,
            Err(refusal) => return self.refuse(entry, started, &refusal),
        };

        match self
            .search_engine(&target.saved, schema, query, db, &settings)
            .await
        {
            Ok((body, names)) => {
                entry.names = names;
                self.finish(entry, started, Outcome::Ok);
                Ok(body)
            }
            Err(err) => self.fail(entry, started, err.to_string()),
        }
    }

    // ---- run_query ----------------------------------------------------------

    /// One `SELECT`. With `explain`, the plan and no rows — nothing is run.
    pub async fn run_query(
        &self,
        agent: &str,
        connection: &str,
        schema: Option<&str>,
        sql: &str,
        explain: bool,
    ) -> Reply {
        let started = Instant::now();
        let mut entry = self.entry(agent, Tool::RunQuery, None);
        entry.request = Some(sql.to_string());
        entry.schema = schema.map(str::to_string);
        entry.plan_only = explain;

        let settings = self.settings();
        let target = match self.resolve(connection, &settings, &mut entry) {
            Ok(target) => target,
            Err(refusal) => return self.refuse(entry, started, &refusal),
        };
        let call = Call {
            tool: Tool::RunQuery,
            stored: target.stored,
            env: target.saved.env,
            engine: target.saved.engine,
            read_only: target.saved.read_only,
            sql: Some(sql),
        };
        if let Err(refusal) = check(&call, &settings.agent) {
            return self.refuse(entry, started, &refusal);
        }

        let handle = match self.handle(&target.saved.id).await {
            Ok(handle) => handle,
            Err(err) => return self.fail(entry, started, err.to_string()),
        };
        let schema_owned = schema.map(str::to_string);

        if explain && matches!(target.saved.engine, Engine::Cassandra | Engine::Dynamodb) {
            let why = format!(
                "{} gives no query plan. Call run_query without explain.",
                target.saved.engine.display_name()
            );
            return self.refuse(entry, started, &Refusal::Other(why));
        }
        if explain {
            return match explain::application::raw(&self.manager, &handle, sql, schema_owned, false)
                .await
            {
                Ok(plan) => {
                    self.finish(entry, started, Outcome::Ok);
                    Ok(json!({
                        "plan": { "columns": plan.columns, "rows": plan.rows },
                        "note": "This is the plan only. The query was not run.",
                    }))
                }
                Err(err) => self.fail(entry, started, err.to_string()),
            };
        }

        // Cassandra and DynamoDB have their own statement runners.
        if matches!(target.saved.engine, Engine::Cassandra | Engine::Dynamodb) {
            return self
                .run_statement(
                    entry,
                    started,
                    &target.saved,
                    &handle,
                    sql,
                    schema,
                    &settings,
                )
                .await;
        }

        // 8. The heavy-query guard: read the plan before running anything.
        if settings.agent.mcp_guard {
            if let Some(why) = self.heavy_scan(&handle, sql, schema).await {
                return self.refuse(entry, started, &Refusal::Heavy(why));
            }
        }

        // 9. Run it: read-only where the engine can, capped, timed.
        let cap = settings.agent.mcp_row_cap as usize;
        let timeout = Duration::from_secs(u64::from(settings.agent.mcp_timeout));
        let conn = match self.manager.get_sql(&handle).await {
            Ok(conn) => conn,
            Err(err) => return self.fail(entry, started, err.to_string()),
        };
        let run = read_only_query(&*conn, target.saved.engine, sql, schema, cap, timeout);
        // The server-side timeout is the real stop; this one, a little later,
        // covers engines that have none and a server that stopped answering.
        let result = match tokio::time::timeout(timeout + Duration::from_secs(2), run).await {
            Ok(Ok(result)) => result,
            Ok(Err(err)) => return self.fail(entry, started, err.to_string()),
            Err(_) => {
                // The session may be mid-statement: do not reuse it.
                self.forget(&target.saved.id).await;
                return self.fail(
                    entry,
                    started,
                    format!(
                        "The query took longer than {} seconds and was stopped.",
                        settings.agent.mcp_timeout
                    ),
                );
            }
        };

        let columns: Vec<String> = result.columns.iter().map(|c| c.name.clone()).collect();
        let mut rows = result.rows;
        let masked_columns = if settings.agent.mcp_mask {
            mask_rows(&columns, &mut rows, &settings.mask)
        } else {
            Vec::new()
        };
        entry.sent = Some(SentRows {
            columns,
            row_count: rows.len(),
            truncated: result.truncated,
            masked_columns: masked_columns.clone(),
            sample: rows.iter().take(LOG_SAMPLE_ROWS).cloned().collect(),
        });
        self.finish(entry, started, Outcome::Ok);

        let row_count = rows.len();
        let mut body = json!({
            "columns": result
                .columns
                .iter()
                .map(|c| json!({ "name": c.name, "type": c.type_hint }))
                .collect::<Vec<_>>(),
            "rows": rows,
            "row_count": row_count,
            "truncated": result.truncated,
            "masked_columns": masked_columns,
        });
        if result.truncated {
            body["note"] = json!(format!(
                "Only the first {cap} rows were sent. More rows match; narrow the query or \
                 aggregate to see the rest."
            ));
        }
        if !masked_columns.is_empty() {
            body["masking_note"] = json!(
                "Values in masked_columns were replaced before sending and are not the real values."
            );
        }
        Ok(body)
    }

    /// `run_query` on an engine whose statements are not SQL's.
    #[allow(clippy::too_many_arguments)]
    async fn run_statement(
        &self,
        mut entry: ActivityEntry,
        started: Instant,
        saved: &SavedConnection,
        handle: &ConnectionHandleId,
        statement: &str,
        schema: Option<&str>,
        settings: &Settings,
    ) -> Reply {
        let limits = limits(settings);
        let work = async {
            if saved.engine == Engine::Cassandra {
                let conn = self.manager.get_wide_column(handle).await?;
                let keyspace = schema.map(str::trim).filter(|s| !s.is_empty());
                let keyspace = keyspace.or(match &saved.params {
                    ConnectionParams::Cassandra { keyspace, .. } => keyspace.as_deref(),
                    _ => None,
                });
                reads::cassandra(&conn, statement, keyspace, limits).await
            } else {
                let conn = self.manager.get_document(handle).await?;
                reads::dynamo(&conn, statement, limits).await
            }
        };
        let read = match self.timed(&saved.id, settings, work).await {
            Ok(read) => read,
            Err(stopped) => return self.stop(entry, started, stopped),
        };

        let columns: Vec<String> = read.columns.iter().map(|(name, _)| name.clone()).collect();
        let mut rows = read.rows;
        let masked = if settings.agent.mcp_mask {
            mask_nested_rows(&columns, &mut rows, &settings.mask)
        } else {
            Vec::new()
        };
        entry.sent = Some(SentRows {
            columns,
            row_count: rows.len(),
            truncated: read.truncated,
            masked_columns: masked.clone(),
            sample: rows.iter().take(LOG_SAMPLE_ROWS).cloned().collect(),
        });
        self.finish(entry, started, Outcome::Ok);

        let mut body = json!({
            "columns": read
                .columns
                .iter()
                .map(|(name, ty)| json!({ "name": name, "type": (!ty.is_empty()).then_some(ty) }))
                .collect::<Vec<_>>(),
            "row_count": rows.len(),
            "rows": rows,
            "truncated": read.truncated,
            "masked_columns": masked,
        });
        if let Some(note) = read.note {
            body["note"] = json!(note);
        } else if read.truncated {
            body["note"] = json!(format!(
                "Only the first {} rows were sent. More rows match; narrow the query to see the \
                 rest.",
                limits.cap
            ));
        }
        if !masked.is_empty() {
            body["masking_note"] = json!(MASKING_NOTE);
        }
        Ok(body)
    }

    // ---- find_documents ------------------------------------------------------

    /// Documents from a MongoDB collection, an Elasticsearch index or a
    /// Typesense collection.
    pub async fn find_documents(&self, agent: &str, connection: &str, args: &FindArgs) -> Reply {
        let started = Instant::now();
        let mut entry = self.entry(agent, Tool::FindDocuments, None);
        entry.request = Some(find_text(args));
        entry.schema = args.schema.clone();

        let settings = self.settings();
        let target = match self.allowed(Tool::FindDocuments, connection, &settings, &mut entry) {
            Ok(target) => target,
            Err(refusal) => return self.refuse(entry, started, &refusal),
        };
        let saved = &target.saved;
        if let Err(why) = find::check(saved.engine, args) {
            return self.refuse(entry, started, &Refusal::Other(why));
        }

        let limits = limits(&settings);
        let work = async {
            let handle = self.handle(&saved.id).await?;
            match saved.engine {
                Engine::Mongodb => {
                    let conn = self.manager.get_mongo(&handle).await?;
                    let db = match &saved.params {
                        ConnectionParams::Mongodb { database, .. } => database.as_deref(),
                        _ => None,
                    };
                    reads::mongo(&conn, args, db, limits).await
                }
                Engine::Elasticsearch => {
                    let conn = self.manager.get_index_store(&handle).await?;
                    reads::elastic(&conn, args, limits).await
                }
                _ => {
                    let conn = self.manager.get_search(&handle).await?;
                    reads::typesense(&conn, args, limits).await
                }
            }
        };
        let found = match self.timed(&saved.id, &settings, work).await {
            Ok(found) => found,
            Err(stopped) => return self.stop(entry, started, stopped),
        };

        let mut docs = found.docs;
        let mut masked = Vec::new();
        if settings.agent.mcp_mask {
            for doc in &mut docs {
                mask_doc(doc, &settings.mask, &mut masked);
            }
        }
        entry.sent = Some(sent_docs(&docs, found.truncated, &masked));
        self.finish(entry, started, Outcome::Ok);

        let mut body = json!({
            "count": docs.len(),
            "total_matching": found.total,
            "documents": docs,
            "truncated": found.truncated,
            "masked_fields": masked,
        });
        if found.truncated {
            body["note"] = json!(
                "More documents match than were sent. Narrow the filter, or ask for fewer fields."
            );
        }
        if !masked.is_empty() {
            body["masking_note"] = json!(MASKING_NOTE);
        }
        Ok(body)
    }

    // ---- read_key --------------------------------------------------------------

    /// One Redis key: its type, time to live and value.
    pub async fn read_key(
        &self,
        agent: &str,
        connection: &str,
        schema: Option<&str>,
        key: &str,
    ) -> Reply {
        let started = Instant::now();
        let mut entry = self.entry(agent, Tool::ReadKey, None);
        entry.request = Some(key.to_string());
        entry.schema = schema.map(str::to_string);

        let settings = self.settings();
        let target = match self.allowed(Tool::ReadKey, connection, &settings, &mut entry) {
            Ok(target) => target,
            Err(refusal) => return self.refuse(entry, started, &refusal),
        };
        let db = match redis_db(&target.saved, schema) {
            Ok(db) => db,
            Err(refusal) => return self.refuse(entry, started, &refusal),
        };
        let work = async {
            let handle = self.handle(&target.saved.id).await?;
            let conn = self.manager.get_kv(&handle).await?;
            reads::redis_key(&conn, db, key, &settings).await
        };
        let read = match self.timed(&target.saved.id, &settings, work).await {
            Ok(read) => read,
            Err(stopped) => return self.stop(entry, started, stopped),
        };
        let sample = match &read.body["value"] {
            Value::Array(items) => items.iter().take(LOG_SAMPLE_ROWS).cloned().collect(),
            value => vec![value.clone()],
        };
        entry.sent = Some(SentRows {
            columns: vec!["value".into()],
            row_count: read.count,
            truncated: read.truncated,
            masked_columns: read.masked.clone(),
            sample: sample.into_iter().map(|v| vec![v]).collect(),
        });
        self.finish(entry, started, Outcome::Ok);
        let mut body = read.body;
        if !read.masked.is_empty() {
            body["masking_note"] = json!(MASKING_NOTE);
        }
        Ok(body)
    }

    // ---- propose_change ----------------------------------------------------

    /// A change an agent asks for. This process never runs it: it files the
    /// request and waits. The running app shows it to the user, and — only if
    /// they approve — runs it there and writes the answer back.
    ///
    /// `stop` is asked between polls whether the client gave up (it cancelled
    /// the call, or closed the stream); the request is then withdrawn.
    ///
    /// An approved, denied or failed change is logged by the app, which is the
    /// process that knows what happened. A refusal or a wait that ends early
    /// is logged here.
    pub async fn propose_change(
        &self,
        agent: &str,
        connection: &str,
        schema: Option<&str>,
        sql: &str,
        reason: &str,
        stop: &mut dyn FnMut() -> bool,
    ) -> Reply {
        let started = Instant::now();
        let mut entry = self.entry(agent, Tool::ProposeChange, None);
        entry.request = Some(sql.to_string());
        entry.schema = schema.map(str::to_string);
        entry.why = Some(reason.to_string()).filter(|r| !r.trim().is_empty());

        if let Err(refusal) = self.may_change(connection, sql, &mut entry) {
            return self.refuse(entry, started, &refusal);
        }
        let Some(connection_id) = entry.connection_id.clone() else {
            return self.refuse(entry, started, &Refusal::NotShared);
        };
        if schema.is_none_or(|s| s.trim().is_empty()) {
            return self.refuse(
                entry,
                started,
                &Refusal::Other(
                    "propose_change needs the schema (or database) the change is for.".into(),
                ),
            );
        }
        // With no app running there is nobody to ask.
        if !self.pending.app_alive() {
            return self.refuse(entry, started, &Refusal::AppClosed);
        }

        let id = entry.id.clone();
        let request = PendingChange {
            id: id.clone(),
            at: entry.at,
            agent: agent.to_string(),
            connection_id,
            schema: schema.map(str::to_string),
            sql: sql.to_string(),
            reason: reason.chars().take(2000).collect(),
        };
        if let Err(err) = self.pending.submit(&request) {
            return self.fail(entry, started, err.to_string());
        }

        loop {
            tokio::time::sleep(ANSWER_POLL).await;
            if let Some(answer) = self.pending.answer_of(&id) {
                self.pending.withdraw(&id);
                return match answer.kind {
                    AnswerKind::Approved => Ok(json!({
                        "status": "approved",
                        "rows_changed": answer.rows,
                        "note": "The user approved this change and it ran.",
                    })),
                    AnswerKind::Denied => Ok(json!({
                        "status": "denied",
                        "note": "The user denied this change. It did not run. Do not retry it \
                                 unless the user asks.",
                    })),
                    AnswerKind::Failed => Err(answer.message.unwrap_or_else(|| {
                        "The change was approved but the database refused it. Nothing was changed."
                            .into()
                    })),
                };
            }
            let ended = if stop() {
                Some(Refusal::Other(
                    "The agent stopped waiting, so the change was not run.".into(),
                ))
            } else if let Err(refusal) = self.may_change(connection, sql, &mut entry) {
                // A switch flipped, a level lowered or a tag changed while
                // waiting ends the wait: the request is no longer allowed.
                Some(refusal)
            } else if !self.pending.app_alive() {
                Some(Refusal::Other(
                    "ByteTable was closed before the change was answered. It did not run.".into(),
                ))
            } else {
                None
            };
            if let Some(refusal) = ended {
                self.pending.withdraw(&id);
                return self.refuse(entry, started, &refusal);
            }
            self.pending.beat(&id);
        }
    }

    /// Checks 1 to 7 for a proposed change, from the stores as they are now.
    fn may_change(
        &self,
        connection: &str,
        sql: &str,
        entry: &mut ActivityEntry,
    ) -> Result<(), Refusal> {
        let settings = self.settings();
        let target = self.resolve(connection, &settings, entry)?;
        check(
            &Call {
                tool: Tool::ProposeChange,
                stored: target.stored,
                env: target.saved.env,
                engine: target.saved.engine,
                read_only: target.saved.read_only,
                sql: Some(sql),
            },
            &settings.agent,
        )
    }

    // ---- internals ----------------------------------------------------------

    /// Resolve a connection and run the checks for a tool that carries no
    /// statement.
    fn allowed(
        &self,
        tool: Tool,
        connection: &str,
        settings: &Settings,
        entry: &mut ActivityEntry,
    ) -> Result<Target, Refusal> {
        let target = self.resolve(connection, settings, entry)?;
        check(
            &Call {
                tool,
                stored: target.stored,
                env: target.saved.env,
                engine: target.saved.engine,
                read_only: target.saved.read_only,
                sql: None,
            },
            &settings.agent,
        )?;
        Ok(target)
    }

    /// Run a read against the clock. Where the engine takes a timeout of its
    /// own that is the real stop; this one, a little later, covers the rest.
    async fn timed<T>(
        &self,
        saved_id: &str,
        settings: &Settings,
        work: impl std::future::Future<Output = Result<T, Stopped>>,
    ) -> Result<T, Stopped> {
        let limit = limits(settings).timeout + Duration::from_secs(2);
        match tokio::time::timeout(limit, work).await {
            Ok(done) => done,
            Err(_) => {
                self.forget(saved_id).await;
                Err(Stopped::Failed(AppError::Database(format!(
                    "The query took longer than {} seconds and was stopped.",
                    settings.agent.mcp_timeout
                ))))
            }
        }
    }

    fn stop(&self, entry: ActivityEntry, started: Instant, stopped: Stopped) -> Reply {
        match stopped {
            Stopped::Refused(refusal) => self.refuse(entry, started, &refusal),
            Stopped::Failed(err) => self.fail(entry, started, err.to_string()),
        }
    }

    /// `search` on whatever engine the connection is.
    async fn search_engine(
        &self,
        saved: &SavedConnection,
        schema: Option<&str>,
        query: Option<&str>,
        db: u8,
        settings: &Settings,
    ) -> Result<(Value, Vec<String>), AppError> {
        let handle = self.handle(&saved.id).await?;
        let m = &self.manager;
        let catalog: Box<dyn catalog::Catalog> = match saved.engine {
            Engine::Redis => {
                let conn = m.get_kv(&handle).await?;
                return reads::redis_keys(&conn, db, query, settings).await;
            }
            Engine::Cassandra => Box::new(catalog::Wide(m.get_wide_column(&handle).await?)),
            Engine::Dynamodb => Box::new(catalog::Dynamo(m.get_document(&handle).await?)),
            Engine::Mongodb => Box::new(catalog::Mongo {
                conn: m.get_mongo(&handle).await?,
                mask: settings.mask.clone(),
            }),
            Engine::Elasticsearch => Box::new(catalog::Index(m.get_index_store(&handle).await?)),
            Engine::Typesense => Box::new(catalog::Search(m.get_search(&handle).await?)),
            _ => Box::new(catalog::Sql(m.get_sql(&handle).await?)),
        };
        catalog::search(&*catalog, schema, query).await
    }

    fn registry_snapshot(
        &self,
    ) -> Result<(Vec<SavedConnection>, HashMap<String, Level>), AppError> {
        Ok((self.repository.list()?, self.levels.all()?))
    }

    /// Find the connection an agent named — by id, or by its exact name
    /// (case-insensitive). Runs the "is agent access on at all" check first so
    /// that, while it is off, an agent cannot even learn which names exist.
    fn resolve(
        &self,
        named: &str,
        settings: &Settings,
        entry: &mut ActivityEntry,
    ) -> Result<Target, Refusal> {
        if !settings.agent.mcp_on {
            return Err(Refusal::AccessOff);
        }
        let (saved, levels) = self
            .registry_snapshot()
            .map_err(|err| Refusal::Other(err.to_string()))?;
        let named = named.trim();
        let mut matches: Vec<&SavedConnection> = saved.iter().filter(|c| c.id == named).collect();
        if matches.is_empty() {
            matches = saved
                .iter()
                .filter(|c| c.name.eq_ignore_ascii_case(named))
                .collect();
        }
        // An unknown name and a connection left at Off read the same to the
        // agent: neither tells it more than it asked.
        let Some(found) = matches.first() else {
            return Err(Refusal::NotShared);
        };
        if matches.len() > 1 {
            return Err(Refusal::Other(format!(
                "Several connections are named \"{named}\". Use the id from list_connections."
            )));
        }
        entry.connection_id = Some(found.id.clone());
        Ok(Target {
            saved: (*found).clone(),
            stored: levels.get(&found.id).copied().unwrap_or_default(),
        })
    }

    /// The open handle for a saved connection, opening it on first use.
    async fn handle(&self, saved_id: &str) -> Result<ConnectionHandleId, AppError> {
        let mut open = self.open.lock().await;
        if let Some(handle) = open.get(saved_id) {
            // Every handle opened below is read-only, and the manager forgets
            // that with the handle, so this asks "is it still open?" of any
            // engine.
            if self.manager.is_read_only(handle).await {
                return Ok(handle.clone());
            }
        }
        let opened = open_connection(
            &*self.repository,
            &self.registry,
            &*self.secrets,
            &self.manager,
            OpenTarget::SavedId(saved_id.to_string()),
            &TransientSecrets::new(None, None),
            CONNECT_TIMEOUT,
            // Belt and braces: the handle itself is a read-only workspace, so
            // any named mutation command would be refused on it too.
            true,
        )
        .await?;
        open.insert(saved_id.to_string(), opened.handle_id.clone());
        Ok(opened.handle_id)
    }

    /// Drop (and close) the cached connection for a saved id.
    async fn forget(&self, saved_id: &str) {
        if let Some(handle) = self.open.lock().await.remove(saved_id) {
            let _ = close_connection(&self.manager, &handle).await;
        }
    }

    /// The heavy-query guard. `Some(reason)` when the plan reads a very large
    /// table from end to end; `None` when it does not, or when the engine
    /// gives no plan to judge by (the timeout still applies).
    ///
    /// One shape is let through on purpose: a plain `SELECT … LIMIT n` with no
    /// sort, grouping or de-duplication above the scan. The planner calls it a
    /// sequential scan, but it stops after `n` rows, and it is the first thing
    /// any agent does to see what a table holds.
    async fn heavy_scan(
        &self,
        handle: &ConnectionHandleId,
        sql: &str,
        schema: Option<&str>,
    ) -> Option<String> {
        use explain::domain::NodeKind;
        let plan =
            explain::application::plan(&self.manager, handle, sql, schema.map(str::to_string))
                .await
                .ok()
                .flatten()?;
        let has = |kind: NodeKind| plan.nodes.iter().any(|n| n.kind == kind);
        if has(NodeKind::Limit)
            && !has(NodeKind::Sort)
            && !has(NodeKind::Agg)
            && !has(NodeKind::Unique)
        {
            return None;
        }
        let scanned: Vec<String> = plan
            .nodes
            .iter()
            .filter(|n| n.node.starts_with("Seq Scan"))
            .filter_map(|n| n.rel.clone())
            .collect();
        if scanned.is_empty() {
            return None;
        }
        let conn = self.manager.get_sql(handle).await.ok()?;
        let sizes = table_sizes(&*conn, schema).await;
        scanned.iter().find_map(|rel| {
            let table = rel.rsplit('.').next().unwrap_or(rel).trim_matches('"');
            let rows = *sizes.get(&table.to_lowercase())?;
            (rows >= HEAVY_TABLE_ROWS).then(|| {
                format!(
                    "This query would read all of \"{table}\" (about {rows} rows) from end to end. \
                     Filter on an indexed column, or add a LIMIT without ORDER BY, and try again."
                )
            })
        })
    }

    fn entry(&self, agent: &str, tool: Tool, connection_id: Option<String>) -> ActivityEntry {
        ActivityEntry {
            id: uuid::Uuid::new_v4().to_string(),
            at: now_ms(),
            connection_id,
            agent: agent.to_string(),
            tool,
            outcome: Outcome::Ok,
            request: None,
            schema: None,
            reason: None,
            sent: None,
            names: Vec::new(),
            plan_only: false,
            why: None,
            rows: None,
            elapsed_ms: 0,
        }
    }

    /// Write the entry. A log that cannot be written must not turn a good
    /// answer into an error, but it is said on stderr (the MCP client's log).
    fn finish(&self, mut entry: ActivityEntry, started: Instant, outcome: Outcome) {
        entry.outcome = outcome;
        entry.elapsed_ms = started.elapsed().as_millis() as u64;
        if let Err(err) = self.log.append(&entry) {
            eprintln!("agent access: could not write the activity log: {err}");
        }
    }

    fn refuse(&self, mut entry: ActivityEntry, started: Instant, refusal: &Refusal) -> Reply {
        let message = refusal.message();
        entry.reason = Some(message.clone());
        self.finish(entry, started, Outcome::Refused);
        Err(message)
    }

    fn fail(&self, mut entry: ActivityEntry, started: Instant, message: String) -> Reply {
        entry.reason = Some(message.clone());
        self.finish(entry, started, Outcome::Failed);
        Err(message)
    }
}

const MASKING_NOTE: &str =
    "The masked values were replaced before sending and are not the real values.";

fn limits(settings: &Settings) -> Limits {
    Limits {
        cap: settings.agent.mcp_row_cap as usize,
        timeout: Duration::from_secs(u64::from(settings.agent.mcp_timeout)),
        guard: settings.agent.mcp_guard,
    }
}

/// The Redis database a call means: the number in `schema`, else the
/// connection's own. Any other engine gets 0, which it ignores.
fn redis_db(saved: &SavedConnection, schema: Option<&str>) -> Result<u8, Refusal> {
    let ConnectionParams::Redis { db_index, .. } = &saved.params else {
        return Ok(0);
    };
    let Some(named) = schema.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(*db_index);
    };
    named
        .trim_start_matches("db")
        .parse()
        .map_err(|_| Refusal::Other("On Redis, schema is a database number such as 0.".into()))
}

/// A `find_documents` call as the activity log shows it.
fn find_text(args: &FindArgs) -> String {
    let mut out = serde_json::Map::new();
    out.insert("collection".into(), json!(args.collection));
    for (name, value) in [
        ("filter", args.filter.clone()),
        ("text", args.text.as_ref().map(|t| json!(t))),
        ("sort", args.sort.clone()),
        (
            "fields",
            (!args.fields.is_empty()).then(|| json!(args.fields)),
        ),
        ("limit", args.limit.map(|n| json!(n))),
    ] {
        if let Some(value) = value {
            out.insert(name.into(), value);
        }
    }
    Value::Object(out).to_string()
}

/// Documents as the log keeps them: the first few, one column per top-level
/// field.
fn sent_docs(docs: &[Value], truncated: bool, masked: &[String]) -> SentRows {
    let sample = &docs[..docs.len().min(LOG_SAMPLE_ROWS)];
    let mut columns: Vec<String> = Vec::new();
    for key in sample
        .iter()
        .filter_map(Value::as_object)
        .flat_map(|doc| doc.keys())
    {
        if !columns.contains(key) {
            columns.push(key.clone());
        }
    }
    SentRows {
        row_count: docs.len(),
        truncated,
        masked_columns: masked.to_vec(),
        sample: sample
            .iter()
            .map(|doc| {
                columns
                    .iter()
                    .map(|c| doc.get(c).cloned().unwrap_or(Value::Null))
                    .collect()
            })
            .collect(),
        columns,
    }
}

pub(super) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Run one already-checked `SELECT` so that the database itself would refuse a
/// write, where the engine has a way to say so:
///
/// - **PostgreSQL** — a `READ ONLY` transaction, with `statement_timeout` set
///   for that transaction only.
/// - **MySQL** — a `READ ONLY` transaction, with `MAX_EXECUTION_TIME` set for
///   the session and put back afterwards (the session returns to a pool).
/// - **SQLite** — `PRAGMA query_only`, switched on around the statement.
/// - **SQL Server, ClickHouse** — no equivalent reachable here, so the
///   statement classifier is the only guard. Recorded in ADR-0055.
///
/// The transaction is rolled back, never committed: a read has nothing to keep.
async fn read_only_query(
    conn: &dyn EngineConnection,
    engine: Engine,
    sql: &str,
    schema: Option<&str>,
    cap: usize,
    timeout: Duration,
) -> Result<QueryResult, AppError> {
    let plain = || async {
        conn.run_query(
            sql,
            QueryOptions {
                row_limit: cap,
                schema: schema.map(str::to_string),
            },
        )
        .await
    };
    let (before, after): (Vec<String>, Vec<&str>) = match engine {
        Engine::Postgres => (
            vec![
                "BEGIN READ ONLY".into(),
                format!("SET LOCAL statement_timeout = {}", timeout.as_millis()),
            ],
            vec!["ROLLBACK"],
        ),
        Engine::Mysql => (
            vec![
                format!("SET SESSION MAX_EXECUTION_TIME = {}", timeout.as_millis()),
                "START TRANSACTION READ ONLY".into(),
            ],
            vec!["ROLLBACK", "SET SESSION MAX_EXECUTION_TIME = 0"],
        ),
        Engine::Sqlite => (
            vec!["PRAGMA query_only = ON".into()],
            vec!["PRAGMA query_only = OFF"],
        ),
        _ => return plain().await,
    };
    let mut session = match conn.pin(schema.map(str::to_string)).await {
        Ok(session) => session,
        Err(AppError::Unsupported(_)) => return plain().await,
        Err(err) => return Err(err),
    };
    let mut outcome = Ok(());
    for statement in &before {
        if let Err(err) = session.query(statement, 1).await {
            outcome = Err(err);
            break;
        }
    }
    let result = match outcome {
        Ok(()) => session.query(sql, cap).await,
        Err(err) => Err(err),
    };
    // Always unwind, even after a failure: the session goes back to a pool.
    for statement in after {
        let _ = session.query(statement, 1).await;
    }
    result
}

/// Approximate row counts by lower-cased table name, for the heavy-query
/// guard. Best effort: a schema that cannot be listed contributes nothing.
async fn table_sizes(conn: &dyn EngineConnection, schema: Option<&str>) -> HashMap<String, u64> {
    let schemas: Vec<String> = match schema {
        Some(name) => vec![name.to_string()],
        None => conn
            .list_schemas()
            .await
            .map(|all| all.into_iter().map(|s| s.name).collect())
            .unwrap_or_default(),
    };
    let mut sizes = HashMap::new();
    for name in schemas {
        if let Ok(tables) = conn.list_tables(&name).await {
            for table in tables {
                if let Some(rows) = table.approx_row_count {
                    let slot = sizes.entry(table.name.to_lowercase()).or_insert(0);
                    *slot = (*slot).max(rows);
                }
            }
        }
    }
    sizes
}

#[cfg(test)]
mod tests;
