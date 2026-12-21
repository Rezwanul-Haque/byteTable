//! The change history for Consul's key-value store: record the key writes
//! ByteTable makes, check what undo would do, and undo / redo.
//!
//! Consul keeps no earlier values, so this record is the only place a value
//! ByteTable overwrote or deleted still exists.
//!
//! RECORDING: the registry slice makes the write (with its own checks: a
//! check-and-set index, a rename as one transaction) and reports every key it
//! touched with the value before. One action — a write, a folder delete, a
//! rename, an import — is one entry. A key that looks like a secret, or one
//! holding bytes that are not text, is never snapshotted: its values stay out
//! of this store.
//!
//! UNDO is one Consul transaction of check-and-set operations: each key is
//! written back only while it is still at the index this check read, so the
//! rows go back all together or not at all. An entry of more than 64 keys
//! takes several transactions (Consul's limit), and is then row by row.

use std::collections::HashMap;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::features::connections::application::{ConnectionHandleId, ConnectionManager};
use crate::features::registry::application::{self as registry, ImportItem, Touched};
use crate::features::registry::domain::is_secret;
use crate::shared::error::AppError;
use crate::shared::registry::{KvEntry, KvTxnOp, RegistryConnection, TxnOutcome, TXN_LIMIT};

use super::application::{is_redo, ApplyOutcome, CheckView, Limits};
use super::domain::document::{doc_change, doc_rows, undo_op, DocOp, Expect};
use super::domain::{check, flip, Cant, Change, Current, Entry, Source, State, Verdict};
use super::nosql::{changed, entry, finish, keep, listed, nothing_to_check};
use super::store::HistoryStore;

/// How many earlier values of one key are handed to the editor.
const EARLIER_MAX: usize = 20;

/// One key-value action, as the renderer sends it.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum ConsulEdit {
    /// Write a value. `cas` is the index the editor last saw (0: only if the
    /// key does not exist); absent writes whatever the key holds.
    Put {
        key: String,
        value: String,
        #[serde(default)]
        cas: Option<u64>,
    },
    /// Delete a key, or with `recurse` every key under a folder.
    Delete {
        key: String,
        recurse: bool,
    },
    /// Rename, or with `copy` duplicate.
    Move {
        from: String,
        to: String,
        copy: bool,
    },
    Import {
        items: Vec<ImportItem>,
    },
}

impl ConsulEdit {
    /// The action in one line, as the request it sends (or, for the two that
    /// are several requests, in words). The history list shows it under the
    /// entry's title, which only counts rows, so that two entries can be told
    /// apart: which key, which folder.
    fn line(&self) -> String {
        match self {
            Self::Put { key, .. } => format!("PUT /v1/kv/{key}"),
            Self::Delete {
                key,
                recurse: false,
            } => format!("DELETE /v1/kv/{key}"),
            Self::Delete { key, recurse: true } => format!("DELETE /v1/kv/{key}?recurse"),
            Self::Move {
                from,
                to,
                copy: false,
            } => format!("Rename {from} to {to}"),
            Self::Move {
                from,
                to,
                copy: true,
            } => format!("Duplicate {from} as {to}"),
            Self::Import { items } => format!(
                "Import {} {}",
                items.len(),
                if items.len() == 1 { "key" } else { "keys" }
            ),
        }
    }
}

/// What a recorded action hands back: the entry, and the action's own result
/// (a `PutOutcome`, a count, or the new entry — what the plain command returns).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsulEditOutcome {
    pub entry: Option<String>,
    pub result: Value,
}

/// An earlier value of one key, for the editor's "Earlier values".
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Earlier {
    /// The history entry that replaced this value.
    pub entry_id: String,
    /// When it was replaced, in milliseconds since the epoch.
    pub at: i64,
    pub value: String,
}

fn pk() -> Vec<String> {
    vec!["key".into()]
}

/// A key as the document the history keeps: its name, text and flags.
fn doc(key: &str, value: &str, flags: u64) -> Value {
    json!({ "key": key, "value": value, "flags": flags })
}

/// What a key at the top of the store is listed under. A bare `/` reads as a
/// stray character in "Updated 1 row in /".
const TOP: &str = "key-value";

/// The "table" a key is listed under: its folder, or [`TOP`] for a key that
/// sits in no folder.
fn folder_of(key: &str) -> String {
    match key.rfind('/') {
        Some(i) => key[..=i].to_string(),
        None => TOP.to_string(),
    }
}

fn key_of(c: &Change) -> String {
    c.key
        .first()
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string()
}

/// Whether a touched key's values may be kept.
fn keepable(t: &Touched) -> bool {
    !is_secret(&t.key) && !t.before.as_ref().is_some_and(|e| e.binary)
}

/// The entry for one action, from the keys it touched. `None` when it touched
/// nothing.
fn entry_for(connection_id: &str, dc: &str, touched: &[Touched], limits: &Limits) -> Option<Entry> {
    let first = touched.first()?;
    let table = folder_of(&first.key);
    if touched.len() > limits.max_rows {
        return Some(listed(
            connection_id,
            Source::Grid,
            dc,
            &table,
            touched.len(),
            Cant::Large,
            Some(limits.max_rows),
        ));
    }
    let changes: Vec<Change> = touched
        .iter()
        .filter(|t| keepable(t))
        .filter_map(|t| {
            let before = t.before.as_ref().map(|e| doc(&t.key, &e.value, e.flags));
            let after = t.after.as_ref().map(|(v, f)| doc(&t.key, v, *f));
            doc_change(
                dc,
                &folder_of(&t.key),
                &pk(),
                before.as_ref(),
                after.as_ref(),
            )
        })
        .collect();
    if changes.is_empty() {
        // Every key was a secret (or bytes): say that it happened, keep nothing.
        return Some(listed(
            connection_id,
            Source::Grid,
            dc,
            &table,
            touched.len(),
            Cant::Secret,
            None,
        ));
    }
    Some(entry(connection_id, Source::Grid, dc, &table, changes))
}

/// Run one key-value action and record what it changed.
pub async fn record_edit(
    manager: &ConnectionManager,
    store: &HistoryStore,
    handle: &ConnectionHandleId,
    connection_id: &str,
    dc: Option<String>,
    edit: ConsulEdit,
    limits: Limits,
) -> Result<ConsulEditOutcome, AppError> {
    let scope = registry::scope(manager, handle, dc).await?;
    let line = edit.line();
    // `refused`: an import stopped part-way. What it did write is still
    // recorded before the error is returned.
    let (result, touched, refused) = match edit {
        ConsulEdit::Put { key, value, cas } => {
            let (out, touched) = registry::kv_put(&scope, &key, &value, cas).await?;
            (serde_json::to_value(out)?, touched, None)
        }
        ConsulEdit::Delete { key, recurse } => {
            let (n, touched) = registry::kv_delete(&scope, &key, recurse).await?;
            (json!(n), touched, None)
        }
        ConsulEdit::Move { from, to, copy } => {
            let (entry, touched) = registry::kv_move(&scope, &from, &to, copy).await?;
            (serde_json::to_value(entry)?, touched, None)
        }
        ConsulEdit::Import { items } => {
            let (n, touched, refused) = registry::kv_import(&scope, items).await?;
            (json!(n), touched, refused)
        }
    };
    let e = entry_for(connection_id, &scope.dc_name(), &touched, &limits).map(|mut e| {
        e.sql = line;
        e
    });
    let entry = keep(store, e, &limits)?;
    match refused {
        Some(why) => Err(why),
        None => Ok(ConsulEditOutcome { entry, result }),
    }
}

/// The values ByteTable replaced for one key, newest first. Read from the
/// shared history, so it follows that history's settings: nothing is here for
/// a write made while recording was off, or for an entry that has aged out.
pub fn earlier(
    store: &HistoryStore,
    connection_id: &str,
    dc: &str,
    key: &str,
) -> Result<Vec<Earlier>, AppError> {
    let mut entries = store.list(connection_id)?;
    entries.sort_by_key(|a| std::cmp::Reverse(a.at));
    let mut out = Vec::new();
    for e in entries.iter().filter(|e| e.schema_name == dc) {
        for c in e.changes.iter().filter(|c| key_of(c) == key) {
            let Some(value) = c
                .before_doc
                .as_ref()
                .and_then(|d| d.get("value"))
                .and_then(Value::as_str)
            else {
                continue;
            };
            out.push(Earlier {
                entry_id: e.id.clone(),
                at: e.at,
                value: value.to_string(),
            });
            if out.len() == EARLIER_MAX {
                return Ok(out);
            }
        }
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// Undo / redo
// ---------------------------------------------------------------------------

/// The keys an entry names as they are now: the rows the shared `check` reads,
/// and each key's current index for the check-and-set.
async fn current_of(
    conn: &Arc<dyn RegistryConnection>,
    entry: &Entry,
) -> (Current, HashMap<String, u64>) {
    let dc = Some(entry.schema_name.as_str()).filter(|d| !d.is_empty());
    let mut by_folder: HashMap<String, Option<Vec<Value>>> = HashMap::new();
    let mut indexes = HashMap::new();
    for c in &entry.changes {
        let slot = by_folder
            .entry(c.table.clone())
            .or_insert_with(|| Some(Vec::new()));
        let Some(docs) = slot else { continue };
        let key = key_of(c);
        match conn.kv_get(dc, &key).await {
            Ok(Some(KvEntry {
                value,
                flags,
                modify_index,
                binary: false,
                ..
            })) => {
                if indexes.insert(key.clone(), modify_index).is_none() {
                    docs.push(doc(&key, &value, flags));
                }
            }
            // Bytes that are not text now: it reads as a different value, which
            // the check reports as changed since.
            Ok(Some(e)) => {
                if indexes.insert(key.clone(), e.modify_index).is_none() {
                    docs.push(json!({ "key": key, "value": Value::Null, "flags": e.flags }));
                }
            }
            Ok(None) => {}
            // Unreadable (the token lost access, the datacenter is gone).
            Err(_) => *slot = None,
        }
    }
    let current = by_folder
        .into_iter()
        .map(|(folder, docs)| {
            (
                (entry.schema_name.clone(), folder),
                docs.map(|d| doc_rows(&pk(), &d)),
            )
        })
        .collect();
    (current, indexes)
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

/// The request line the review shows for one undo write.
fn line_for(c: &Change, op: &DocOp, indexes: &HashMap<String, u64>) -> String {
    let key = key_of(c);
    let index = indexes.get(&key).copied().unwrap_or(0);
    match op {
        DocOp::Put { item, .. } => {
            let value = item
                .get("value")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let first = value.lines().next().unwrap_or_default();
            let shown: String = first.chars().take(60).collect();
            let more = if shown.len() < value.len() { "…" } else { "" };
            format!("PUT /v1/kv/{key}?cas={index} {shown}{more}")
        }
        DocOp::Delete { .. } => format!("DELETE /v1/kv/{key}?cas={index}"),
    }
}

/// One undo write as a transaction operation, guarded by the index read now.
/// `None` when the key's state no longer allows it (it vanished since).
fn txn_op(c: &Change, op: &DocOp, indexes: &HashMap<String, u64>) -> Option<KvTxnOp> {
    let key = key_of(c);
    match op {
        DocOp::Put { item, expect, .. } => Some(KvTxnOp::Cas {
            value: item
                .get("value")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .as_bytes()
                .to_vec(),
            flags: item.get("flags").and_then(Value::as_u64).unwrap_or(0),
            // A key that must be absent is written only if it does not exist.
            index: match expect {
                Expect::Absent => 0,
                Expect::Holds(_) => *indexes.get(&key)?,
            },
            key,
        }),
        DocOp::Delete { .. } => Some(KvTxnOp::DeleteCas {
            index: *indexes.get(&key)?,
            key,
        }),
    }
}

pub async fn check_entry(conn: &Arc<dyn RegistryConnection>, entry: &Entry) -> CheckView {
    if entry.cant.is_some() {
        return nothing_to_check();
    }
    let redo = is_redo(entry);
    let (current, indexes) = current_of(conn, entry).await;
    let verdicts = check(entry, &current, redo);
    let writes = writes_for(entry, &verdicts, redo);
    let statements: Vec<String> = writes
        .iter()
        .map(|(_, c, op)| line_for(c, op, &indexes))
        .collect();
    CheckView {
        redo,
        sql: statements.join("\n"),
        // One transaction holds 64 operations; past that it is several.
        atomic: writes.len() <= TXN_LIMIT,
        statements,
        verdicts,
    }
}

pub async fn apply_entry(
    conn: &Arc<dyn RegistryConnection>,
    store: &HistoryStore,
    entry: Entry,
    reviewed: &[State],
) -> Result<ApplyOutcome, AppError> {
    if entry.cant.is_some() {
        return Err(AppError::Invalid("This change cannot be undone.".into()));
    }
    let redo = is_redo(&entry);
    let (current, indexes) = current_of(conn, &entry).await;
    let verdicts = check(&entry, &current, redo);
    let now: Vec<State> = verdicts.iter().map(|v| v.state).collect();
    if now != reviewed {
        return Ok(changed());
    }
    let dc = Some(entry.schema_name.clone()).filter(|d| !d.is_empty());
    let mut went: Vec<(usize, bool)> = Vec::new();
    let mut ops: Vec<(usize, KvTxnOp)> = Vec::new();
    for (i, c, op) in writes_for(&entry, &verdicts, redo) {
        match txn_op(&c, &op, &indexes) {
            Some(t) => ops.push((i, t)),
            None => went.push((i, false)),
        }
    }
    for chunk in ops.chunks(TXN_LIMIT) {
        let batch: Vec<KvTxnOp> = chunk.iter().map(|(_, op)| op.clone()).collect();
        // Refused: a key changed between the check and the write, and Consul
        // rolled this whole transaction back.
        let ok = conn.kv_txn(dc.as_deref(), &batch).await? == TxnOutcome::Applied;
        went.extend(chunk.iter().map(|(i, _)| (*i, ok)));
    }
    if !went.is_empty() && went.iter().all(|(_, ok)| !ok) {
        // Nothing was written: have the user review it again.
        return Ok(changed());
    }
    finish(store, entry, verdicts, &went, redo)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::features::registry::application::fake::{fake, FakeConsul};
    use crate::features::registry::application::Scope;

    const LIMITS: Limits = Limits {
        max_rows: 100,
        keep_days: 30,
        keep_entries: 500,
    };

    struct Rig {
        consul: Arc<FakeConsul>,
        conn: Arc<dyn RegistryConnection>,
        scope: Scope,
        store: HistoryStore,
    }

    fn rig() -> Rig {
        let consul = fake();
        let conn: Arc<dyn RegistryConnection> = consul.clone();
        Rig {
            scope: Scope::new(conn.clone(), None),
            conn,
            consul,
            store: HistoryStore::in_memory(),
        }
    }

    impl Rig {
        /// Record what a registry write touched, as `record_edit` does.
        fn keep(&self, touched: &[Touched]) -> Option<String> {
            let e = entry_for("conn-1", "dc1", touched, &LIMITS);
            keep(&self.store, e, &LIMITS).expect("keep")
        }

        async fn undo(&self, id: &str) -> ApplyOutcome {
            let entry = self.store.get(id).expect("get").expect("entry");
            let view = check_entry(&self.conn, &entry).await;
            let reviewed: Vec<State> = view.verdicts.iter().map(|v| v.state).collect();
            apply_entry(&self.conn, &self.store, entry, &reviewed)
                .await
                .expect("apply")
        }
    }

    #[test]
    fn a_key_is_listed_under_its_folder() {
        assert_eq!(folder_of("byteshop/web/timeout"), "byteshop/web/");
        assert_eq!(folder_of("top"), "key-value");
    }

    #[tokio::test]
    async fn an_overwrite_is_recorded_and_undone_with_a_checked_write() {
        let r = rig();
        r.consul.store("app/a", b"old", 7);
        let (_, touched) = registry::kv_put(&r.scope, "app/a", "new", None)
            .await
            .expect("put");
        let id = r.keep(&touched).expect("an entry");

        let entry = r.store.get(&id).expect("get").expect("entry");
        assert_eq!(entry.schema_name, "dc1");
        assert_eq!(entry.changes[0].table, "app/");
        let view = check_entry(&r.conn, &entry).await;
        assert!(view.atomic);
        assert!(view.statements[0].starts_with("PUT /v1/kv/app/a?cas="));

        let out = r.undo(&id).await;
        assert_eq!((out.applied, out.skipped, out.changed), (1, 0, false));
        assert_eq!(r.consul.value_of("app/a").as_deref(), Some("old"));
        assert_eq!(*r.consul.txns.lock().unwrap(), vec![1], "one transaction");

        // And redo puts the new value back.
        let out = r.undo(&id).await;
        assert_eq!(out.applied, 1);
        assert_eq!(r.consul.value_of("app/a").as_deref(), Some("new"));
    }

    #[tokio::test]
    async fn a_folder_delete_is_one_entry_and_comes_back_whole() {
        let r = rig();
        r.consul.store("app/x/a", b"1", 0);
        r.consul.store("app/x/b", b"2", 0);
        let (_, touched) = registry::kv_delete(&r.scope, "app/x/", true)
            .await
            .expect("delete");
        let id = r.keep(&touched).expect("an entry");
        assert_eq!(r.store.get(&id).unwrap().unwrap().changes.len(), 2);

        let out = r.undo(&id).await;
        assert_eq!(out.applied, 2);
        assert_eq!(r.consul.value_of("app/x/a").as_deref(), Some("1"));
        assert_eq!(r.consul.value_of("app/x/b").as_deref(), Some("2"));
    }

    #[tokio::test]
    async fn a_rename_is_undone_as_both_halves() {
        let r = rig();
        r.consul.store("app/old", b"v", 0);
        let (_, touched) = registry::kv_move(&r.scope, "app/old", "app/new", false)
            .await
            .expect("move");
        let id = r.keep(&touched).expect("an entry");
        let out = r.undo(&id).await;
        assert_eq!(out.applied, 2);
        assert_eq!(r.consul.value_of("app/old").as_deref(), Some("v"));
        assert!(r.consul.value_of("app/new").is_none());
    }

    #[tokio::test]
    async fn a_key_changed_since_is_a_conflict_and_is_left_alone() {
        let r = rig();
        r.consul.store("app/a", b"old", 0);
        let (_, touched) = registry::kv_put(&r.scope, "app/a", "new", None)
            .await
            .expect("put");
        let id = r.keep(&touched).expect("an entry");
        r.consul.store("app/a", b"newer", 0);

        let entry = r.store.get(&id).unwrap().unwrap();
        let view = check_entry(&r.conn, &entry).await;
        assert_eq!(view.verdicts[0].state, State::Conflict);
        assert!(view.statements.is_empty());
        assert_eq!(r.consul.value_of("app/a").as_deref(), Some("newer"));
    }

    #[tokio::test]
    async fn a_write_between_the_review_and_the_undo_changes_nothing() {
        let r = rig();
        r.consul.store("app/a", b"old", 0);
        let (_, touched) = registry::kv_put(&r.scope, "app/a", "new", None)
            .await
            .expect("put");
        let id = r.keep(&touched).expect("an entry");
        let entry = r.store.get(&id).unwrap().unwrap();
        let reviewed: Vec<State> = check_entry(&r.conn, &entry)
            .await
            .verdicts
            .iter()
            .map(|v| v.state)
            .collect();
        // Another client writes after the review.
        r.consul.store("app/a", b"theirs", 0);
        let out = apply_entry(&r.conn, &r.store, entry, &reviewed)
            .await
            .expect("apply");
        assert!(out.changed);
        assert_eq!(r.consul.value_of("app/a").as_deref(), Some("theirs"));
    }

    #[tokio::test]
    async fn a_secret_is_listed_without_its_values_and_cannot_be_undone() {
        let r = rig();
        r.consul.store("app/db_password", b"hunter2", 0);
        let (_, touched) = registry::kv_put(&r.scope, "app/db_password", "rotated", None)
            .await
            .expect("put");
        let id = r.keep(&touched).expect("an entry");
        let entry = r.store.get(&id).unwrap().unwrap();
        assert_eq!(entry.cant, Some(Cant::Secret));
        assert!(entry.changes.is_empty());
        let stored = serde_json::to_string(&entry).expect("json");
        assert!(!stored.contains("hunter2") && !stored.contains("rotated"));
    }

    #[tokio::test]
    async fn a_folder_delete_keeps_the_ordinary_keys_and_drops_the_secret_one() {
        let r = rig();
        r.consul.store("app/x/a", b"1", 0);
        r.consul.store("app/x/api_token", b"t0ken", 0);
        let (_, touched) = registry::kv_delete(&r.scope, "app/x/", true)
            .await
            .expect("delete");
        let id = r.keep(&touched).expect("an entry");
        let entry = r.store.get(&id).unwrap().unwrap();
        assert_eq!(entry.changes.len(), 1);
        assert!(!serde_json::to_string(&entry).unwrap().contains("t0ken"));
    }

    #[tokio::test]
    async fn more_keys_than_the_limit_are_listed_without_values() {
        let r = rig();
        for i in 0..(LIMITS.max_rows + 1) {
            r.consul.store(&format!("big/k{i}"), b"v", 0);
        }
        let (_, touched) = registry::kv_delete(&r.scope, "big/", true)
            .await
            .expect("delete");
        let id = r.keep(&touched).expect("an entry");
        assert_eq!(r.store.get(&id).unwrap().unwrap().cant, Some(Cant::Large));
    }

    #[tokio::test]
    async fn earlier_values_of_a_key_come_from_the_history_newest_first() {
        let r = rig();
        r.consul.store("app/a", b"one", 0);
        for next in ["two", "three"] {
            let (_, touched) = registry::kv_put(&r.scope, "app/a", next, None)
                .await
                .expect("put");
            r.keep(&touched);
        }
        let values: Vec<String> = earlier(&r.store, "conn-1", "dc1", "app/a")
            .expect("earlier")
            .into_iter()
            .map(|e| e.value)
            .collect();
        assert_eq!(values.len(), 2);
        assert!(values.contains(&"one".to_string()) && values.contains(&"two".to_string()));
        assert!(earlier(&r.store, "conn-1", "dc2", "app/a")
            .unwrap()
            .is_empty());
        assert!(earlier(&r.store, "conn-1", "dc1", "app/b")
            .unwrap()
            .is_empty());
    }

    #[test]
    fn an_action_says_which_key_it_was_about() {
        let put = ConsulEdit::Put {
            key: "app/a".into(),
            value: "v".into(),
            cas: None,
        };
        assert_eq!(put.line(), "PUT /v1/kv/app/a");
        let folder = ConsulEdit::Delete {
            key: "app/x/".into(),
            recurse: true,
        };
        assert_eq!(folder.line(), "DELETE /v1/kv/app/x/?recurse");
        let rename = ConsulEdit::Move {
            from: "a".into(),
            to: "b".into(),
            copy: false,
        };
        assert_eq!(rename.line(), "Rename a to b");
        let import = ConsulEdit::Import { items: Vec::new() };
        assert_eq!(import.line(), "Import 0 keys");
    }

    #[test]
    fn an_edit_is_read_from_the_renderers_shape() {
        let put: ConsulEdit =
            serde_json::from_value(json!({ "op": "put", "key": "a", "value": "v", "cas": 3 }))
                .expect("put");
        assert_eq!(
            put,
            ConsulEdit::Put {
                key: "a".into(),
                value: "v".into(),
                cas: Some(3)
            }
        );
        let del: ConsulEdit =
            serde_json::from_value(json!({ "op": "delete", "key": "a/", "recurse": true }))
                .expect("delete");
        assert_eq!(
            del,
            ConsulEdit::Delete {
                key: "a/".into(),
                recurse: true
            }
        );
    }
}
