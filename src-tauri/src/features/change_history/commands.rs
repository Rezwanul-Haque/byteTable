//! Tauri handlers for the change history (M48).

use serde::Serialize;
use serde_json::Value;
use tauri::State;

use crate::features::connections::application::ConnectionHandleId;
use crate::features::connections::commands::ConnectionsState;
use crate::shared::error::AppError;

use super::application::{self, ApplyOutcome, CheckView, Limits, Recorded};
use super::domain::{key_string, Entry, Source, State as RowState};
use super::store::{HistoryStore, Summary, Totals};

/// Managed state, registered in `lib.rs`.
pub struct HistoryState {
    pub store: HistoryStore,
}

/// Run statements and record what they change. Read-only workspaces refuse
/// writes, exactly as `query_run` does.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn history_record(
    state: State<'_, ConnectionsState>,
    history: State<'_, HistoryState>,
    handle_id: ConnectionHandleId,
    connection_id: String,
    statements: Vec<String>,
    schema: String,
    source: Source,
    limits: Limits,
) -> Result<Recorded, AppError> {
    let manager = state.manager();
    if manager.is_read_only(&handle_id).await
        && !statements
            .iter()
            .all(|s| crate::shared::readonly::sql_is_read_only(s))
    {
        return Err(crate::shared::readonly::read_only_error(
            "run a statement that changes data or structure",
        ));
    }
    application::record(
        manager,
        &history.store,
        &handle_id,
        &connection_id,
        &statements,
        &schema,
        source,
        limits,
    )
    .await
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TruncateRecorded {
    pub affected: u64,
    pub entry: Option<String>,
}

/// Truncate a table, recording its rows first (source `action`).
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn history_truncate(
    state: State<'_, ConnectionsState>,
    history: State<'_, HistoryState>,
    handle_id: ConnectionHandleId,
    connection_id: String,
    schema: String,
    table: String,
    force: bool,
    limits: Limits,
) -> Result<TruncateRecorded, AppError> {
    state
        .manager()
        .ensure_writable(&handle_id, "empty tables")
        .await?;
    let (affected, entry) = application::record_truncate(
        state.manager(),
        &history.store,
        &handle_id,
        &connection_id,
        &schema,
        &table,
        force,
        limits,
    )
    .await?;
    Ok(TruncateRecorded { affected, entry })
}

/// DynamoDB: write whole items and record what each replaced — a grid save, a
/// drawer's Save, an import. Returns the entry id, or none when nothing changed.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn history_dynamo_put(
    state: State<'_, ConnectionsState>,
    history: State<'_, HistoryState>,
    handle_id: ConnectionHandleId,
    connection_id: String,
    table: String,
    items: Vec<Value>,
    source: Source,
    limits: Limits,
) -> Result<Option<String>, AppError> {
    state
        .manager()
        .ensure_writable(&handle_id, "write items")
        .await?;
    super::dynamo::record_put(
        state.manager(),
        &history.store,
        &handle_id,
        &connection_id,
        &table,
        items,
        source,
        limits,
    )
    .await
}

/// DynamoDB: delete items by key and record each one removed.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn history_dynamo_delete(
    state: State<'_, ConnectionsState>,
    history: State<'_, HistoryState>,
    handle_id: ConnectionHandleId,
    connection_id: String,
    table: String,
    keys: Vec<Value>,
    source: Source,
    limits: Limits,
) -> Result<Option<String>, AppError> {
    state
        .manager()
        .ensure_writable(&handle_id, "delete items")
        .await?;
    super::dynamo::record_delete(
        state.manager(),
        &history.store,
        &handle_id,
        &connection_id,
        &table,
        keys,
        source,
        limits,
    )
    .await
}

/// DynamoDB: list a PartiQL write that already ran — its statement, and that
/// it cannot be undone.
#[tauri::command]
pub fn history_dynamo_note(
    history: State<'_, HistoryState>,
    connection_id: String,
    statement: String,
    limits: Limits,
) -> Result<Option<String>, AppError> {
    super::dynamo::note_statement(&history.store, &connection_id, &statement, limits)
}

/// MongoDB: insert documents and record each as added.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn history_mongo_insert(
    state: State<'_, ConnectionsState>,
    history: State<'_, HistoryState>,
    handle_id: ConnectionHandleId,
    connection_id: String,
    db: String,
    coll: String,
    docs: Vec<Value>,
    source: Source,
    limits: Limits,
) -> Result<Option<String>, AppError> {
    state
        .manager()
        .ensure_writable(&handle_id, "insert documents")
        .await?;
    super::mongo::record_insert(
        state.manager(),
        &history.store,
        &handle_id,
        &connection_id,
        &db,
        &coll,
        docs,
        source,
        limits,
    )
    .await
}

/// MongoDB: replace a document by `_id` and record what it replaced.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn history_mongo_replace(
    state: State<'_, ConnectionsState>,
    history: State<'_, HistoryState>,
    handle_id: ConnectionHandleId,
    connection_id: String,
    db: String,
    coll: String,
    id: Value,
    doc: Value,
    limits: Limits,
) -> Result<Option<String>, AppError> {
    state
        .manager()
        .ensure_writable(&handle_id, "edit documents")
        .await?;
    super::mongo::record_replace(
        state.manager(),
        &history.store,
        &handle_id,
        &connection_id,
        &db,
        &coll,
        id,
        doc,
        limits,
    )
    .await
}

/// MongoDB: delete documents by `_id` and record each one removed.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn history_mongo_delete(
    state: State<'_, ConnectionsState>,
    history: State<'_, HistoryState>,
    handle_id: ConnectionHandleId,
    connection_id: String,
    db: String,
    coll: String,
    ids: Vec<Value>,
    source: Source,
    limits: Limits,
) -> Result<Option<String>, AppError> {
    state
        .manager()
        .ensure_writable(&handle_id, "delete documents")
        .await?;
    super::mongo::record_delete(
        state.manager(),
        &history.store,
        &handle_id,
        &connection_id,
        &db,
        &coll,
        ids,
        source,
        limits,
    )
    .await
}

/// Does this entry touch `table` (and, with `key`, that one row)?
fn touches(e: &Entry, table: &str, key: Option<&[Value]>) -> bool {
    let row = e
        .changes
        .iter()
        .any(|c| c.table == table && key.is_none_or(|k| key_string(&c.key) == key_string(k)));
    row || (key.is_none()
        && (e.tables.iter().any(|t| t == table)
            || (e.cant.is_some()
                && e.sql
                    .to_ascii_lowercase()
                    .contains(&table.to_ascii_lowercase()))))
}

/// A connection's history, newest first — optionally only the entries that
/// touch a table, or one row of it.
#[tauri::command]
pub fn history_list(
    history: State<'_, HistoryState>,
    connection_id: String,
    table: Option<String>,
    key: Option<Vec<Value>>,
) -> Result<Vec<Summary>, AppError> {
    let entries = history.store.list(&connection_id)?;
    Ok(entries
        .iter()
        .filter(|e| {
            table
                .as_deref()
                .is_none_or(|t| touches(e, t, key.as_deref()))
        })
        .map(Summary::from)
        .collect())
}

#[tauri::command]
pub fn history_get(
    history: State<'_, HistoryState>,
    id: String,
) -> Result<Option<Entry>, AppError> {
    history.store.get(&id)
}

/// What undo (or redo) would do to each row, and the statements it would run.
#[tauri::command]
pub async fn history_check(
    state: State<'_, ConnectionsState>,
    history: State<'_, HistoryState>,
    handle_id: ConnectionHandleId,
    id: String,
) -> Result<CheckView, AppError> {
    application::check_entry(state.manager(), &history.store, &handle_id, &id).await
}

/// Undo (or redo) an entry, provided every row's verdict still matches what
/// the user reviewed (`reviewed`, in change order).
#[tauri::command]
pub async fn history_apply(
    state: State<'_, ConnectionsState>,
    history: State<'_, HistoryState>,
    handle_id: ConnectionHandleId,
    id: String,
    reviewed: Vec<RowState>,
) -> Result<ApplyOutcome, AppError> {
    application::apply_entry(state.manager(), &history.store, &handle_id, &id, &reviewed).await
}

/// Clear one connection's history, or (no id) everyone's.
#[tauri::command]
pub fn history_clear(
    history: State<'_, HistoryState>,
    connection_id: Option<String>,
) -> Result<(), AppError> {
    history.store.clear(connection_id.as_deref())
}

/// Apply the retention limits now (a setting was lowered).
#[tauri::command]
pub fn history_prune(history: State<'_, HistoryState>, limits: Limits) -> Result<(), AppError> {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64);
    history
        .store
        .prune(limits.keep_days, limits.keep_entries, now)
}

#[tauri::command]
pub fn history_totals(history: State<'_, HistoryState>) -> Result<Totals, AppError> {
    history.store.totals()
}

#[tauri::command]
pub fn history_set_recording(
    history: State<'_, HistoryState>,
    connection_id: String,
    on: bool,
) -> Result<(), AppError> {
    history.store.set_recording(&connection_id, on)
}

#[tauri::command]
pub fn history_recording(
    history: State<'_, HistoryState>,
    connection_id: String,
) -> Result<bool, AppError> {
    history.store.is_recording(&connection_id)
}

/// Any engine: list a write typed in a shell or query tab (CQL, redis-cli, the
/// Typesense HTTP console) that already ran — its text, and that it cannot be
/// undone.
#[tauri::command]
pub fn history_note(
    history: State<'_, HistoryState>,
    connection_id: String,
    statement: String,
    limits: Limits,
) -> Result<Option<String>, AppError> {
    super::dynamo::note_statement(&history.store, &connection_id, &statement, limits)
}

/// Cassandra: insert whole rows and record what each did.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn history_cassandra_insert(
    state: State<'_, ConnectionsState>,
    history: State<'_, HistoryState>,
    handle_id: ConnectionHandleId,
    connection_id: String,
    keyspace: String,
    table: String,
    rows: Vec<serde_json::Map<String, Value>>,
    source: Source,
    limits: Limits,
) -> Result<Option<String>, AppError> {
    state
        .manager()
        .ensure_writable(&handle_id, "insert rows")
        .await?;
    super::cassandra::record_insert(
        state.manager(),
        &history.store,
        &handle_id,
        &connection_id,
        &keyspace,
        &table,
        rows,
        source,
        limits,
    )
    .await
}

/// Cassandra: update one row's columns and record what it changed.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn history_cassandra_update(
    state: State<'_, ConnectionsState>,
    history: State<'_, HistoryState>,
    handle_id: ConnectionHandleId,
    connection_id: String,
    keyspace: String,
    table: String,
    updates: Vec<super::cassandra::RowUpdate>,
    source: Source,
    limits: Limits,
) -> Result<Option<String>, AppError> {
    state
        .manager()
        .ensure_writable(&handle_id, "update rows")
        .await?;
    super::cassandra::record_update(
        state.manager(),
        &history.store,
        &handle_id,
        &connection_id,
        &keyspace,
        &table,
        updates,
        source,
        limits,
    )
    .await
}

/// Cassandra: delete rows by full primary key and record each one removed.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn history_cassandra_delete(
    state: State<'_, ConnectionsState>,
    history: State<'_, HistoryState>,
    handle_id: ConnectionHandleId,
    connection_id: String,
    keyspace: String,
    table: String,
    keys: Vec<serde_json::Map<String, Value>>,
    source: Source,
    limits: Limits,
) -> Result<Option<String>, AppError> {
    state
        .manager()
        .ensure_writable(&handle_id, "delete rows")
        .await?;
    super::cassandra::record_delete(
        state.manager(),
        &history.store,
        &handle_id,
        &connection_id,
        &keyspace,
        &table,
        keys,
        source,
        limits,
    )
    .await
}

/// Redis: run one key-viewer edit and record what it did to each key.
#[tauri::command]
pub async fn history_redis_edit(
    state: State<'_, ConnectionsState>,
    history: State<'_, HistoryState>,
    handle_id: ConnectionHandleId,
    connection_id: String,
    db: u8,
    edit: super::redis::KvEdit,
    limits: Limits,
) -> Result<super::redis::KvEditOutcome, AppError> {
    state
        .manager()
        .ensure_writable(&handle_id, "edit keys")
        .await?;
    super::redis::record_edit(
        state.manager(),
        &history.store,
        &handle_id,
        &connection_id,
        db,
        edit,
        limits,
    )
    .await
}

/// Typesense: upsert documents and record what each replaced.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn history_typesense_upsert(
    state: State<'_, ConnectionsState>,
    history: State<'_, HistoryState>,
    handle_id: ConnectionHandleId,
    connection_id: String,
    collection: String,
    docs: Vec<Value>,
    source: Source,
    limits: Limits,
) -> Result<Option<String>, AppError> {
    state
        .manager()
        .ensure_writable(&handle_id, "write documents")
        .await?;
    super::typesense::record_upsert(
        state.manager(),
        &history.store,
        &handle_id,
        &connection_id,
        &collection,
        docs,
        source,
        limits,
    )
    .await
}

/// Typesense: delete documents by id and record each one removed.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn history_typesense_delete(
    state: State<'_, ConnectionsState>,
    history: State<'_, HistoryState>,
    handle_id: ConnectionHandleId,
    connection_id: String,
    collection: String,
    ids: Vec<String>,
    source: Source,
    limits: Limits,
) -> Result<Option<String>, AppError> {
    state
        .manager()
        .ensure_writable(&handle_id, "delete documents")
        .await?;
    super::typesense::record_delete(
        state.manager(),
        &history.store,
        &handle_id,
        &connection_id,
        &collection,
        ids,
        source,
        limits,
    )
    .await
}

/// Elasticsearch: save documents and record what each replaced.
#[tauri::command]
pub async fn history_elasticsearch_save(
    state: State<'_, ConnectionsState>,
    history: State<'_, HistoryState>,
    handle_id: ConnectionHandleId,
    connection_id: String,
    docs: Vec<crate::features::index_store::application::DocSave>,
    source: Source,
    limits: Limits,
) -> Result<super::elasticsearch::Saved, AppError> {
    state
        .manager()
        .ensure_writable(&handle_id, "write documents")
        .await?;
    super::elasticsearch::record_save(
        state.manager(),
        &history.store,
        &handle_id,
        &connection_id,
        docs,
        source,
        limits,
    )
    .await
}

/// Elasticsearch: delete documents and record them as one entry.
#[tauri::command]
pub async fn history_elasticsearch_delete(
    state: State<'_, ConnectionsState>,
    history: State<'_, HistoryState>,
    handle_id: ConnectionHandleId,
    connection_id: String,
    docs: Vec<crate::shared::index_store::DocRef>,
    limits: Limits,
) -> Result<super::elasticsearch::Deleted, AppError> {
    state
        .manager()
        .ensure_writable(&handle_id, "delete documents")
        .await?;
    super::elasticsearch::record_delete(
        state.manager(),
        &history.store,
        &handle_id,
        &connection_id,
        docs,
        limits,
    )
    .await
}

/// Consul: run one key-value action and record what it changed.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn history_consul_edit(
    state: State<'_, ConnectionsState>,
    history: State<'_, HistoryState>,
    handle_id: ConnectionHandleId,
    connection_id: String,
    dc: Option<String>,
    edit: super::consul::ConsulEdit,
    limits: Limits,
) -> Result<super::consul::ConsulEditOutcome, AppError> {
    state
        .manager()
        .ensure_writable(&handle_id, "write keys")
        .await?;
    super::consul::record_edit(
        state.manager(),
        &history.store,
        &handle_id,
        &connection_id,
        dc,
        edit,
        limits,
    )
    .await
}

/// Consul: the values ByteTable replaced for one key, newest first.
#[tauri::command]
pub async fn history_consul_earlier(
    history: State<'_, HistoryState>,
    connection_id: String,
    dc: String,
    key: String,
) -> Result<Vec<super::consul::Earlier>, AppError> {
    super::consul::earlier(&history.store, &connection_id, &dc, &key)
}
