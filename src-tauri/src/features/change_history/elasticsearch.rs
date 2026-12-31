//! The change history for Elasticsearch: record the document writes
//! ByteTable's editors make, check what undo would do, and undo / redo.
//!
//! RECORDING reads each document by id just before its write. An edit carries
//! the sequence number it was read at, so Elasticsearch refuses it when the
//! document changed in between: what is recorded as "before" is what was
//! replaced. The document is kept as its source plus `_id` (and `_routing`,
//! where it has one), which Elasticsearch does not allow inside a source.
//!
//! UNDO reads each document again and writes it with the sequence number just
//! read, so a change landing between the check and the write is refused by the
//! server, not overwritten. There are no transactions: each document is put
//! back on its own (`atomic: false`).
//!
//! A document deleted from a data stream cannot be put back where it was: a
//! backing index takes no new documents by name. That delete is listed, and not
//! offered for undo.

use std::collections::HashMap;
use std::sync::Arc;

use serde::Serialize;
use serde_json::{Map, Value};

use crate::features::connections::application::{ConnectionHandleId, ConnectionManager};
use crate::features::index_store::application::{
    delete_documents, prepare, save_documents, DeleteOutcome, DocSave, SaveOutcome,
};
use crate::shared::error::AppError;
use crate::shared::index_store::{DocRef, DocWrite, Guard, Hit, IndexStoreConnection};

use super::application::{is_redo, ApplyOutcome, CheckView, Limits};
use super::domain::document::{doc_change, doc_rows, undo_op, DocOp, Expect};
use super::domain::{check, flip, same, Cant, Change, Current, Entry, Source, State, Verdict};
use super::nosql::{changed, entry, finish, keep, listed, nothing_to_check};
use super::store::HistoryStore;

const ID: &str = "_id";
const ROUTING: &str = "_routing";

fn pk() -> Vec<String> {
    vec![ID.into()]
}

/// A document as the history keeps it: its source with the id and routing in.
fn keyed(id: &str, routing: Option<&str>, source: &Value) -> Value {
    let mut out: Map<String, Value> = source.as_object().cloned().unwrap_or_default();
    out.insert(ID.into(), Value::String(id.into()));
    if let Some(r) = routing {
        out.insert(ROUTING.into(), Value::String(r.into()));
    }
    Value::Object(out)
}

fn keyed_hit(h: &Hit) -> Value {
    keyed(&h.id, h.routing.as_deref(), &h.source)
}

/// The reverse of [`keyed`]: the routing, and the source to write.
fn unkeyed(doc: &Value) -> (Option<String>, Value) {
    let mut source = doc.as_object().cloned().unwrap_or_default();
    source.remove(ID);
    let routing = source
        .remove(ROUTING)
        .and_then(|r| r.as_str().map(str::to_string));
    (routing, Value::Object(source))
}

fn guard_of(h: &Hit) -> Option<Guard> {
    Some(Guard {
        seq_no: h.seq_no?,
        primary_term: h.primary_term?,
    })
}

/// One entry for these changes, or none when nothing changed. Documents reached
/// through an alias can be in several indices.
fn entry_of(connection_id: &str, source: Source, changes: Vec<Change>) -> Option<Entry> {
    let table = changes.first()?.table.clone();
    let mut e = entry(connection_id, source, "", &table, changes);
    for c in &e.changes {
        if !e.tables.contains(&c.table) {
            e.tables.push(c.table.clone());
        }
    }
    Some(e)
}

/// What a recorded save hands back: each document's outcome, and the entry.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Saved {
    pub outcomes: Vec<SaveOutcome>,
    pub entry: Option<String>,
}

/// Save documents (the save bar, the JSON editor) and record what each
/// replaced. Documents Elasticsearch refuses are left out of the entry.
#[allow(clippy::too_many_arguments)]
pub async fn record_save(
    manager: &ConnectionManager,
    store: &HistoryStore,
    handle: &ConnectionHandleId,
    connection_id: &str,
    docs: Vec<DocSave>,
    source: Source,
    limits: Limits,
) -> Result<Saved, AppError> {
    let conn = manager.get_index_store(handle).await?;
    if docs.len() > limits.max_rows {
        let outcomes = save_documents(conn.as_ref(), &docs).await;
        let n = outcomes.iter().filter(|o| o.written.is_some()).count();
        let table = docs.first().map(|d| d.index.clone()).unwrap_or_default();
        let limit = Some(limits.max_rows);
        let e = (n > 0).then(|| listed(connection_id, source, "", &table, n, Cant::Large, limit));
        return Ok(Saved {
            outcomes,
            entry: keep(store, e, &limits)?,
        });
    }
    let mut outcomes = Vec::with_capacity(docs.len());
    let mut changes = Vec::new();
    for doc in &docs {
        let result = match prepare(conn.as_ref(), doc).await {
            Err(e) => Err(e),
            Ok(p) => {
                let result = conn.write_document(&p.write).await;
                if let Ok(w) = &result {
                    let after = keyed(&w.id, doc.routing.as_deref(), &p.write.source);
                    changes.extend(doc_change(
                        "",
                        &w.index,
                        &pk(),
                        p.before.as_ref().map(keyed_hit).as_ref(),
                        Some(&after),
                    ));
                }
                result
            }
        };
        outcomes.push(result.into());
    }
    let e = entry_of(connection_id, source, changes);
    Ok(Saved {
        outcomes,
        entry: keep(store, e, &limits)?,
    })
}

/// What a recorded delete hands back: each document's outcome, and the entry.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Deleted {
    pub outcomes: Vec<DeleteOutcome>,
    pub entry: Option<String>,
}

/// Delete documents and record them as one entry, so one undo brings all of
/// them back. Documents Elasticsearch refuses to delete are left out of it.
pub async fn record_delete(
    manager: &ConnectionManager,
    store: &HistoryStore,
    handle: &ConnectionHandleId,
    connection_id: &str,
    docs: Vec<DocRef>,
    limits: Limits,
) -> Result<Deleted, AppError> {
    let conn = manager.get_index_store(handle).await?;
    let source = Source::Action;
    let table = docs.first().map(|d| d.index.clone()).unwrap_or_default();
    let not_undoable = |n: usize, why: Cant, table: &str| {
        let limit = matches!(why, Cant::Large).then_some(limits.max_rows);
        (n > 0).then(|| listed(connection_id, source, "", table, n, why, limit))
    };
    if docs.len() > limits.max_rows {
        let outcomes = delete_documents(conn.as_ref(), &docs).await;
        let n = outcomes.iter().filter(|o| o.error.is_none()).count();
        return Ok(Deleted {
            outcomes,
            entry: keep(store, not_undoable(n, Cant::Large, &table), &limits)?,
        });
    }
    let mut outcomes = Vec::with_capacity(docs.len());
    let mut changes = Vec::new();
    // Deleted from a data stream, which takes nothing back by name.
    let mut from_streams: Vec<&str> = Vec::new();
    for doc in &docs {
        let before = conn
            .document(&doc.index, &doc.id, doc.routing.as_deref())
            .await
            .ok()
            .flatten();
        let result = conn.delete_document(doc).await;
        if result.is_ok() {
            if doc.index.starts_with(".ds-") {
                from_streams.push(&doc.index);
            } else {
                let before = before.as_ref().map(keyed_hit);
                changes.extend(doc_change("", &doc.index, &pk(), before.as_ref(), None));
            }
        }
        outcomes.push(result.into());
    }
    let lost = from_streams
        .first()
        .and_then(|index| not_undoable(from_streams.len(), Cant::Unsupported, index));
    let lost = keep(store, lost, &limits)?;
    let kept = keep(store, entry_of(connection_id, source, changes), &limits)?;
    Ok(Deleted {
        outcomes,
        entry: kept.or(lost),
    })
}

fn id_key(c: &Change) -> String {
    c.key
        .first()
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string()
}

/// The routing a change's document was written with, from either side of it.
fn routing_of(c: &Change) -> Option<String> {
    c.after_doc
        .as_ref()
        .or(c.before_doc.as_ref())
        .and_then(|d| unkeyed(d).0)
}

async fn read(conn: &Arc<dyn IndexStoreConnection>, c: &Change) -> Result<Option<Hit>, AppError> {
    conn.document(&c.table, &id_key(c), routing_of(c).as_deref())
        .await
}

/// The documents an entry is about, as they are now.
async fn current_of(conn: &Arc<dyn IndexStoreConnection>, entry: &Entry) -> Current {
    let mut by_index: HashMap<String, Option<Vec<Value>>> = HashMap::new();
    for c in &entry.changes {
        let slot = by_index
            .entry(c.table.clone())
            .or_insert_with(|| Some(Vec::new()));
        let Some(docs) = slot else { continue };
        match read(conn, c).await {
            Ok(Some(h)) => docs.push(keyed_hit(&h)),
            Ok(None) => {}
            // An index that cannot be read (closed, not allowed) reads as gone.
            Err(_) => *slot = None,
        }
    }
    by_index
        .into_iter()
        .map(|(index, docs)| (("".into(), index), docs.map(|d| doc_rows(&pk(), &d))))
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
    let id = id_key(c);
    match op {
        DocOp::Put {
            item,
            expect: Expect::Absent,
            ..
        } => format!("PUT /{}/_create/{id} {}", c.table, unkeyed(item).1),
        DocOp::Put { item, .. } => format!("PUT /{}/_doc/{id} {}", c.table, unkeyed(item).1),
        DocOp::Delete { .. } => format!("DELETE /{}/_doc/{id}", c.table),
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

pub async fn check_entry(conn: &Arc<dyn IndexStoreConnection>, entry: &Entry) -> CheckView {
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

/// Make one undo write. `false`: the document changed since it was reviewed.
async fn put_back(
    conn: &Arc<dyn IndexStoreConnection>,
    c: &Change,
    op: DocOp,
) -> Result<bool, AppError> {
    let now = read(conn, c).await?;
    let (DocOp::Put { ref expect, .. } | DocOp::Delete { ref expect, .. }) = op;
    if !holds(now.as_ref().map(keyed_hit).as_ref(), expect) {
        return Ok(false);
    }
    let guard = now.as_ref().and_then(guard_of);
    let result = match op {
        DocOp::Put { item, .. } => {
            let (routing, source) = unkeyed(&item);
            let doc = DocWrite {
                index: c.table.clone(),
                id: Some(id_key(c)),
                routing,
                source,
                guard,
            };
            conn.write_document(&doc).await.map(|_| ())
        }
        DocOp::Delete { .. } => {
            let doc = DocRef {
                index: c.table.clone(),
                id: id_key(c),
                routing: routing_of(c),
                guard,
            };
            conn.delete_document(&doc).await
        }
    };
    match result {
        Ok(()) => Ok(true),
        Err(e) if e.to_string().contains("version_conflict") => Ok(false),
        Err(e) => Err(e),
    }
}

pub async fn apply_entry(
    conn: &Arc<dyn IndexStoreConnection>,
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
        went.push((i, put_back(conn, &c, op).await?));
    }
    finish(store, entry, verdicts, &went, redo)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_document_survives_the_round_trip_with_its_id_and_routing() {
        let source = json!({ "total": 5, "tags": ["a"] });
        let kept = keyed("o-1", Some("eu"), &source);
        assert_eq!(kept["_id"], "o-1");
        assert_eq!(unkeyed(&kept), (Some("eu".to_string()), source));
    }

    #[test]
    fn an_undo_reads_as_the_request_it_sends() {
        let before = keyed("1", None, &json!({ "a": 1 }));
        let after = keyed("1", None, &json!({ "a": 2 }));
        let line = |b: Option<&Value>, a: Option<&Value>| {
            let c = doc_change("", "orders", &pk(), b, a).unwrap();
            let op = undo_op(&c).unwrap();
            line_for(&c, &op)
        };
        assert_eq!(
            line(Some(&before), Some(&after)),
            r#"PUT /orders/_doc/1 {"a":1}"#
        );
        assert_eq!(
            line(Some(&before), None),
            r#"PUT /orders/_create/1 {"a":1}"#
        );
        assert_eq!(line(None, Some(&after)), "DELETE /orders/_doc/1");
    }
}
