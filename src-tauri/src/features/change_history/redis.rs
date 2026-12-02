//! The change history for Redis: record the key edits ByteTable's key viewer
//! makes, check what undo would do, and undo / redo.
//!
//! RECORDING snapshots each key the edit touches, just before and just after
//! it: a readable form (`key_doc` — type, value, expiry) for the review and the
//! check, and the exact serialized form (`DUMP`, kept as base64 in the
//! recorded document under `$dump`) for the restore. One edit — a hash field,
//! a list item, a set member, a TTL, a rename (two keys), a delete — is one
//! entry. A key past the size limit, or on a server that refuses `DUMP`, is
//! listed but cannot be undone.
//!
//! UNDO puts each key back on its own: under `WATCH`, check it still reads as
//! the edit left it, then `RESTORE … REPLACE ABSTTL` (or `DEL`) in one
//! `MULTI` — Redis aborts it if the key changes before `EXEC`. Each key is
//! all-or-nothing; a rename's two keys are two writes.

use std::sync::Arc;

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::features::connections::application::{ConnectionHandleId, ConnectionManager};
use crate::shared::error::AppError;
use crate::shared::keyvalue::{key_doc, KeyDump, KeyType, KeyValueConnection, KvValue};

use super::application::{is_redo, ApplyOutcome, CheckView, Limits};
use super::domain::document::{doc_change, doc_rows};
use super::domain::{check, flip, Cant, Change, Current, Entry, Kind, Source, State};
use super::nosql::{changed, entry, finish, keep, listed, nothing_to_check};
use super::store::HistoryStore;

/// A key bigger than this (serialized) is listed but not snapshotted.
const MAX_DUMP_BYTES: usize = 1024 * 1024;

const DUMP: &str = "$dump";
const EXPIRES_MS: &str = "$expiresAtMs";

/// One key-viewer edit, as the renderer sends it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum KvEdit {
    SetString {
        key: String,
        value: String,
    },
    HashSet {
        key: String,
        field: String,
        value: String,
    },
    HashDel {
        key: String,
        field: String,
    },
    ListSet {
        key: String,
        index: i64,
        value: String,
    },
    SetAdd {
        key: String,
        member: String,
    },
    SetRemove {
        key: String,
        member: String,
    },
    ZsetAdd {
        key: String,
        member: String,
        score: f64,
    },
    ZsetRemove {
        key: String,
        member: String,
    },
    DeleteKey {
        key: String,
    },
    /// The sidebar's "delete selected": several keys, one entry.
    DeleteKeys {
        keys: Vec<String>,
    },
    Rename {
        key: String,
        new_key: String,
    },
    Expire {
        key: String,
        seconds: i64,
    },
    Persist {
        key: String,
    },
    CreateKey {
        key: String,
        key_type: KeyType,
        initial: Option<String>,
    },
}

impl KvEdit {
    /// The keys the edit changes.
    fn keys(&self) -> Vec<String> {
        match self {
            Self::Rename { key, new_key } => vec![key.clone(), new_key.clone()],
            Self::DeleteKeys { keys } => keys.clone(),
            Self::SetString { key, .. }
            | Self::HashSet { key, .. }
            | Self::HashDel { key, .. }
            | Self::ListSet { key, .. }
            | Self::SetAdd { key, .. }
            | Self::SetRemove { key, .. }
            | Self::ZsetAdd { key, .. }
            | Self::ZsetRemove { key, .. }
            | Self::DeleteKey { key }
            | Self::Expire { key, .. }
            | Self::Persist { key }
            | Self::CreateKey { key, .. } => vec![key.clone()],
        }
    }

    /// Run it; the reply the plain command would have given (a bool for the
    /// commands that answer one, else null).
    async fn run(&self, conn: &Arc<dyn KeyValueConnection>, db: u8) -> Result<Value, AppError> {
        Ok(match self {
            Self::SetString { key, value } => {
                conn.set_string(db, key, value).await?;
                Value::Null
            }
            Self::HashSet { key, field, value } => {
                conn.hash_set(db, key, field, value).await?;
                Value::Null
            }
            Self::HashDel { key, field } => Value::Bool(conn.hash_del(db, key, field).await?),
            Self::ListSet { key, index, value } => {
                conn.list_set(db, key, *index, value).await?;
                Value::Null
            }
            Self::SetAdd { key, member } => Value::Bool(conn.set_add(db, key, member).await?),
            Self::SetRemove { key, member } => Value::Bool(conn.set_remove(db, key, member).await?),
            Self::ZsetAdd { key, member, score } => {
                conn.zset_add(db, key, member, *score).await?;
                Value::Null
            }
            Self::ZsetRemove { key, member } => {
                Value::Bool(conn.zset_remove(db, key, member).await?)
            }
            Self::DeleteKey { key } => Value::Bool(conn.delete_key(db, key).await?),
            Self::DeleteKeys { keys } => {
                let mut n = 0u64;
                for k in keys {
                    if conn.delete_key(db, k).await? {
                        n += 1;
                    }
                }
                serde_json::json!(n)
            }
            Self::Rename { key, new_key } => {
                conn.rename_key(db, key, new_key).await?;
                Value::Null
            }
            Self::Expire { key, seconds } => Value::Bool(conn.expire(db, key, *seconds).await?),
            Self::Persist { key } => Value::Bool(conn.persist(db, key).await?),
            Self::CreateKey {
                key,
                key_type,
                initial,
            } => {
                conn.create_key(db, key, *key_type, initial.as_deref())
                    .await?;
                Value::Null
            }
        })
    }
}

/// What a recorded key edit hands back: the entry, and the command's reply.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KvEditOutcome {
    pub entry: Option<String>,
    pub result: Value,
}

fn pk() -> Vec<String> {
    vec!["key".into()]
}

fn schema_of(db: u8) -> String {
    format!("db{db}")
}

fn db_of(schema: &str) -> u8 {
    schema.trim_start_matches("db").parse().unwrap_or(0)
}

/// A key's readable snapshot, for the check (no dump).
async fn readable(
    conn: &Arc<dyn KeyValueConnection>,
    db: u8,
    key: &str,
) -> Result<Option<Value>, AppError> {
    let view = conn.get_key(db, key).await?;
    if matches!(view.value, KvValue::Missing {}) {
        return Ok(None);
    }
    Ok(key_doc(key, &view, conn.expires_at(db, key).await?))
}

/// Why a key cannot be snapshotted for undo.
enum Skip {
    Large,
    Refused,
}

/// A key's full snapshot: the readable form plus `$dump` / `$expiresAtMs`.
async fn snapshot(
    conn: &Arc<dyn KeyValueConnection>,
    db: u8,
    key: &str,
) -> Result<Result<Option<Value>, Skip>, AppError> {
    let dump = match conn.dump_key(db, key).await {
        Ok(d) => d,
        Err(AppError::Unsupported(_)) => return Ok(Err(Skip::Refused)),
        Err(e) => return Err(e),
    };
    let Some(dump) = dump else {
        return Ok(Ok(None));
    };
    if dump.bytes.len() > MAX_DUMP_BYTES {
        return Ok(Err(Skip::Large));
    }
    let view = conn.get_key(db, key).await?;
    let Some(mut doc) = key_doc(key, &view, dump.expires_at_ms) else {
        return Ok(Ok(None));
    };
    if let Some(m) = doc.as_object_mut() {
        m.insert(
            DUMP.into(),
            Value::String(base64::engine::general_purpose::STANDARD.encode(&dump.bytes)),
        );
        m.insert(EXPIRES_MS.into(), serde_json::json!(dump.expires_at_ms));
    }
    Ok(Ok(Some(doc)))
}

/// A recorded document without its restore payload — what the check and the
/// review compare.
fn readable_of(doc: &Value) -> Value {
    let mut d = doc.clone();
    if let Some(m) = d.as_object_mut() {
        m.remove(DUMP);
        m.remove(EXPIRES_MS);
    }
    d
}

fn dump_of(doc: &Value) -> Option<KeyDump> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(doc.get(DUMP)?.as_str()?)
        .ok()?;
    Some(KeyDump {
        bytes,
        expires_at_ms: doc.get(EXPIRES_MS).and_then(Value::as_i64),
    })
}

/// One key's change: compared readable, carrying the dumps to restore from.
fn key_change(db: u8, key: &str, before: Option<&Value>, after: Option<&Value>) -> Option<Change> {
    let b = before.map(readable_of);
    let a = after.map(readable_of);
    let mut c = doc_change(&schema_of(db), key, &pk(), b.as_ref(), a.as_ref())?;
    c.before_doc = before.cloned();
    c.after_doc = after.cloned();
    Some(c)
}

/// Run one key-viewer edit and record what it did to each key.
#[allow(clippy::too_many_arguments)]
pub async fn record_edit(
    manager: &ConnectionManager,
    store: &HistoryStore,
    handle: &ConnectionHandleId,
    connection_id: &str,
    db: u8,
    edit: KvEdit,
    limits: Limits,
) -> Result<KvEditOutcome, AppError> {
    let conn = manager.get_kv(handle).await?;
    let keys = edit.keys();
    let table = keys.first().cloned().unwrap_or_default();
    let mut before = Vec::new();
    // Past the row limit: run it and list it, snapshotting nothing.
    let mut skip = (keys.len() > limits.max_rows).then_some(Skip::Large);
    let to_snapshot = if skip.is_some() { 0 } else { keys.len() };
    for k in keys.iter().take(to_snapshot) {
        match snapshot(&conn, db, k).await? {
            Ok(s) => before.push(s),
            Err(s) => {
                skip = Some(s);
                break;
            }
        }
    }
    let result = edit.run(&conn, db).await?;
    if let Some(s) = skip {
        let (why, limit) = match s {
            Skip::Large => (Cant::Large, None),
            Skip::Refused => (Cant::Unsupported, None),
        };
        let e = listed(
            connection_id,
            Source::Grid,
            &schema_of(db),
            &table,
            keys.len(),
            why,
            limit,
        );
        let entry = keep(store, Some(e), &limits)?;
        return Ok(KvEditOutcome { entry, result });
    }
    let mut changes = Vec::new();
    for (k, b) in keys.iter().zip(before) {
        let after = match snapshot(&conn, db, k).await? {
            Ok(a) => a,
            // Grew past the limit (or became unreadable) with this edit.
            Err(_) => {
                let e = listed(
                    connection_id,
                    Source::Grid,
                    &schema_of(db),
                    &table,
                    keys.len(),
                    Cant::Large,
                    None,
                );
                let entry = keep(store, Some(e), &limits)?;
                return Ok(KvEditOutcome { entry, result });
            }
        };
        changes.extend(key_change(db, k, b.as_ref(), after.as_ref()));
    }
    let mut e = (!changes.is_empty())
        .then(|| entry(connection_id, Source::Grid, &schema_of(db), &table, changes));
    if let Some(e) = e.as_mut() {
        e.tables = keys.clone();
    }
    let entry = keep(store, e, &limits)?;
    Ok(KvEditOutcome { entry, result })
}

async fn current_of(conn: &Arc<dyn KeyValueConnection>, entry: &Entry) -> Current {
    let mut current = Current::new();
    for c in &entry.changes {
        let slot = (c.schema.clone(), c.table.clone());
        if current.contains_key(&slot) {
            continue;
        }
        let rows = readable(conn, db_of(&c.schema), &c.table)
            .await
            .ok()
            .map(|d| doc_rows(&pk(), &d.into_iter().collect::<Vec<_>>()));
        current.insert(slot, rows);
    }
    current
}

/// The write for one change (already flipped for redo): the state to expect,
/// the state to put back, and the review line.
fn write_for(c: &Change) -> (Option<Value>, Option<KeyDump>, String) {
    let expected = c.after_doc.as_ref().map(readable_of);
    let target = c.before_doc.as_ref().and_then(dump_of);
    let line = match (c.kind, &target) {
        (Kind::Insert, _) | (_, None) => format!("DEL {}", c.table),
        (_, Some(_)) => format!("RESTORE {} <dump> REPLACE", c.table),
    };
    (expected, target, line)
}

pub async fn check_entry(conn: &Arc<dyn KeyValueConnection>, entry: &Entry) -> CheckView {
    if entry.cant.is_some() {
        return nothing_to_check();
    }
    let redo = is_redo(entry);
    let current = current_of(conn, entry).await;
    let verdicts = check(entry, &current, redo);
    let statements: Vec<String> = verdicts
        .iter()
        .filter(|v| v.state == State::Ok)
        .map(|v| {
            let c = &entry.changes[v.i];
            write_for(&if redo { flip(c) } else { c.clone() }).2
        })
        .collect();
    CheckView {
        redo,
        sql: statements.join("\n"),
        statements,
        // One key is one MULTI; a rename's two keys are two.
        atomic: entry.changes.len() <= 1,
        verdicts,
    }
}

pub async fn apply_entry(
    conn: &Arc<dyn KeyValueConnection>,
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
    for v in verdicts.iter().filter(|v| v.state == State::Ok) {
        let orig = &entry.changes[v.i];
        let c = if redo { flip(orig) } else { orig.clone() };
        let (expected, target, _) = write_for(&c);
        let ok = conn
            .restore_watched(db_of(&c.schema), &c.table, expected, target)
            .await?;
        went.push((v.i, ok));
    }
    finish(store, entry, verdicts, &went, redo)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn snap(value: Value, dump: &str) -> Value {
        json!({"key": "k", "type": "string", "value": value, "expiresAt": null,
               "$dump": dump, "$expiresAtMs": null})
    }

    #[test]
    fn a_change_compares_readable_and_keeps_the_dumps() {
        let b = snap(json!("a"), "AAA=");
        let a = snap(json!("b"), "BBB=");
        let c = key_change(0, "k", Some(&b), Some(&a)).unwrap();
        assert_eq!(c.cols, vec!["value".to_string()]);
        assert!(!c.columns.iter().any(|n| n.starts_with('$')));
        let (expected, target, line) = write_for(&c);
        assert_eq!(expected, Some(readable_of(&a)));
        assert_eq!(target.unwrap().bytes, vec![0, 0]);
        assert_eq!(line, "RESTORE k <dump> REPLACE");
    }

    #[test]
    fn an_edit_that_changed_nothing_records_nothing() {
        // Same value, different dump bytes (an encoding change): no change.
        let b = snap(json!("a"), "AAA=");
        let a = snap(json!("a"), "BBB=");
        assert!(key_change(0, "k", Some(&b), Some(&a)).is_none());
    }

    #[test]
    fn undoing_a_new_key_deletes_it_and_redoing_restores_it() {
        let a = snap(json!("v"), "AAA=");
        let c = key_change(3, "k", None, Some(&a)).unwrap();
        assert_eq!(c.schema, "db3");
        let (expected, target, line) = write_for(&c);
        assert_eq!(expected, Some(readable_of(&a)));
        assert!(target.is_none());
        assert_eq!(line, "DEL k");
        let (expected, target, _) = write_for(&flip(&c));
        assert_eq!(expected, None);
        assert!(target.is_some());
    }

    #[test]
    fn edits_name_their_keys() {
        let r = KvEdit::Rename {
            key: "a".into(),
            new_key: "b".into(),
        };
        assert_eq!(r.keys(), vec!["a".to_string(), "b".to_string()]);
        let e: KvEdit = serde_json::from_value(
            json!({"op": "hashSet", "key": "h", "field": "f", "value": "v"}),
        )
        .unwrap();
        assert_eq!(e.keys(), vec!["h".to_string()]);
    }
}
