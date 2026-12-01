//! The change history for DynamoDB: record the writes ByteTable's editors make,
//! check what undo would do, and undo / redo.
//!
//! RECORDING reads each item's old version in the same call as the write
//! (`ReturnValues = ALL_OLD`), so nothing can change it in between; the new
//! version is what was written. One editor action — a grid save, a drawer
//! edit, a bulk delete — is one entry. Past the row limit (and past 100 items,
//! DynamoDB's transaction ceiling, since undo is one transaction) the write
//! still runs, fast, and the entry is listed as too large to undo.
//!
//! A PartiQL write is listed — its statement and "can't undo" — and not
//! captured: the statement says what it targets, not what it changed.
//!
//! UNDO is one `TransactWriteItems`: every row whose verdict is OK, each with
//! a condition that the item is still as reviewed (`domain::document`). If any
//! condition fails, DynamoDB writes nothing and the user sees "changed since".

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use serde_json::Value;

use crate::features::connections::application::{ConnectionHandleId, ConnectionManager};
use crate::shared::document::{
    ConditionalOp, ConditionalWrite, DocumentStoreConnection, KeySchema,
};
use crate::shared::error::AppError;

use super::application::{is_redo, new_id, now_ms, ApplyOutcome, CheckView, Limits};
use super::domain::document::{doc_change, doc_rows, key_object, op_text, undo_op, DocOp, Expect};
use super::domain::{check, flip, settle, Cant, Change, Current, Entry, Source, State};
use super::store::HistoryStore;

/// DynamoDB writes at most this many items in one transaction — and undo is
/// one transaction — so a bigger change is listed but cannot be undone.
const TRANSACT_MAX: usize = 100;

/// The table's key attributes, partition first.
fn pk_of(keys: &KeySchema) -> Vec<String> {
    std::iter::once(keys.pk.clone())
        .chain(keys.sk.clone())
        .collect()
}

/// The rows one editor action may record before it becomes "too large".
fn cap(limits: &Limits) -> usize {
    limits.max_rows.min(TRANSACT_MAX)
}

fn entry(connection_id: &str, source: Source, table: &str, changes: Vec<Change>) -> Entry {
    Entry {
        id: new_id(),
        connection_id: connection_id.into(),
        at: now_ms(),
        source,
        schema_name: String::new(),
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

/// A listed-but-not-undoable entry for `rows` items of `table`.
fn too_large(connection_id: &str, source: Source, table: &str, rows: usize, limit: usize) -> Entry {
    Entry {
        rows: Some(rows as u64),
        cant: Some(Cant::Large),
        limit: Some(limit as u64),
        ..entry(connection_id, source, table, Vec::new())
    }
}

fn keep(
    store: &HistoryStore,
    e: Option<Entry>,
    limits: &Limits,
) -> Result<Option<String>, AppError> {
    let Some(e) = e else { return Ok(None) };
    store.put(&e)?;
    store.prune(limits.keep_days, limits.keep_entries, now_ms())?;
    Ok(Some(e.id))
}

/// Write whole items (a grid save, a drawer's Save, an import) and record what
/// each replaced. Returns the entry id, or `None` when nothing changed.
#[allow(clippy::too_many_arguments)]
pub async fn record_put(
    manager: &ConnectionManager,
    store: &HistoryStore,
    handle: &ConnectionHandleId,
    connection_id: &str,
    table: &str,
    items: Vec<Value>,
    source: Source,
    limits: Limits,
) -> Result<Option<String>, AppError> {
    let conn = manager.get_document(handle).await?;
    if items.len() > cap(&limits) {
        // Too many to undo in one transaction: write fast and list it.
        let n = items.len();
        conn.batch_write(table, items).await?;
        return keep(
            store,
            Some(too_large(connection_id, source, table, n, cap(&limits))),
            &limits,
        );
    }
    let pk = pk_of(&conn.describe_table(table).await?.key_schema);
    let mut changes = Vec::new();
    for item in &items {
        let old = conn.put_item_returning_old(table, item.clone()).await?;
        // The item as DynamoDB now holds it, not as it was sent.
        let stored = conn.item_as_stored(item);
        changes.extend(doc_change("", table, &pk, old.as_ref(), Some(&stored)));
    }
    let e = (!changes.is_empty()).then(|| entry(connection_id, source, table, changes));
    keep(store, e, &limits)
}

/// Delete items by key (a drawer's Delete, a grid's "delete selected") and
/// record each one removed.
#[allow(clippy::too_many_arguments)]
pub async fn record_delete(
    manager: &ConnectionManager,
    store: &HistoryStore,
    handle: &ConnectionHandleId,
    connection_id: &str,
    table: &str,
    keys: Vec<Value>,
    source: Source,
    limits: Limits,
) -> Result<Option<String>, AppError> {
    let conn = manager.get_document(handle).await?;
    if keys.len() > cap(&limits) {
        let n = keys.len();
        conn.batch_delete(table, keys).await?;
        return keep(
            store,
            Some(too_large(connection_id, source, table, n, cap(&limits))),
            &limits,
        );
    }
    let pk = pk_of(&conn.describe_table(table).await?.key_schema);
    let mut changes = Vec::new();
    for key in keys {
        let old = conn.delete_item_returning_old(table, key).await?;
        changes.extend(doc_change("", table, &pk, old.as_ref(), None));
    }
    let e = (!changes.is_empty()).then(|| entry(connection_id, source, table, changes));
    keep(store, e, &limits)
}

/// List a PartiQL write that ran: its statement, and that it cannot be undone.
pub fn note_statement(
    store: &HistoryStore,
    connection_id: &str,
    statement: &str,
    limits: Limits,
) -> Result<Option<String>, AppError> {
    let verb = statement
        .split_whitespace()
        .next()
        .unwrap_or_default()
        .to_ascii_uppercase();
    let e = Entry {
        sql: statement.trim().into(),
        verb,
        rows: None,
        cant: Some(Cant::Unsupported),
        // The statement names its table; the History tab's table filter finds
        // a `cant` entry by its text.
        tables: Vec::new(),
        ..entry(connection_id, Source::Statement, "", Vec::new())
    };
    keep(store, Some(e), &limits)
}

/// The items an entry touched, as they are now, per table.
async fn current_of(conn: &Arc<dyn DocumentStoreConnection>, entry: &Entry) -> Current {
    let mut by_table: HashMap<String, (Vec<String>, Vec<Value>)> = HashMap::new();
    let mut seen = HashSet::new();
    for c in &entry.changes {
        let slot = by_table
            .entry(c.table.clone())
            .or_insert_with(|| (c.pk.clone(), Vec::new()));
        if seen.insert((c.table.clone(), super::domain::key_string(&c.key))) {
            slot.1.push(key_object(c));
        }
    }
    let mut current = Current::new();
    for (table, (pk, keys)) in by_table {
        // A table that cannot be read (dropped since) reads as gone.
        let rows = conn
            .get_items(&table, keys)
            .await
            .ok()
            .map(|items| doc_rows(&pk, &items));
        current.insert((String::new(), table), rows);
    }
    current
}

/// The writes for the rows whose verdict is OK, and their review lines.
fn writes_for(
    entry: &Entry,
    verdicts: &[super::domain::Verdict],
    redo: bool,
) -> (Vec<ConditionalWrite>, Vec<String>) {
    let mut writes = Vec::new();
    let mut lines = Vec::new();
    for v in verdicts.iter().filter(|v| v.state == State::Ok) {
        let orig = &entry.changes[v.i];
        let c = if redo { flip(orig) } else { orig.clone() };
        let Some(op) = undo_op(&c) else { continue };
        lines.push(op_text(&op));
        let key_attr = c.pk.first().cloned().unwrap_or_default();
        let (table, op, expect) = match op {
            DocOp::Put {
                table,
                item,
                expect,
            } => (table, ConditionalOp::Put(item), expect),
            DocOp::Delete { table, key, expect } => (table, ConditionalOp::Delete(key), expect),
        };
        writes.push(ConditionalWrite {
            table,
            op,
            key_attr,
            holds: match expect {
                Expect::Absent => None,
                Expect::Holds(h) => Some(h),
            },
        });
    }
    (writes, lines)
}

/// What undo (or redo) would do — the same review as SQL's, with the DynamoDB
/// writes in place of statements.
pub async fn check_entry(conn: &Arc<dyn DocumentStoreConnection>, entry: &Entry) -> CheckView {
    if entry.cant.is_some() {
        return CheckView {
            redo: false,
            verdicts: Vec::new(),
            statements: Vec::new(),
            sql: String::new(),
            atomic: true,
        };
    }
    let redo = is_redo(entry);
    let current = current_of(conn, entry).await;
    let verdicts = check(entry, &current, redo);
    let (_, statements) = writes_for(entry, &verdicts, redo);
    let sql = statements.join("\n");
    CheckView {
        redo,
        verdicts,
        statements,
        sql,
        atomic: true,
    }
}

/// Undo (or redo): check again; if every verdict still matches what was
/// reviewed, write the OK rows in one conditional transaction. A condition
/// that fails there (a change in the moment between) writes nothing either.
pub async fn apply_entry(
    conn: &Arc<dyn DocumentStoreConnection>,
    store: &HistoryStore,
    mut entry: Entry,
    reviewed: &[State],
) -> Result<ApplyOutcome, AppError> {
    if entry.cant.is_some() {
        return Err(AppError::Invalid("This change cannot be undone.".into()));
    }
    let redo = is_redo(&entry);
    let current = current_of(conn, &entry).await;
    let verdicts = check(&entry, &current, redo);
    let now: Vec<State> = verdicts.iter().map(|v| v.state).collect();
    let changed = ApplyOutcome {
        applied: 0,
        skipped: 0,
        changed: true,
    };
    if now != reviewed {
        return Ok(changed);
    }
    let (writes, _) = writes_for(&entry, &verdicts, redo);
    if !conn.transact_write(writes).await? {
        return Ok(changed);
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
