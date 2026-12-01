//! The change history for MongoDB: record the writes ByteTable's editors make,
//! check what undo would do, and undo / redo. The same shape as `dynamo`.
//!
//! RECORDING reads each document's old version in the same call as the write
//! (`findOneAndReplace` / `findOneAndDelete` hand it back); an insert has none.
//! One editor action — a document save, an insert, a bulk delete, an import —
//! is one entry; past the row limit the write runs fast and is listed as too
//! large to undo. The key is `_id`.
//!
//! UNDO writes each OK row with a condition that the document is still as
//! reviewed. On a replica set or a mongos they run in ONE transaction — all or
//! nothing, like SQL and DynamoDB. A standalone server has no transactions:
//! each document is put back on its own, and one that changed in the moment
//! between is skipped as a conflict (the review says so: `atomic: false`).

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use serde_json::Value;

use crate::features::connections::application::{ConnectionHandleId, ConnectionManager};
use crate::shared::error::AppError;
use crate::shared::mongo::{MongoCondOp, MongoCondWrite, MongoConnection};

use super::application::{is_redo, new_id, now_ms, ApplyOutcome, CheckView, Limits};
use super::domain::document::{doc_change, doc_rows, mongo_op_text, undo_op, DocOp, Expect};
use super::domain::{
    check, flip, key_string, settle, Cant, Change, Current, Entry, Source, State, Verdict,
};
use super::store::HistoryStore;

fn pk() -> Vec<String> {
    vec!["_id".into()]
}

fn entry(connection_id: &str, source: Source, db: &str, coll: &str, changes: Vec<Change>) -> Entry {
    Entry {
        id: new_id(),
        connection_id: connection_id.into(),
        at: now_ms(),
        source,
        schema_name: db.into(),
        sql: String::new(),
        verb: String::new(),
        rows: Some(changes.len() as u64),
        changes,
        cant: None,
        limit: None,
        tables: vec![coll.into()],
        side_effects: false,
        undone: Vec::new(),
        history: Vec::new(),
    }
}

fn too_large(
    connection_id: &str,
    source: Source,
    db: &str,
    coll: &str,
    rows: usize,
    limit: usize,
) -> Entry {
    Entry {
        rows: Some(rows as u64),
        cant: Some(Cant::Large),
        limit: Some(limit as u64),
        ..entry(connection_id, source, db, coll, Vec::new())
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

/// Insert documents (a new document, an import) and record each as added.
#[allow(clippy::too_many_arguments)]
pub async fn record_insert(
    manager: &ConnectionManager,
    store: &HistoryStore,
    handle: &ConnectionHandleId,
    connection_id: &str,
    db: &str,
    coll: &str,
    docs: Vec<Value>,
    source: Source,
    limits: Limits,
) -> Result<Option<String>, AppError> {
    let conn = manager.get_mongo(handle).await?;
    if docs.len() > limits.max_rows {
        let n = docs.len();
        conn.insert_many(db, coll, docs).await?;
        let e = too_large(connection_id, source, db, coll, n, limits.max_rows);
        return keep(store, Some(e), &limits);
    }
    let mut changes = Vec::new();
    for mut doc in docs {
        let id = conn.insert_one(db, coll, doc.clone()).await?;
        // A document sent without an `_id` got one from the server: the
        // recorded "after" must carry it, or undo could not find it.
        if let Some(obj) = doc.as_object_mut() {
            obj.entry("_id").or_insert(id);
        }
        // The document as the server now holds it, not as it was sent.
        let stored = conn.as_stored(&doc);
        changes.extend(doc_change(db, coll, &pk(), None, Some(&stored)));
    }
    let e = (!changes.is_empty()).then(|| entry(connection_id, source, db, coll, changes));
    keep(store, e, &limits)
}

/// Replace a document by `_id` (a document editor's Save) and record what it
/// replaced. A document that no longer exists is an error: nothing was written.
#[allow(clippy::too_many_arguments)]
pub async fn record_replace(
    manager: &ConnectionManager,
    store: &HistoryStore,
    handle: &ConnectionHandleId,
    connection_id: &str,
    db: &str,
    coll: &str,
    id: Value,
    doc: Value,
    limits: Limits,
) -> Result<Option<String>, AppError> {
    let conn = manager.get_mongo(handle).await?;
    let old = conn
        .replace_returning_old(db, coll, id, doc.clone())
        .await?
        .ok_or_else(|| {
            AppError::NotFound("That document no longer exists, so nothing was saved.".into())
        })?;
    // Compared as the server now holds it: a value it could not keep as sent
    // (a date past the millisecond) must not read as a change that never
    // happened — nor, if it was the only edit, leave an entry with nothing to
    // undo.
    let stored = conn.as_stored(&doc);
    let e = doc_change(db, coll, &pk(), Some(&old), Some(&stored))
        .map(|c| entry(connection_id, Source::Grid, db, coll, vec![c]));
    keep(store, e, &limits)
}

/// Delete documents by `_id` (a single delete, a grid's "delete selected") and
/// record each one removed.
#[allow(clippy::too_many_arguments)]
pub async fn record_delete(
    manager: &ConnectionManager,
    store: &HistoryStore,
    handle: &ConnectionHandleId,
    connection_id: &str,
    db: &str,
    coll: &str,
    ids: Vec<Value>,
    source: Source,
    limits: Limits,
) -> Result<Option<String>, AppError> {
    let conn = manager.get_mongo(handle).await?;
    if ids.len() > limits.max_rows {
        let n = ids.len();
        conn.delete_many(db, coll, ids).await?;
        let e = too_large(connection_id, source, db, coll, n, limits.max_rows);
        return keep(store, Some(e), &limits);
    }
    let mut changes = Vec::new();
    for id in ids {
        let old = conn.delete_returning_old(db, coll, id).await?;
        changes.extend(doc_change(db, coll, &pk(), old.as_ref(), None));
    }
    let e = (!changes.is_empty()).then(|| entry(connection_id, source, db, coll, changes));
    keep(store, e, &limits)
}

/// The documents an entry touched, as they are now, per (db, collection).
async fn current_of(conn: &Arc<dyn MongoConnection>, entry: &Entry) -> Current {
    let mut by_coll: HashMap<(String, String), Vec<Value>> = HashMap::new();
    let mut seen = HashSet::new();
    for c in &entry.changes {
        if seen.insert((c.schema.clone(), c.table.clone(), key_string(&c.key))) {
            by_coll
                .entry((c.schema.clone(), c.table.clone()))
                .or_default()
                .extend(c.key.first().cloned());
        }
    }
    let mut current = Current::new();
    for ((db, coll), ids) in by_coll {
        let rows = conn
            .get_by_ids(&db, &coll, ids)
            .await
            .ok()
            .map(|docs| doc_rows(&pk(), &docs));
        current.insert((db, coll), rows);
    }
    current
}

/// The writes for the rows whose verdict is OK (with each one's index), and
/// their review lines.
fn writes_for(
    entry: &Entry,
    verdicts: &[Verdict],
    redo: bool,
) -> (Vec<(usize, MongoCondWrite)>, Vec<String>) {
    let mut writes = Vec::new();
    let mut lines = Vec::new();
    for v in verdicts.iter().filter(|v| v.state == State::Ok) {
        let orig = &entry.changes[v.i];
        let c = if redo { flip(orig) } else { orig.clone() };
        let Some(op) = undo_op(&c) else { continue };
        let id = c.key.first().cloned().unwrap_or(Value::Null);
        lines.push(mongo_op_text(&op, &id));
        let op = match op {
            DocOp::Put {
                item,
                expect: Expect::Absent,
                ..
            } => MongoCondOp::Insert(item),
            DocOp::Put {
                item,
                expect: Expect::Holds(h),
                ..
            } => MongoCondOp::Replace(item, h),
            DocOp::Delete {
                expect: Expect::Holds(h),
                ..
            } => MongoCondOp::Delete(h),
            // `undo_op` never asks a delete to find an absent document.
            DocOp::Delete {
                expect: Expect::Absent,
                ..
            } => continue,
        };
        writes.push((
            v.i,
            MongoCondWrite {
                db: c.schema.clone(),
                coll: c.table.clone(),
                id,
                op,
            },
        ));
    }
    (writes, lines)
}

/// What undo (or redo) would do, with the writes as mongosh calls, and whether
/// it applies all or nothing on this server.
pub async fn check_entry(conn: &Arc<dyn MongoConnection>, entry: &Entry) -> CheckView {
    let atomic = conn.supports_transactions().await;
    if entry.cant.is_some() {
        return CheckView {
            redo: false,
            verdicts: Vec::new(),
            statements: Vec::new(),
            sql: String::new(),
            atomic,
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
        atomic,
    }
}

/// Undo (or redo): check again; if every verdict still matches what was
/// reviewed, write the OK rows — in one transaction where the server has them.
pub async fn apply_entry(
    conn: &Arc<dyn MongoConnection>,
    store: &HistoryStore,
    mut entry: Entry,
    reviewed: &[State],
) -> Result<ApplyOutcome, AppError> {
    if entry.cant.is_some() {
        return Err(AppError::Invalid("This change cannot be undone.".into()));
    }
    let redo = is_redo(&entry);
    let current = current_of(conn, &entry).await;
    let mut verdicts = check(&entry, &current, redo);
    let now: Vec<State> = verdicts.iter().map(|v| v.state).collect();
    let changed = ApplyOutcome {
        applied: 0,
        skipped: 0,
        changed: true,
    };
    if now != reviewed {
        return Ok(changed);
    }
    let atomic = conn.supports_transactions().await;
    let (writes, _) = writes_for(&entry, &verdicts, redo);
    let (indexes, writes): (Vec<usize>, Vec<MongoCondWrite>) = writes.into_iter().unzip();
    let went = conn.conditional_writes(writes, atomic).await?;
    if atomic && went.iter().any(|ok| !ok) {
        // The transaction was aborted: nothing was written.
        return Ok(changed);
    }
    // Standalone: a write whose condition failed was skipped — the document
    // changed in the moment between. It stays as it is, counted as a conflict.
    for (i, ok) in indexes.iter().zip(&went) {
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
