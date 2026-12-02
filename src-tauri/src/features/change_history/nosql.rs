//! Pieces the Cassandra, Redis and Typesense histories share: the entry
//! shapes, keeping an entry, and finishing an undo that writes row by row.
//!
//! None of these three engines can put several rows back all or nothing, so
//! each OK row is written on its own with whatever guard the engine has; a row
//! whose guard fails was changed in the moment between, and is skipped as a
//! conflict (the review says so up front: `atomic: false`).

use super::application::{new_id, now_ms, ApplyOutcome, CheckView, Limits};
use super::domain::{settle, Cant, Change, Entry, Source, State, Verdict};
use super::store::HistoryStore;
use crate::shared::error::AppError;

pub(super) fn entry(
    connection_id: &str,
    source: Source,
    schema: &str,
    table: &str,
    changes: Vec<Change>,
) -> Entry {
    Entry {
        id: new_id(),
        connection_id: connection_id.into(),
        at: now_ms(),
        source,
        schema_name: schema.into(),
        sql: String::new(),
        verb: String::new(),
        rows: Some(changes.len() as u64),
        changes,
        cant: None,
        limit: None,
        tables: vec![table.into()],
        side_effects: false,
        undone: Vec::new(),
        history: Vec::new(),
    }
}

/// A listed-but-not-undoable entry for `rows` rows of `table`.
pub(super) fn listed(
    connection_id: &str,
    source: Source,
    schema: &str,
    table: &str,
    rows: usize,
    why: Cant,
    limit: Option<usize>,
) -> Entry {
    Entry {
        rows: Some(rows as u64),
        cant: Some(why),
        limit: limit.map(|l| l as u64),
        ..entry(connection_id, source, schema, table, Vec::new())
    }
}

pub(super) fn keep(
    store: &HistoryStore,
    e: Option<Entry>,
    limits: &Limits,
) -> Result<Option<String>, AppError> {
    let Some(e) = e else { return Ok(None) };
    store.put(&e)?;
    store.prune(limits.keep_days, limits.keep_entries, now_ms())?;
    Ok(Some(e.id))
}

/// The review of an entry that cannot be undone.
pub(super) fn nothing_to_check() -> CheckView {
    CheckView {
        redo: false,
        verdicts: Vec::new(),
        statements: Vec::new(),
        sql: String::new(),
        atomic: false,
    }
}

/// The "changed since you reviewed" outcome: nothing was written.
pub(super) fn changed() -> ApplyOutcome {
    ApplyOutcome {
        applied: 0,
        skipped: 0,
        changed: true,
    }
}

/// Finish a row-by-row undo: a write whose guard failed is a conflict (that
/// row stays as it is), the rest are settled as undone (or redone).
pub(super) fn finish(
    store: &HistoryStore,
    mut entry: Entry,
    mut verdicts: Vec<Verdict>,
    went: &[(usize, bool)],
    redo: bool,
) -> Result<ApplyOutcome, AppError> {
    for (i, ok) in went {
        if !ok {
            if let Some(v) = verdicts.iter_mut().find(|v| v.i == *i) {
                v.state = State::Conflict;
            }
        }
    }
    let applied = verdicts.iter().filter(|v| v.state == State::Ok).count();
    let skipped = verdicts
        .iter()
        .filter(|v| v.state == State::Conflict)
        .count();
    settle(&mut entry, &verdicts, redo, now_ms());
    store.put(&entry)?;
    Ok(ApplyOutcome {
        applied,
        skipped,
        changed: false,
    })
}
