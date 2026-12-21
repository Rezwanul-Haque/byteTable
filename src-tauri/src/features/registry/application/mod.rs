//! Use-cases for the registry slice. Each resolves the open Consul connection
//! behind a handle (via the connections feature's
//! `ConnectionManager::get_registry`) and works through the port traits. No
//! Tauri, no HTTP.
//!
//! The catalog reads are thin delegations. The key-value writes are not: every
//! one reads what it is about to replace, writes with a check where Consul
//! offers one, and hands back what it touched ([`Touched`]) so the change
//! history slice can record it. This slice keeps no history of its own.

use std::sync::Arc;

use futures_util::StreamExt;
use serde::{Deserialize, Serialize};

use crate::features::connections::application::{ConnectionHandleId, ConnectionManager};
use crate::shared::error::AppError;
use crate::shared::registry::{
    AclPolicy, AclToken, AgentInfo, HealthCheck, HttpConsoleRequest, HttpConsoleResponse,
    Intention, KvEntry, KvExportRow, KvTxnOp, NodeInfo, RaftPeer, RegistryConnection,
    ServiceInstance, ServiceSummary, SessionInfo, TxnOutcome, KV_VALUE_LIMIT, TXN_LIMIT,
};

use super::domain::{is_marker, is_secret, key_problem};

/// How many single-key reads run at once when a folder's values are loaded.
const READ_CONCURRENCY: usize = 8;

/// A value search reads the whole datacenter. Past this many keys it stops
/// looking at values and says so.
pub const SEARCH_SCAN_CAP: usize = 5_000;

/// The most matches a search returns.
pub const SEARCH_MATCH_CAP: usize = 500;

/// One open connection and the datacenter a call is about.
pub struct Scope {
    pub conn: Arc<dyn RegistryConnection>,
    dc: Option<String>,
}

impl Scope {
    pub fn new(conn: Arc<dyn RegistryConnection>, dc: Option<String>) -> Self {
        Self {
            conn,
            dc: dc.filter(|d| !d.trim().is_empty()),
        }
    }

    /// The datacenter to send, or `None` for the agent's own.
    pub fn dc(&self) -> Option<&str> {
        self.dc.as_deref()
    }

    /// The datacenter's name: the one asked for, or the agent's own.
    pub fn dc_name(&self) -> String {
        self.dc
            .clone()
            .unwrap_or_else(|| self.conn.agent().datacenter)
    }
}

/// Resolve the connection behind a handle.
pub async fn scope(
    manager: &ConnectionManager,
    handle: &ConnectionHandleId,
    dc: Option<String>,
) -> Result<Scope, AppError> {
    Ok(Scope::new(manager.get_registry(handle).await?, dc))
}

/// One key a write changed: what it held before, and what it holds now. The
/// change history is built from these.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Touched {
    pub key: String,
    /// `None` when the write created the key.
    pub before: Option<KvEntry>,
    /// The value and flags written; `None` when the write deleted the key.
    pub after: Option<(String, u64)>,
}

// ---------------------------------------------------------------------------
// Wire results
// ---------------------------------------------------------------------------

/// How a write ended.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PutOutcome {
    /// `false` means Consul refused the check-and-set: someone else wrote the
    /// key first, and nothing was written.
    pub written: bool,
    /// The key as it is now — the new value after a write, the other writer's
    /// value after a refusal. `None` when it does not exist.
    pub entry: Option<KvEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResult {
    /// Keys whose value contains the text. Secret values are not searched.
    pub entries: Vec<KvEntry>,
    /// The datacenter has more keys than a search reads, or more matches than
    /// it returns: the list is not complete.
    pub capped: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportResult {
    pub rows: Vec<KvExportRow>,
    /// Secret keys left out.
    pub skipped: usize,
}

/// One key to import.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportItem {
    pub key: String,
    pub value: String,
    #[serde(default)]
    pub flags: u64,
}

/// A key held as a lock, and the session holding it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LockHolder {
    pub key: String,
    pub session: String,
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/// A list row never carries a secret's value: the value stays in Consul until
/// the key is opened and revealed.
fn for_list(mut entry: KvEntry) -> KvEntry {
    if is_secret(&entry.key) {
        entry.value = String::new();
    }
    entry
}

fn check_size(value: &str) -> Result<(), AppError> {
    if value.len() > KV_VALUE_LIMIT {
        return Err(AppError::Invalid(format!(
            "the value is {} bytes, and Consul accepts at most 512 KB",
            value.len()
        )));
    }
    Ok(())
}

fn check_key(key: &str) -> Result<(), AppError> {
    match key_problem(key) {
        Some(problem) => Err(AppError::Invalid(format!("'{key}' — {problem}"))),
        None => Ok(()),
    }
}

// ---------------------------------------------------------------------------
// Key-value: reads
// ---------------------------------------------------------------------------

/// Every key name in the datacenter. Names only: this is what draws the tree
/// and the folder counts, so no value is read for it.
pub async fn kv_keys(scope: &Scope) -> Result<Vec<String>, AppError> {
    scope.conn.kv_keys(scope.dc(), "").await
}

/// One key with its value, or `None` when it does not exist.
pub async fn kv_get(scope: &Scope, key: &str) -> Result<Option<KvEntry>, AppError> {
    scope.conn.kv_get(scope.dc(), key).await
}

/// The values of the named keys — one folder's worth. Keys that vanished
/// meanwhile are left out. Secret values are blanked.
pub async fn kv_values(scope: &Scope, keys: Vec<String>) -> Result<Vec<KvEntry>, AppError> {
    let conn = &scope.conn;
    let dc = scope.dc();
    let results: Vec<Result<Option<KvEntry>, AppError>> = futures_util::stream::iter(keys)
        .map(|key| async move { conn.kv_get(dc, &key).await })
        .buffered(READ_CONCURRENCY)
        .collect()
        .await;
    let mut out = Vec::new();
    for result in results {
        if let Some(entry) = result? {
            out.push(for_list(entry));
        }
    }
    Ok(out)
}

/// Keys whose value contains `text` (case-insensitive). Key names are matched
/// by the renderer, which already holds them all.
pub async fn kv_search(scope: &Scope, text: &str) -> Result<SearchResult, AppError> {
    let needle = text.trim().to_lowercase();
    if needle.is_empty() {
        return Ok(SearchResult {
            entries: Vec::new(),
            capped: false,
        });
    }
    let all = scope.conn.kv_recurse(scope.dc(), "").await?;
    let mut capped = all.len() > SEARCH_SCAN_CAP;
    let mut entries = Vec::new();
    for entry in all.into_iter().take(SEARCH_SCAN_CAP) {
        if is_marker(&entry.key) || is_secret(&entry.key) || entry.binary {
            continue;
        }
        if entry.value.to_lowercase().contains(&needle) {
            if entries.len() == SEARCH_MATCH_CAP {
                capped = true;
                break;
            }
            entries.push(entry);
        }
    }
    Ok(SearchResult { entries, capped })
}

/// Whether the token may write `key`.
pub async fn kv_can_write(scope: &Scope, key: &str) -> Result<bool, AppError> {
    scope.conn.kv_can_write(scope.dc(), key).await
}

/// Keys held as locks, with the session holding each.
pub async fn kv_locks(scope: &Scope) -> Result<Vec<LockHolder>, AppError> {
    Ok(scope
        .conn
        .kv_recurse(scope.dc(), "")
        .await?
        .into_iter()
        .filter_map(|e| {
            e.session.map(|session| LockHolder {
                key: e.key,
                session,
            })
        })
        .collect())
}

/// The keys under a prefix in the shape `consul kv export` writes. Folder
/// markers and secret keys are left out; the secrets are counted.
pub async fn kv_export(scope: &Scope, prefix: &str) -> Result<ExportResult, AppError> {
    let mut entries = scope.conn.kv_recurse(scope.dc(), prefix).await?;
    entries.retain(|e| !is_marker(&e.key));
    entries.sort_by(|a, b| a.key.cmp(&b.key));
    let skipped = entries.iter().filter(|e| is_secret(&e.key)).count();
    let rows = entries
        .into_iter()
        .filter(|e| !is_secret(&e.key))
        .map(|e| KvExportRow {
            key: e.key,
            flags: e.flags,
            value: e.raw,
        })
        .collect();
    Ok(ExportResult { rows, skipped })
}

// ---------------------------------------------------------------------------
// Key-value: writes
// ---------------------------------------------------------------------------

/// Write a value.
///
/// `cas` is the `ModifyIndex` the writer last saw: Consul refuses the write if
/// the key changed since (0 means "only if the key does not exist"). `None`
/// writes whatever the key holds.
pub async fn kv_put(
    scope: &Scope,
    key: &str,
    value: &str,
    cas: Option<u64>,
) -> Result<(PutOutcome, Vec<Touched>), AppError> {
    check_size(value)?;
    let before = scope.conn.kv_get(scope.dc(), key).await?;
    if before.is_none() {
        // A new key gets a checked name. An existing one is written as it is
        // named, whatever tool made it.
        check_key(key.trim_end_matches('/'))?;
    }
    if let Some(index) = cas {
        // Already stale: no need to ask Consul to say so.
        if before.as_ref().map_or(0, |e| e.modify_index) != index {
            return Ok((
                PutOutcome {
                    written: false,
                    entry: before,
                },
                Vec::new(),
            ));
        }
    }
    let flags = before.as_ref().map_or(0, |e| e.flags);
    let written = scope
        .conn
        .kv_put(scope.dc(), key, value.as_bytes(), flags, cas)
        .await?;
    let entry = scope.conn.kv_get(scope.dc(), key).await?;
    if !written {
        return Ok((
            PutOutcome {
                written: false,
                entry,
            },
            Vec::new(),
        ));
    }
    let changed = before.as_ref().is_none_or(|e| e.binary || e.value != value);
    let touched = if changed && !is_marker(key) {
        vec![Touched {
            key: key.to_string(),
            before,
            after: Some((value.to_string(), flags)),
        }]
    } else {
        Vec::new()
    };
    Ok((
        PutOutcome {
            written: true,
            entry,
        },
        touched,
    ))
}

/// Delete one key, or every key under a folder. Returns how many keys went
/// (folder markers are not counted).
pub async fn kv_delete(
    scope: &Scope,
    key: &str,
    recurse: bool,
) -> Result<(usize, Vec<Touched>), AppError> {
    let gone = |e: KvEntry| Touched {
        key: e.key.clone(),
        before: Some(e),
        after: None,
    };
    if recurse {
        if key.is_empty() {
            return Err(AppError::Invalid(
                "name a folder to delete; the whole store is not deleted from here".into(),
            ));
        }
        let victims = scope.conn.kv_recurse(scope.dc(), key).await?;
        scope.conn.kv_delete_tree(scope.dc(), key).await?;
        let touched: Vec<Touched> = victims
            .into_iter()
            .filter(|e| !is_marker(&e.key))
            .map(gone)
            .collect();
        return Ok((touched.len(), touched));
    }
    let Some(before) = scope.conn.kv_get(scope.dc(), key).await? else {
        return Ok((0, Vec::new()));
    };
    scope.conn.kv_delete(scope.dc(), key, None).await?;
    if is_marker(key) {
        return Ok((0, Vec::new()));
    }
    Ok((1, vec![gone(before)]))
}

/// Rename (or duplicate) a key. Consul has no rename: the value is written
/// under the new name and the old key deleted in one transaction, so both
/// happen or neither does. Both refuse a name that already exists.
pub async fn kv_move(
    scope: &Scope,
    from: &str,
    to: &str,
    copy: bool,
) -> Result<(KvEntry, Vec<Touched>), AppError> {
    check_key(to)?;
    if is_marker(to) {
        return Err(AppError::Invalid(
            "finish the key name after the last slash".into(),
        ));
    }
    let source = scope
        .conn
        .kv_get(scope.dc(), from)
        .await?
        .ok_or_else(|| AppError::NotFound(format!("the key '{from}'")))?;
    if source.binary {
        return Err(AppError::Unsupported(
            "This key holds bytes that are not text, so ByteTable does not copy it.".into(),
        ));
    }

    // `cas` with index 0 writes only if the new name is free; `delete-cas`
    // deletes only if the old key is still the one that was read.
    let mut ops = vec![KvTxnOp::Cas {
        key: to.to_string(),
        value: source.value.clone().into_bytes(),
        flags: source.flags,
        index: 0,
    }];
    if !copy {
        ops.push(KvTxnOp::DeleteCas {
            key: from.to_string(),
            index: source.modify_index,
        });
    }
    if let TxnOutcome::Refused(reasons) = scope.conn.kv_txn(scope.dc(), &ops).await? {
        // Either the new name was taken or the old key changed meanwhile.
        return Err(if scope.conn.kv_get(scope.dc(), to).await?.is_some() {
            AppError::Invalid(format!("a key named '{to}' already exists"))
        } else {
            AppError::Database(format!(
                "Consul refused the change and nothing was written: {}",
                reasons.join("; ")
            ))
        });
    }

    let mut touched = vec![Touched {
        key: to.to_string(),
        before: None,
        after: Some((source.value.clone(), source.flags)),
    }];
    if !copy {
        touched.push(Touched {
            key: from.to_string(),
            before: Some(source),
            after: None,
        });
    }
    let entry = scope
        .conn
        .kv_get(scope.dc(), to)
        .await?
        .ok_or_else(|| AppError::NotFound(format!("the key '{to}'")))?;
    Ok((entry, touched))
}

/// Write imported keys, one transaction per [`TXN_LIMIT`] keys. Keys that
/// already hold the same value are skipped. Returns how many were written.
///
/// A refused transaction stops the import: the keys already written stay
/// written and are in the returned list, so the caller can still record them.
pub async fn kv_import(
    scope: &Scope,
    items: Vec<ImportItem>,
) -> Result<(usize, Vec<Touched>, Option<AppError>), AppError> {
    for item in &items {
        check_key(&item.key)?;
        check_size(&item.value)?;
    }
    // What each key holds now, to skip the unchanged ones and to hand back the
    // values this import replaces.
    let keys: Vec<String> = items.iter().map(|i| i.key.clone()).collect();
    let conn = &scope.conn;
    let dc = scope.dc();
    let current: Vec<Result<Option<KvEntry>, AppError>> = futures_util::stream::iter(keys)
        .map(|key| async move { conn.kv_get(dc, &key).await })
        .buffered(READ_CONCURRENCY)
        .collect()
        .await;

    let mut ops = Vec::new();
    let mut pending = Vec::new();
    for (item, before) in items.iter().zip(current) {
        let before = before?;
        if before
            .as_ref()
            .is_some_and(|e| !e.binary && e.value == item.value)
        {
            continue;
        }
        ops.push(KvTxnOp::Set {
            key: item.key.clone(),
            value: item.value.clone().into_bytes(),
            flags: item.flags,
        });
        pending.push(Touched {
            key: item.key.clone(),
            before,
            after: Some((item.value.clone(), item.flags)),
        });
    }

    let mut touched = Vec::new();
    for (chunk, done) in ops.chunks(TXN_LIMIT).zip(pending.chunks(TXN_LIMIT)) {
        match scope.conn.kv_txn(scope.dc(), chunk).await? {
            TxnOutcome::Applied => touched.extend(done.iter().cloned()),
            TxnOutcome::Refused(reasons) => {
                let why = AppError::Database(format!(
                    "Consul refused part of the import after {} keys were written: {}",
                    touched.len(),
                    reasons.join("; ")
                ));
                return Ok((touched.len(), touched, Some(why)));
            }
        }
    }
    Ok((touched.len(), touched, None))
}

// ---------------------------------------------------------------------------
// Catalog (read-only)
// ---------------------------------------------------------------------------

/// What the connect-time probe learned about the agent.
pub fn agent(scope: &Scope) -> AgentInfo {
    scope.conn.agent()
}

pub async fn datacenters(scope: &Scope) -> Result<Vec<String>, AppError> {
    scope.conn.datacenters().await
}

pub async fn services(scope: &Scope) -> Result<Vec<ServiceSummary>, AppError> {
    scope.conn.services(scope.dc()).await
}

pub async fn service_instances(
    scope: &Scope,
    name: &str,
) -> Result<Vec<ServiceInstance>, AppError> {
    scope.conn.service_instances(scope.dc(), name).await
}

pub async fn checks(scope: &Scope) -> Result<Vec<HealthCheck>, AppError> {
    scope.conn.checks(scope.dc()).await
}

pub async fn nodes(scope: &Scope) -> Result<Vec<NodeInfo>, AppError> {
    scope.conn.nodes(scope.dc()).await
}

pub async fn raft_peers(scope: &Scope) -> Result<Vec<RaftPeer>, AppError> {
    scope.conn.raft_peers(scope.dc()).await
}

pub async fn intentions(scope: &Scope) -> Result<Vec<Intention>, AppError> {
    scope.conn.intentions(scope.dc()).await
}

pub async fn sessions(scope: &Scope) -> Result<Vec<SessionInfo>, AppError> {
    scope.conn.sessions(scope.dc()).await
}

pub async fn acl_tokens(scope: &Scope) -> Result<Vec<AclToken>, AppError> {
    scope.conn.acl_tokens(scope.dc()).await
}

pub async fn acl_policies(scope: &Scope) -> Result<Vec<AclPolicy>, AppError> {
    scope.conn.acl_policies(scope.dc()).await
}

pub async fn acl_policy(scope: &Scope, id: &str) -> Result<AclPolicy, AppError> {
    scope.conn.acl_policy(scope.dc(), id).await
}

// ---------------------------------------------------------------------------
// HTTP API console
// ---------------------------------------------------------------------------

/// Send one raw request and hand back what Consul answered.
pub async fn raw_http(
    manager: &ConnectionManager,
    handle: &ConnectionHandleId,
    request: HttpConsoleRequest,
) -> Result<HttpConsoleResponse, AppError> {
    manager.get_registry(handle).await?.raw_http(request).await
}

#[cfg(test)]
pub(crate) mod fake;
#[cfg(test)]
mod tests;
