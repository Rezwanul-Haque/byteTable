//! Tauri command handlers for the app's own agent-access UI: the per-connection
//! levels, the activity log, the path an MCP client is told to launch, and the
//! changes agents proposed that wait for the user's answer.
//!
//! The app never serves an agent itself — that is the separate `bytetable mcp`
//! process (see `server`). These commands read and write the files the two
//! processes share, and — for an approved change only — run it.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use tauri::State;

use crate::features::change_history::commands::HistoryState;
use crate::features::connections::ports::ConnectionRepository;
use crate::features::settings::ports::SettingsStore;
use crate::shared::error::AppError;

use super::application::approval::{Approval, Approver, Preview, Waiting};
use super::domain::{storable, ActivityEntry, Level};
use super::ports::{ActivityLog, LevelStore};

/// Managed state for the agent-access slice, registered in `lib.rs`.
pub struct AgentAccessState {
    repository: Arc<dyn ConnectionRepository>,
    settings: Box<dyn SettingsStore + Send + Sync>,
    levels: Arc<dyn LevelStore>,
    log: Arc<dyn ActivityLog>,
    approver: Arc<Approver>,
}

impl AgentAccessState {
    pub fn new(
        repository: Arc<dyn ConnectionRepository>,
        settings: Box<dyn SettingsStore + Send + Sync>,
        levels: Arc<dyn LevelStore>,
        log: Arc<dyn ActivityLog>,
        approver: Arc<Approver>,
    ) -> Self {
        Self {
            repository,
            settings,
            levels,
            log,
            approver,
        }
    }
}

/// The level stored for every connection that has one. A connection missing
/// from the map is Off. These are the *stored* levels; the renderer applies
/// the same caps the gateway does when it displays them.
#[tauri::command]
pub async fn agent_levels(
    state: State<'_, AgentAccessState>,
) -> Result<HashMap<String, Level>, AppError> {
    state.levels.all()
}

/// Store a level for one connection. Refuses what the gateway would never
/// honour — "Read and write" on production or while agent writes are off, and
/// anything but Off on an engine agents cannot use — so the file never holds a
/// level that reads as more than the connection can have.
#[tauri::command]
pub async fn agent_level_set(
    state: State<'_, AgentAccessState>,
    connection_id: String,
    level: Level,
) -> Result<(), AppError> {
    let connection = state
        .repository
        .get(&connection_id)?
        .ok_or_else(|| AppError::NotFound(format!("saved connection '{connection_id}'")))?;
    let settings = state.settings.load()?;
    storable(
        level,
        connection.env,
        connection.engine,
        connection.read_only,
        &settings.agent,
    )
    .map_err(|refusal| AppError::Invalid(refusal.message()))?;
    state.levels.set(&connection_id, level)
}

/// The activity log, newest first, trimmed to the change-history limits first.
#[tauri::command]
pub async fn agent_activity(
    state: State<'_, AgentAccessState>,
) -> Result<Vec<ActivityEntry>, AppError> {
    let settings = state.settings.load()?;
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    // Trimming is housekeeping: a failure must not hide the log.
    let _ = state.log.prune(
        now,
        settings.history.undo_keep_days,
        settings.history.undo_keep_entries,
    );
    state.log.list()
}

/// Forget the activity of one connection, or all of it.
#[tauri::command]
pub async fn agent_activity_clear(
    state: State<'_, AgentAccessState>,
    connection_id: Option<String>,
) -> Result<(), AppError> {
    state.log.clear(connection_id.as_deref())
}

/// The absolute path of this executable — what an MCP client is told to run
/// (`<path> mcp`). Asked of the running app because the path differs per OS
/// and per install (inside the `.app` bundle on macOS).
#[tauri::command]
pub async fn agent_server_path() -> Result<String, AppError> {
    // An AppImage runs from a mount point that changes on every launch; the
    // path that stays valid is the AppImage file itself, which the runtime
    // puts in `APPIMAGE`.
    if let Some(appimage) = std::env::var_os("APPIMAGE").filter(|v| !v.is_empty()) {
        return Ok(appimage.to_string_lossy().into_owned());
    }
    Ok(std::env::current_exe()?.to_string_lossy().into_owned())
}

/// The changes agents proposed that wait for an answer, oldest first.
#[tauri::command]
pub async fn agent_pending(state: State<'_, AgentAccessState>) -> Result<Vec<Waiting>, AppError> {
    Ok(state.approver.waiting())
}

/// What a waiting change would do. Runs `SELECT`s only.
#[tauri::command]
pub async fn agent_pending_preview(
    state: State<'_, AgentAccessState>,
    id: String,
) -> Result<Preview, AppError> {
    state.approver.preview(&id).await
}

/// Run a change the user approved. `seen` is the row count the dialog showed
/// when they clicked: if the change would now touch a different number of
/// rows, nothing runs and the fresh preview comes back instead.
#[tauri::command]
pub async fn agent_pending_approve(
    state: State<'_, AgentAccessState>,
    history: State<'_, HistoryState>,
    id: String,
    seen: Option<u64>,
) -> Result<Approval, AppError> {
    state.approver.approve(&id, seen, &history.store).await
}

/// Deny a waiting change. Nothing runs.
#[tauri::command]
pub async fn agent_pending_deny(
    state: State<'_, AgentAccessState>,
    id: String,
) -> Result<(), AppError> {
    state.approver.deny(&id).await
}
