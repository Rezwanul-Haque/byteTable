//! The change history for Typesense: record the document writes ByteTable's
//! editors make, check what undo would do, and undo / redo.
//!
//! RECORDING reads the document by `id` just before the write; the "after" is
//! the document as the server's reply hands it back (as stored). In a cluster
//! a read lands on whichever node answers, which can trail a write by a beat,
//! so the check at undo time can briefly see the older document.
//!
//! UNDO: Typesense has one conditional write — create only while the id is
//! free (`action=create`) — which puts a deleted document back. Every other
//! write checks the document first and then writes it: a change landing in
//! the moment between the check and the write is not caught. The review says
//! undo here is row by row (`atomic: false`).

use std::sync::Arc;

use serde_json::Value;

use crate::features::connections::application::{ConnectionHandleId, ConnectionManager};
use crate::shared::error::AppError;
use crate::shared::search::SearchConnection;

use super::application::{is_redo, ApplyOutcome, CheckView, Limits};
use super::domain::document::{doc_change, doc_rows, undo_op, DocOp, Expect};
use super::domain::{check, flip, same, Cant, Change, Current, Entry, Source, State, Verdict};
use super::nosql::{changed, entry, finish, keep, listed, nothing_to_check};
use super::store::HistoryStore;

fn pk() -> Vec<String> {
    vec!["id".into()]
}

fn id_of(v: &Value) -> Option<String> {
    v.get("id").and_then(Value::as_str).map(str::to_string)
}

/// Upsert documents (the drawer's Save, an import) and record what each
/// replaced.
#[allow(clippy::too_many_arguments)]
pub async fn record_upsert(
    manager: &ConnectionManager,
    store: &HistoryStore,
    handle: &ConnectionHandleId,
    connection_id: &str,
    collection: &str,
    docs: Vec<Value>,
    source: Source,
    limits: Limits,
) -> Result<Option<String>, AppError> {
    let conn = manager.get_search(handle).await?;
    if docs.len() > limits.max_rows {
        let n = docs.len();
        for d in docs {
            conn.upsert_document(collection, d).await?;
        }
        let e = listed(
            connection_id,
            source,
            "",
            collection,
            n,
            Cant::Large,
            Some(limits.max_rows),
        );
        return keep(store, Some(e), &limits);
    }
    let mut changes = Vec::new();
    for d in docs {
        let id = id_of(&d);
        let before = match &id {
            Some(id) => conn.get_document(collection, id).await?,
            None => None,
        };
        // The server answers with the document as stored. Taken from the reply,
        // not read back: in a cluster the node read from can trail the write.
        let after = conn.upsert_document(collection, d).await?;
        changes.extend(doc_change(
            "",
            collection,
            &pk(),
            before.as_ref(),
            Some(&after),
        ));
    }
    let e = (!changes.is_empty()).then(|| entry(connection_id, source, "", collection, changes));
    keep(store, e, &limits)
}

/// Delete documents by id and record each one removed.
#[allow(clippy::too_many_arguments)]
pub async fn record_delete(
    manager: &ConnectionManager,
    store: &HistoryStore,
    handle: &ConnectionHandleId,
    connection_id: &str,
    collection: &str,
    ids: Vec<String>,
    source: Source,
    limits: Limits,
) -> Result<Option<String>, AppError> {
    let conn = manager.get_search(handle).await?;
    if ids.len() > limits.max_rows {
        let n = ids.len();
        for id in ids {
            conn.delete_document(collection, &id).await?;
        }
        let e = listed(
            connection_id,
            source,
            "",
            collection,
            n,
            Cant::Large,
            Some(limits.max_rows),
        );
        return keep(store, Some(e), &limits);
    }
    let mut changes = Vec::new();
    for id in ids {
        let before = conn.get_document(collection, &id).await?;
        conn.delete_document(collection, &id).await?;
        changes.extend(doc_change("", collection, &pk(), before.as_ref(), None));
    }
    let e = (!changes.is_empty()).then(|| entry(connection_id, source, "", collection, changes));
    keep(store, e, &limits)
}

fn id_key(c: &Change) -> String {
    c.key
        .first()
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string()
}

async fn current_of(conn: &Arc<dyn SearchConnection>, entry: &Entry) -> Current {
    let mut by_coll: std::collections::HashMap<String, Option<Vec<Value>>> = Default::default();
    for c in &entry.changes {
        let slot = by_coll
            .entry(c.table.clone())
            .or_insert_with(|| Some(Vec::new()));
        let Some(docs) = slot else { continue };
        match conn.get_document(&c.table, &id_key(c)).await {
            Ok(Some(d)) => {
                if !docs.iter().any(|x| id_of(x) == id_of(&d)) {
                    docs.push(d);
                }
            }
            Ok(None) => {}
            // A collection that cannot be read (dropped since) reads as gone.
            Err(_) => *slot = None,
        }
    }
    by_coll
        .into_iter()
        .map(|(coll, docs)| (("".into(), coll), docs.map(|d| doc_rows(&pk(), &d))))
        .collect()
}

/// Whether `doc` holds what `expect` names (absent = must be missing).
fn holds(doc: Option<&Value>, expect: &Expect) -> bool {
    match (expect, doc) {
        (Expect::Absent, d) => d.is_none(),
        (Expect::Holds(_), None) => false,
        (Expect::Holds(h), Some(d)) => h.iter().all(|(n, want)| match (want, d.get(n)) {
            (None, None) => true,
            (Some(a), Some(b)) => same(a, b),
            _ => false,
        }),
    }
}

fn line_for(c: &Change, op: &DocOp) -> String {
    let base = format!("/collections/{}/documents", c.table);
    match op {
        DocOp::Put {
            item,
            expect: Expect::Absent,
            ..
        } => format!("POST {base}?action=create {item}"),
        DocOp::Put { item, .. } => format!("POST {base}?action=upsert {item}"),
        DocOp::Delete { .. } => format!("DELETE {base}/{}", id_key(c)),
    }
}

fn writes_for(entry: &Entry, verdicts: &[Verdict], redo: bool) -> Vec<(usize, Change, DocOp)> {
    verdicts
        .iter()
        .filter(|v| v.state == State::Ok)
        .filter_map(|v| {
            let orig = &entry.changes[v.i];
            let c = if redo { flip(orig) } else { orig.clone() };
            let op = undo_op(&c)?;
            Some((v.i, c, op))
        })
        .collect()
}

pub async fn check_entry(conn: &Arc<dyn SearchConnection>, entry: &Entry) -> CheckView {
    if entry.cant.is_some() {
        return nothing_to_check();
    }
    let redo = is_redo(entry);
    let current = current_of(conn, entry).await;
    let verdicts = check(entry, &current, redo);
    let statements: Vec<String> = writes_for(entry, &verdicts, redo)
        .iter()
        .map(|(_, c, op)| line_for(c, op))
        .collect();
    CheckView {
        redo,
        sql: statements.join("\n"),
        statements,
        atomic: false,
        verdicts,
    }
}

pub async fn apply_entry(
    conn: &Arc<dyn SearchConnection>,
    store: &HistoryStore,
    entry: Entry,
    reviewed: &[State],
) -> Result<ApplyOutcome, AppError> {
    if entry.cant.is_some() {
        return Err(AppError::Invalid("This change cannot be undone.".into()));
    }
    let redo = is_redo(&entry);
    let current = current_of(conn, &entry).await;
    let verdicts = check(&entry, &current, redo);
    let now: Vec<State> = verdicts.iter().map(|v| v.state).collect();
    if now != reviewed {
        return Ok(changed());
    }
    let mut went = Vec::new();
    for (i, c, op) in writes_for(&entry, &verdicts, redo) {
        let ok = match op {
            // The one guarded write: Typesense refuses a taken id.
            DocOp::Put {
                item,
                expect: Expect::Absent,
                ..
            } => conn.create_document(&c.table, item).await?,
            DocOp::Put { item, expect, .. } => {
                let now = conn.get_document(&c.table, &id_key(&c)).await?;
                if holds(now.as_ref(), &expect) {
                    conn.upsert_document(&c.table, item).await?;
                    true
                } else {
                    false
                }
            }
            DocOp::Delete { expect, .. } => {
                let now = conn.get_document(&c.table, &id_key(&c)).await?;
                if holds(now.as_ref(), &expect) {
                    conn.delete_document(&c.table, &id_key(&c)).await?;
                    true
                } else {
                    false
                }
            }
        };
        went.push((i, ok));
    }
    finish(store, entry, verdicts, &went, redo)
}
