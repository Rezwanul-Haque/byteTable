//! Ports for agent access: where the per-connection levels and the activity
//! log live. Implemented by the file adapters in `infrastructure`, faked in
//! the application tests.
//!
//! Both are read fresh on every call rather than cached, because two processes
//! use them: the app writes a level, and the MCP server — a separate process
//! started by the agent's client — must see it on the agent's next call.

use std::collections::HashMap;

use crate::shared::error::AppError;

use super::domain::{ActivityEntry, Answer, Level, PendingChange};

/// The level stored per saved connection, keyed by connection id. A connection
/// with no entry is `Off`.
pub trait LevelStore: Send + Sync {
    fn all(&self) -> Result<HashMap<String, Level>, AppError>;

    /// Store `level` for one connection. Storing `Off` removes the entry.
    fn set(&self, connection_id: &str, level: Level) -> Result<(), AppError>;
}

/// The record of every call an agent made, including refused ones.
pub trait ActivityLog: Send + Sync {
    fn append(&self, entry: &ActivityEntry) -> Result<(), AppError>;

    /// Every entry, newest first.
    fn list(&self) -> Result<Vec<ActivityEntry>, AppError>;

    /// Forget the entries of one connection, or all of them for `None`.
    fn clear(&self, connection_id: Option<&str>) -> Result<(), AppError>;

    /// Drop entries older than `keep_days` and all but the newest
    /// `keep_entries` per connection.
    fn prune(&self, now_ms: u64, keep_days: u32, keep_entries: u32) -> Result<(), AppError>;
}

/// Changes agents proposed that wait for the user's answer.
///
/// Two processes use one store: the MCP server submits a request and waits,
/// the app lists requests and answers them. Nothing here decides anything —
/// an answer is only *carried*; the app runs an approved change itself, so a
/// forged answer runs nothing.
pub trait PendingStore: Send + Sync {
    // ---- the server's side ----
    /// File a request. It counts as waited-on until `withdraw`, or until the
    /// server stops calling `beat`.
    fn submit(&self, request: &PendingChange) -> Result<(), AppError>;
    /// Say the server is still waiting for this request.
    fn beat(&self, id: &str);
    /// The app's answer, once there is one.
    fn answer_of(&self, id: &str) -> Option<Answer>;
    /// Remove a request and its answer.
    fn withdraw(&self, id: &str);
    /// Whether an app that can show the approval dialog is running.
    fn app_alive(&self) -> bool;

    // ---- the app's side ----
    /// Requests a server is still waiting on and nobody answered, oldest first.
    fn list(&self) -> Vec<PendingChange>;
    fn get(&self, id: &str) -> Option<PendingChange>;
    fn answer(&self, id: &str, answer: &Answer) -> Result<(), AppError>;
    /// Say the app is running and showing requests.
    fn app_beat(&self);
}
