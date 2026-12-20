//! The app's half of a proposed change (ADR-0055): show it, and — only when
//! the user approves — run it.
//!
//! The MCP server process files a request and waits; it never runs a change.
//! This type lives in the running app, where the user is. That split is the
//! point of the design: an approval is a click in the app, handled in the
//! app's own memory, so nothing an agent can write to disk counts as one.
//!
//! A request file is therefore untrusted input. Before anything is shown or
//! run, the connection is looked up again and the gateway's checks are re-run
//! from the stores as they are now.
//!
//! - **Preview** never runs the statement. It runs the dry-run `SELECT` the
//!   query debugger builds for an `UPDATE` or `DELETE` (ADR-0021): the rows
//!   that would change, each with its new values beside it.
//! - **Approve** works the rows out again, then hands the statement to the
//!   change-history recorder (ADR-0016), which runs it in one transaction
//!   and keeps the before and after of every row, so it can be undone.

use std::collections::HashMap;
use std::sync::Arc;

use serde::Serialize;
use serde_json::Value;
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;

use crate::features::change_history::application::{record, Limits};
use crate::features::change_history::domain::Source;
use crate::features::change_history::store::HistoryStore;
use crate::features::connections::application::{
    close_connection, open_connection, ConnectionHandleId, ConnectionManager, ConnectorRegistry,
    OpenTarget, TransientSecrets,
};
use crate::features::connections::domain::{Env, SavedConnection};
use crate::features::connections::ports::ConnectionRepository;
use crate::features::connections::secrets::SecretStore;
use crate::features::query_debug;
use crate::features::settings::domain::Settings;
use crate::features::settings::ports::SettingsStore;
use crate::shared::engine::{Engine, EngineConnection};
use crate::shared::error::AppError;
use crate::shared::readonly::leading_keyword;

use super::super::domain::{
    check, ActivityEntry, Answer, AnswerKind, Call, Outcome, PendingChange, Tool,
};
use super::super::ports::{ActivityLog, LevelStore, PendingStore};
use super::{now_ms, CONNECT_TIMEOUT};

/// Rows of a preview sent to the dialog. The count is always the full one.
pub const PREVIEW_ROWS: usize = 50;

const GONE: &str = "This request is no longer waiting: the agent stopped waiting for an answer.";

/// A waiting request as the dialog shows it: the request, plus the facts
/// about its connection — read from the app's own registry, never from the
/// request.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Waiting {
    #[serde(flatten)]
    pub request: PendingChange,
    pub connection_name: String,
    pub env: Env,
    pub engine: Engine,
}

/// What a change would do, worked out without running it.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    /// `insert`, `update` or `delete`.
    pub kind: String,
    /// The target table, when the statement could be read.
    pub table: Option<String>,
    /// Rows the change would touch. `None` when that cannot be known without
    /// running it (an `INSERT`, or a statement the dry run cannot read).
    pub count: Option<u64>,
    pub columns: Vec<String>,
    /// The first [`PREVIEW_ROWS`] rows as they are now. For an `UPDATE`, each
    /// new value follows in a column named `→ <column>`.
    pub rows: Vec<Vec<Value>>,
    /// Why there are no rows to show, when there are none for a reason.
    pub unavailable: Option<String>,
}

/// How an approval ended.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Approval {
    /// It ran. `entry` is the change-history entry that can undo it.
    Done { rows: u64, entry: Option<String> },
    /// The rows it would touch are not the ones the user was shown. Nothing
    /// ran; here is what it would do now.
    Changed { preview: Preview },
    /// The database refused it. Nothing was kept; the agent was told.
    Failed { message: String },
}

pub struct Approver {
    repository: Arc<dyn ConnectionRepository>,
    settings: Box<dyn SettingsStore + Send + Sync>,
    levels: Arc<dyn LevelStore>,
    log: Arc<dyn ActivityLog>,
    pending: Arc<dyn PendingStore>,
    registry: ConnectorRegistry,
    secrets: Arc<dyn SecretStore>,
    /// Connections opened to preview and run agent changes. Kept apart from
    /// the workspaces' own: a change runs whether or not the connection is
    /// open in a tab, and never borrows a tab's session or transaction.
    manager: ConnectionManager,
    open: Mutex<HashMap<String, ConnectionHandleId>>,
}

impl Approver {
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

    fn settings(&self) -> Settings {
        self.settings.load().unwrap_or_default()
    }

    /// Whether agents may propose changes at all right now.
    fn writes_on(&self) -> bool {
        let agent = self.settings().agent;
        agent.mcp_on && agent.mcp_writes
    }

    /// Say the app is running, so a server knows a request will be seen.
    /// Silent while agent writes are off: then no request is accepted anyway.
    pub fn beat(&self) {
        if self.writes_on() {
            self.pending.app_beat();
        }
    }

    /// The requests waiting for an answer, oldest first. One whose connection
    /// is gone, or which the checks no longer allow, is left out: its server
    /// runs the same checks and withdraws it.
    pub fn waiting(&self) -> Vec<Waiting> {
        if !self.writes_on() {
            return Vec::new();
        }
        self.pending
            .list()
            .into_iter()
            .filter_map(|request| {
                let saved = self.allowed(&request).ok()?;
                Some(Waiting {
                    request,
                    connection_name: saved.name,
                    env: saved.env,
                    engine: saved.engine,
                })
            })
            .collect()
    }

    /// The request, if a server still waits on it and nobody answered it.
    fn request(&self, id: &str) -> Result<PendingChange, AppError> {
        self.pending
            .get(id)
            .ok_or_else(|| AppError::NotFound(GONE.into()))
    }

    /// Re-run the gateway's checks for a request, from the stores as they are
    /// now. Returns the connection it names.
    fn allowed(&self, request: &PendingChange) -> Result<SavedConnection, AppError> {
        let settings = self.settings();
        let saved = self
            .repository
            .get(&request.connection_id)?
            .ok_or_else(|| {
                AppError::NotFound("The connection this change names is gone.".into())
            })?;
        let stored = self
            .levels
            .all()?
            .get(&saved.id)
            .copied()
            .unwrap_or_default();
        check(
            &Call {
                tool: Tool::ProposeChange,
                stored,
                env: saved.env,
                engine: saved.engine,
                read_only: saved.read_only,
                sql: Some(&request.sql),
            },
            &settings.agent,
        )
        .map_err(|refusal| AppError::Invalid(refusal.message()))?;
        Ok(saved)
    }

    async fn handle(&self, saved_id: &str) -> Result<ConnectionHandleId, AppError> {
        let mut open = self.open.lock().await;
        if let Some(handle) = open.get(saved_id) {
            if self.manager.get_sql(handle).await.is_ok() {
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
            false,
        )
        .await?;
        open.insert(saved_id.to_string(), opened.handle_id.clone());
        Ok(opened.handle_id)
    }

    /// Close the connection kept for a saved id, once its request is answered
    /// and no other request waits on it.
    async fn release(&self, saved_id: &str) {
        if self
            .pending
            .list()
            .iter()
            .any(|r| r.connection_id == saved_id)
        {
            return;
        }
        if let Some(handle) = self.open.lock().await.remove(saved_id) {
            let _ = close_connection(&self.manager, &handle).await;
        }
    }

    /// What the change would do. Runs `SELECT`s only.
    pub async fn preview(&self, id: &str) -> Result<Preview, AppError> {
        let request = self.request(id)?;
        let saved = self.allowed(&request)?;
        let handle = self.handle(&saved.id).await?;
        self.dry_run(&handle, &request, saved.engine).await
    }

    async fn dry_run(
        &self,
        handle: &ConnectionHandleId,
        request: &PendingChange,
        engine: Engine,
    ) -> Result<Preview, AppError> {
        let kind = leading_keyword(&request.sql).unwrap_or_default();
        let mut preview = Preview {
            kind: kind.clone(),
            table: None,
            count: None,
            columns: Vec::new(),
            rows: Vec::new(),
            unavailable: None,
        };
        if kind == "insert" {
            return Ok(preview);
        }
        let plan = match query_debug::domain::plan(&request.sql, engine, None) {
            Ok(plan) => plan,
            Err(_) => {
                preview.unavailable = Some(
                    "ByteTable cannot read this statement well enough to show the rows it would \
                     change."
                        .into(),
                );
                return Ok(preview);
            }
        };
        preview.table = plan.write.as_ref().map(|w| w.table.clone());
        let Some(step) = plan.steps.iter().find(|s| s.key == "write") else {
            preview.unavailable = Some("This statement has no rows to show before it runs.".into());
            return Ok(preview);
        };
        let outcome = query_debug::application::run_step(
            &self.manager,
            handle,
            step,
            request.schema.clone(),
            &CancellationToken::new(),
        )
        .await?;
        if let Some(error) = outcome.error {
            // The database rejected the dry run — most often because it would
            // reject the statement itself (a table or column that is not there).
            preview.unavailable = Some(error);
            return Ok(preview);
        }
        preview.count = outcome.count;
        preview.columns = outcome.columns.into_iter().map(|c| c.name).collect();
        preview.rows = outcome.rows.into_iter().take(PREVIEW_ROWS).collect();
        Ok(preview)
    }

    /// Run a change the user approved. `seen` is the row count the dialog
    /// showed when they clicked; if the change would now touch a different
    /// number of rows, nothing runs and the fresh preview is returned.
    pub async fn approve(
        &self,
        id: &str,
        seen: Option<u64>,
        history: &HistoryStore,
    ) -> Result<Approval, AppError> {
        let request = self.request(id)?;
        let saved = self.allowed(&request)?;
        let handle = self.handle(&saved.id).await?;

        let preview = self.dry_run(&handle, &request, saved.engine).await?;
        if preview.count != seen {
            return Ok(Approval::Changed { preview });
        }
        if preview.count == Some(0) {
            return Err(AppError::Invalid(
                "This change matches no rows, so there is nothing to run.".into(),
            ));
        }

        let conn = self.manager.get_sql(&handle).await?;
        let schema = match &request.schema {
            Some(schema) => schema.clone(),
            None => default_schema(&*conn, saved.engine).await?,
        };
        let settings = self.settings();
        let limits = Limits {
            max_rows: settings.history.undo_max_rows as usize,
            keep_days: settings.history.undo_keep_days,
            keep_entries: settings.history.undo_keep_entries as usize,
        };
        // One last look: the server may have withdrawn the request (the agent
        // gave up, a switch was flipped) while the rows were being counted.
        self.request(id)?;
        self.allowed(&request)?;

        let recorded = record(
            &self.manager,
            history,
            &handle,
            &saved.id,
            std::slice::from_ref(&request.sql),
            &schema,
            Source::Agent,
            limits,
        )
        .await;
        let ran = match recorded {
            Ok(recorded) => match recorded.outcomes.into_iter().next() {
                Some(outcome) => match (outcome.result, outcome.error) {
                    (Some(result), None) => Ok((
                        result.row_count as u64,
                        recorded.entries.into_iter().next_back(),
                    )),
                    (_, error) => Err(error.unwrap_or_else(|| "The statement failed.".into())),
                },
                None => Err("The statement did not run.".into()),
            },
            Err(err) => Err(err.to_string()),
        };

        let approval = match ran {
            Ok((rows, entry)) => {
                self.settle(&request, AnswerKind::Approved, Some(rows), None)?;
                Approval::Done { rows, entry }
            }
            Err(message) => {
                self.settle(&request, AnswerKind::Failed, None, Some(message.clone()))?;
                Approval::Failed { message }
            }
        };
        self.release(&saved.id).await;
        Ok(approval)
    }

    /// Deny a change. Nothing runs.
    pub async fn deny(&self, id: &str) -> Result<(), AppError> {
        let request = self.request(id)?;
        self.settle(&request, AnswerKind::Denied, None, None)?;
        self.release(&request.connection_id).await;
        Ok(())
    }

    /// Write the answer for the waiting server, and the activity entry. The
    /// app logs these outcomes because it is the process that knows them: a
    /// server that died while waiting would otherwise leave a change that ran
    /// out of the log.
    fn settle(
        &self,
        request: &PendingChange,
        kind: AnswerKind,
        rows: Option<u64>,
        message: Option<String>,
    ) -> Result<(), AppError> {
        let now = now_ms();
        let entry = ActivityEntry {
            id: request.id.clone(),
            at: now,
            connection_id: Some(request.connection_id.clone()),
            agent: request.agent.clone(),
            tool: Tool::ProposeChange,
            outcome: match kind {
                AnswerKind::Approved => Outcome::Approved,
                AnswerKind::Denied => Outcome::Denied,
                AnswerKind::Failed => Outcome::Failed,
            },
            request: Some(request.sql.clone()),
            schema: request.schema.clone(),
            reason: message.clone(),
            sent: None,
            names: Vec::new(),
            plan_only: false,
            why: Some(request.reason.clone()).filter(|r| !r.trim().is_empty()),
            rows,
            elapsed_ms: now.saturating_sub(request.at),
        };
        // The log first: a change that ran must be in it even if the answer
        // cannot be written.
        let logged = self.log.append(&entry);
        self.pending.answer(
            &request.id,
            &Answer {
                kind,
                rows,
                message,
            },
        )?;
        logged
    }
}

/// The schema a statement runs in when the agent named none: the engine's
/// usual one when the connection has it, else the only one there is.
async fn default_schema(conn: &dyn EngineConnection, engine: Engine) -> Result<String, AppError> {
    let schemas: Vec<String> = conn
        .list_schemas()
        .await?
        .into_iter()
        .map(|s| s.name)
        .collect();
    let usual = match engine {
        Engine::Postgres => Some("public"),
        Engine::Sqlite => Some("main"),
        Engine::Mssql => Some("dbo"),
        _ => None,
    };
    if let Some(name) = usual.filter(|name| schemas.iter().any(|s| s == name)) {
        return Ok(name.to_string());
    }
    match schemas.as_slice() {
        [only] => Ok(only.clone()),
        _ => Err(AppError::Invalid(
            "The agent did not say which schema this change is for.".into(),
        )),
    }
}
