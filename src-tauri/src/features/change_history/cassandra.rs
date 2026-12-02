//! The change history for Cassandra: record the row writes ByteTable's editors
//! make, check what undo would do, and undo / redo.
//!
//! RECORDING reads the row by its full primary key just before and just after
//! the write (Cassandra writes are upserts and hand nothing back), so the
//! "after" is the row as stored. A change landing between the read and the
//! write is recorded with the read's values — the one gap. Writes past the row
//! limit, and any write to a counter table (which cannot be put back with an
//! INSERT / UPDATE … SET), are listed but cannot be undone.
//!
//! UNDO writes each OK row as a lightweight transaction (`IF NOT EXISTS`,
//! `IF col = …`, `IF EXISTS`): Cassandra itself refuses a row that changed. A
//! conditional batch only spans one partition, so rows go one by one.

use std::collections::HashMap;
use std::sync::Arc;

use serde_json::{Map, Value};

use crate::features::connections::application::{ConnectionHandleId, ConnectionManager};
use crate::shared::error::AppError;
use crate::shared::widecolumn::{
    CassCondOp, CassDeleteRow, CassInsertRow, CassUpdateRow, TableDescriptor, WideColumnConnection,
};

use super::application::{is_redo, CheckView, Limits};
use super::domain::document::{doc_change, doc_rows, key_object, undo_op, DocOp, Expect};
use super::domain::{
    check, flip, key_string, Cant, Change, Current, Entry, Source, State, Verdict,
};
use super::nosql::{changed, entry, finish, keep, listed, nothing_to_check};
use super::store::HistoryStore;

/// A row's full primary key, column → value.
type RowKey = Map<String, Value>;

/// The full primary key: partition columns, then clustering columns.
fn pk_of(t: &TableDescriptor) -> Vec<String> {
    let mut k = t.partition_key.clone();
    k.extend(t.clustering.iter().map(|c| c.name.clone()));
    k
}

fn key_of(pk: &[String], row: &Map<String, Value>) -> Map<String, Value> {
    pk.iter()
        .filter_map(|k| row.get(k).map(|v| (k.clone(), v.clone())))
        .collect()
}

fn has_counter(t: &TableDescriptor) -> bool {
    t.columns
        .iter()
        .any(|c| c.data_type.to_ascii_lowercase().contains("counter"))
}

async fn read(
    conn: &Arc<dyn WideColumnConnection>,
    ks: &str,
    table: &str,
    key: Map<String, Value>,
) -> Result<Option<Value>, AppError> {
    Ok(conn
        .get_rows(ks, table, vec![key])
        .await?
        .into_iter()
        .next())
}

/// Why this write cannot be recorded for undo, if it cannot.
fn cant_record(t: &TableDescriptor, rows: usize, limits: &Limits) -> Option<(Cant, Option<usize>)> {
    if has_counter(t) {
        Some((Cant::Unsupported, None))
    } else if rows > limits.max_rows {
        Some((Cant::Large, Some(limits.max_rows)))
    } else {
        None
    }
}

/// Insert whole rows (a new row, an import) and record what each did — an
/// INSERT over an existing key is an update of that row.
#[allow(clippy::too_many_arguments)]
pub async fn record_insert(
    manager: &ConnectionManager,
    store: &HistoryStore,
    handle: &ConnectionHandleId,
    connection_id: &str,
    ks: &str,
    table: &str,
    rows: Vec<Map<String, Value>>,
    source: Source,
    limits: Limits,
) -> Result<Option<String>, AppError> {
    let conn = manager.get_wide_column(handle).await?;
    let meta = conn.table_meta(ks, table).await?;
    let pk = pk_of(&meta);
    if let Some((why, limit)) = cant_record(&meta, rows.len(), &limits) {
        let n = rows.len();
        for row in rows {
            conn.insert_row(CassInsertRow {
                keyspace: ks.into(),
                table: table.into(),
                row,
            })
            .await?;
        }
        return keep(
            store,
            Some(listed(connection_id, source, ks, table, n, why, limit)),
            &limits,
        );
    }
    let mut changes = Vec::new();
    for row in rows {
        let key = key_of(&pk, &row);
        let before = read(&conn, ks, table, key.clone()).await?;
        conn.insert_row(CassInsertRow {
            keyspace: ks.into(),
            table: table.into(),
            row,
        })
        .await?;
        let after = read(&conn, ks, table, key).await?;
        changes.extend(doc_change(ks, table, &pk, before.as_ref(), after.as_ref()));
    }
    let e = (!changes.is_empty()).then(|| entry(connection_id, source, ks, table, changes));
    keep(store, e, &limits)
}

/// One row's update: its full primary key and the columns to set.
#[derive(Debug, Clone, PartialEq, serde::Deserialize)]
pub struct RowUpdate {
    pub key: Map<String, Value>,
    pub set: Map<String, Value>,
}

/// Update rows' columns (a grid's staged inline edits — one entry for the
/// whole Save — or the row editor's Save) and record what each changed.
#[allow(clippy::too_many_arguments)]
pub async fn record_update(
    manager: &ConnectionManager,
    store: &HistoryStore,
    handle: &ConnectionHandleId,
    connection_id: &str,
    ks: &str,
    table: &str,
    updates: Vec<RowUpdate>,
    source: Source,
    limits: Limits,
) -> Result<Option<String>, AppError> {
    let conn = manager.get_wide_column(handle).await?;
    let meta = conn.table_meta(ks, table).await?;
    let pk = pk_of(&meta);
    let req = |u: RowUpdate| CassUpdateRow {
        keyspace: ks.into(),
        table: table.into(),
        key: u.key,
        set: u.set,
    };
    if let Some((why, limit)) = cant_record(&meta, updates.len(), &limits) {
        let n = updates.len();
        for u in updates {
            conn.update_row(req(u)).await?;
        }
        return keep(
            store,
            Some(listed(connection_id, source, ks, table, n, why, limit)),
            &limits,
        );
    }
    let mut changes = Vec::new();
    for u in updates {
        let key = u.key.clone();
        let before = read(&conn, ks, table, key.clone()).await?;
        conn.update_row(req(u)).await?;
        let after = read(&conn, ks, table, key).await?;
        changes.extend(doc_change(ks, table, &pk, before.as_ref(), after.as_ref()));
    }
    let e = (!changes.is_empty()).then(|| entry(connection_id, source, ks, table, changes));
    keep(store, e, &limits)
}

/// Delete rows by full primary key and record each one removed.
#[allow(clippy::too_many_arguments)]
pub async fn record_delete(
    manager: &ConnectionManager,
    store: &HistoryStore,
    handle: &ConnectionHandleId,
    connection_id: &str,
    ks: &str,
    table: &str,
    keys: Vec<Map<String, Value>>,
    source: Source,
    limits: Limits,
) -> Result<Option<String>, AppError> {
    let conn = manager.get_wide_column(handle).await?;
    let meta = conn.table_meta(ks, table).await?;
    let pk = pk_of(&meta);
    let del = |key| CassDeleteRow {
        keyspace: ks.into(),
        table: table.into(),
        key,
    };
    if let Some((why, limit)) = cant_record(&meta, keys.len(), &limits) {
        let n = keys.len();
        for key in keys {
            conn.delete_row(del(key)).await?;
        }
        return keep(
            store,
            Some(listed(connection_id, source, ks, table, n, why, limit)),
            &limits,
        );
    }
    let mut changes = Vec::new();
    for key in keys {
        let before = read(&conn, ks, table, key.clone()).await?;
        conn.delete_row(del(key)).await?;
        changes.extend(doc_change(ks, table, &pk, before.as_ref(), None));
    }
    let e = (!changes.is_empty()).then(|| entry(connection_id, source, ks, table, changes));
    keep(store, e, &limits)
}

/// The rows an entry touched, as they are now, per (keyspace, table).
async fn current_of(conn: &Arc<dyn WideColumnConnection>, entry: &Entry) -> Current {
    let mut by_table: HashMap<(String, String), (Vec<String>, Vec<RowKey>)> = HashMap::new();
    let mut seen = std::collections::HashSet::new();
    for c in &entry.changes {
        let slot = by_table
            .entry((c.schema.clone(), c.table.clone()))
            .or_insert_with(|| (c.pk.clone(), Vec::new()));
        if seen.insert((c.schema.clone(), c.table.clone(), key_string(&c.key))) {
            if let Value::Object(m) = key_object(c) {
                slot.1.push(m);
            }
        }
    }
    let mut current = Current::new();
    for ((ks, table), (pk, keys)) in by_table {
        let rows = conn
            .get_rows(&ks, &table, keys)
            .await
            .ok()
            .map(|rows| doc_rows(&pk, &rows));
        current.insert((ks, table), rows);
    }
    current
}

fn obj(v: Value) -> Map<String, Value> {
    match v {
        Value::Object(m) => m,
        _ => Map::new(),
    }
}

fn eqs(pairs: impl Iterator<Item = (String, Value)>, sep: &str) -> String {
    pairs
        .map(|(k, v)| format!("{k} = {v}"))
        .collect::<Vec<_>>()
        .join(sep)
}

/// The conditional write for one OK row, and its review line.
fn write_for(c: &Change) -> Option<(CassCondOp, String)> {
    let target = format!("{}.{}", c.schema, c.table);
    let key = obj(key_object(c));
    let where_ = eqs(key.clone().into_iter(), " AND ");
    let if_ = |h: &Vec<(String, Option<Value>)>| {
        let named: Vec<_> = h.iter().filter(|(n, _)| !c.pk.contains(n)).collect();
        if named.is_empty() {
            "IF EXISTS".to_string()
        } else {
            "IF ".to_string()
                + &eqs(
                    named
                        .into_iter()
                        .map(|(n, v)| (n.clone(), v.clone().unwrap_or(Value::Null))),
                    " AND ",
                )
        }
    };
    Some(match undo_op(c)? {
        DocOp::Put {
            item,
            expect: Expect::Absent,
            ..
        } => (
            CassCondOp::Insert(obj(item.clone())),
            format!("INSERT INTO {target} JSON '{item}' IF NOT EXISTS"),
        ),
        DocOp::Put {
            item,
            expect: Expect::Holds(h),
            ..
        } => {
            let row = obj(item);
            let set = eqs(
                row.iter()
                    .filter(|(k, _)| !c.pk.contains(k))
                    .map(|(k, v)| (k.clone(), v.clone())),
                ", ",
            );
            let line = format!("UPDATE {target} SET {set} WHERE {where_} {}", if_(&h));
            (CassCondOp::Replace { row, holds: h }, line)
        }
        DocOp::Delete {
            expect: Expect::Holds(h),
            ..
        } => {
            let line = format!("DELETE FROM {target} WHERE {where_} {}", if_(&h));
            (CassCondOp::Delete { key, holds: h }, line)
        }
        DocOp::Delete { .. } => return None,
    })
}

fn writes_for(
    entry: &Entry,
    verdicts: &[Verdict],
    redo: bool,
) -> Vec<(usize, Change, CassCondOp, String)> {
    verdicts
        .iter()
        .filter(|v| v.state == State::Ok)
        .filter_map(|v| {
            let orig = &entry.changes[v.i];
            let c = if redo { flip(orig) } else { orig.clone() };
            let (op, line) = write_for(&c)?;
            Some((v.i, c, op, line))
        })
        .collect()
}

/// What undo (or redo) would do, with the lightweight transactions as CQL.
pub async fn check_entry(conn: &Arc<dyn WideColumnConnection>, entry: &Entry) -> CheckView {
    if entry.cant.is_some() {
        return nothing_to_check();
    }
    let redo = is_redo(entry);
    let current = current_of(conn, entry).await;
    let verdicts = check(entry, &current, redo);
    let statements: Vec<String> = writes_for(entry, &verdicts, redo)
        .into_iter()
        .map(|(_, _, _, line)| line)
        .collect();
    CheckView {
        redo,
        sql: statements.join("\n"),
        statements,
        // One row is one lightweight transaction; several are not one.
        atomic: entry.changes.len() <= 1,
        verdicts,
    }
}

/// Undo (or redo): check again; if every verdict still matches what was
/// reviewed, write each OK row as a lightweight transaction.
pub async fn apply_entry(
    conn: &Arc<dyn WideColumnConnection>,
    store: &HistoryStore,
    entry: Entry,
    reviewed: &[State],
) -> Result<super::application::ApplyOutcome, AppError> {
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
    for (i, c, op, _) in writes_for(&entry, &verdicts, redo) {
        went.push((i, conn.conditional_write(&c.schema, &c.table, op).await?));
    }
    finish(store, entry, verdicts, &went, redo)
}
