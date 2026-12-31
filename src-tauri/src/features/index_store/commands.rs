//! Tauri command handlers for the index-store slice. Deserialize → use-case →
//! serialize; no logic lives here. Each reads the connections feature's
//! `ConnectionsState` and resolves the Elasticsearch connection via
//! `ConnectionManager::get_index_store`.
//!
//! Wire: camelCase args (matching `src/features/browse/elasticsearch/api.ts`).
//! `name` is an index, a data stream or an alias; `index` is one index.
//!
//! Every command that writes checks the workspace is not read-only first.

use serde_json::Value;
use tauri::State;

use crate::features::connections::application::ConnectionHandleId;
use crate::features::connections::commands::ConnectionsState;
use crate::shared::error::AppError;
use crate::shared::index_store::{
    DocRef, FieldInfo, HttpConsoleRequest, HttpConsoleResponse, IndexSettings, NodeInfo, Overview,
    SearchPage, SettingsPatch, ShardMap, TemplateInfo, TimeBounds, TimeBucket,
};

use super::application::{self, DeleteOutcome, DocSave, DocText, SaveOutcome};
use super::domain::request_is_read_only;

#[tauri::command]
pub async fn es_overview(
    state: State<'_, ConnectionsState>,
    handle_id: ConnectionHandleId,
) -> Result<Overview, AppError> {
    let conn = state.manager().get_index_store(&handle_id).await?;
    conn.overview().await
}

#[tauri::command]
pub async fn es_mapping(
    state: State<'_, ConnectionsState>,
    handle_id: ConnectionHandleId,
    name: String,
) -> Result<Vec<FieldInfo>, AppError> {
    let conn = state.manager().get_index_store(&handle_id).await?;
    conn.fields(&name).await
}

#[tauri::command]
pub async fn es_search(
    state: State<'_, ConnectionsState>,
    handle_id: ConnectionHandleId,
    name: String,
    body: Value,
    skip_closed: bool,
) -> Result<SearchPage, AppError> {
    let conn = state.manager().get_index_store(&handle_id).await?;
    conn.search(&name, body, skip_closed).await
}

#[tauri::command]
pub async fn es_time_bounds(
    state: State<'_, ConnectionsState>,
    handle_id: ConnectionHandleId,
    name: String,
    query: Option<Value>,
    field: String,
    skip_closed: bool,
) -> Result<Option<TimeBounds>, AppError> {
    let conn = state.manager().get_index_store(&handle_id).await?;
    conn.time_bounds(&name, query, &field, skip_closed).await
}

#[tauri::command]
pub async fn es_histogram(
    state: State<'_, ConnectionsState>,
    handle_id: ConnectionHandleId,
    name: String,
    query: Option<Value>,
    field: String,
    interval: String,
    skip_closed: bool,
) -> Result<Vec<TimeBucket>, AppError> {
    let conn = state.manager().get_index_store(&handle_id).await?;
    conn.histogram(&name, query, &field, &interval, skip_closed)
        .await
}

#[tauri::command]
pub async fn es_shards(
    state: State<'_, ConnectionsState>,
    handle_id: ConnectionHandleId,
    name: String,
) -> Result<ShardMap, AppError> {
    let conn = state.manager().get_index_store(&handle_id).await?;
    conn.shards(&name).await
}

#[tauri::command]
pub async fn es_nodes(
    state: State<'_, ConnectionsState>,
    handle_id: ConnectionHandleId,
) -> Result<Vec<NodeInfo>, AppError> {
    let conn = state.manager().get_index_store(&handle_id).await?;
    conn.nodes().await
}

#[tauri::command]
pub async fn es_templates(
    state: State<'_, ConnectionsState>,
    handle_id: ConnectionHandleId,
) -> Result<Vec<TemplateInfo>, AppError> {
    let conn = state.manager().get_index_store(&handle_id).await?;
    conn.templates().await
}

#[tauri::command]
pub async fn es_settings(
    state: State<'_, ConnectionsState>,
    handle_id: ConnectionHandleId,
    index: String,
) -> Result<IndexSettings, AppError> {
    let conn = state.manager().get_index_store(&handle_id).await?;
    conn.settings(&index).await
}

/// One document as text, as it is now.
#[tauri::command]
pub async fn es_document(
    state: State<'_, ConnectionsState>,
    handle_id: ConnectionHandleId,
    index: String,
    id: String,
    routing: Option<String>,
) -> Result<DocText, AppError> {
    let conn = state.manager().get_index_store(&handle_id).await?;
    application::document_text(conn.as_ref(), &index, &id, routing.as_deref()).await
}

/// Save documents without recording them. The renderer calls this only while
/// the change history is off for the connection; otherwise it goes through
/// `history_elasticsearch_save`, which makes the same writes and records them.
#[tauri::command]
pub async fn es_save_docs(
    state: State<'_, ConnectionsState>,
    handle_id: ConnectionHandleId,
    docs: Vec<DocSave>,
) -> Result<Vec<SaveOutcome>, AppError> {
    let manager = state.manager();
    manager
        .ensure_writable(&handle_id, "write documents")
        .await?;
    let conn = manager.get_index_store(&handle_id).await?;
    Ok(application::save_documents(conn.as_ref(), &docs).await)
}

/// Delete documents without recording them; see [`es_save_docs`].
#[tauri::command]
pub async fn es_delete_docs(
    state: State<'_, ConnectionsState>,
    handle_id: ConnectionHandleId,
    docs: Vec<DocRef>,
) -> Result<Vec<DeleteOutcome>, AppError> {
    let manager = state.manager();
    manager
        .ensure_writable(&handle_id, "delete documents")
        .await?;
    let conn = manager.get_index_store(&handle_id).await?;
    Ok(application::delete_documents(conn.as_ref(), &docs).await)
}

#[tauri::command]
pub async fn es_create_index(
    state: State<'_, ConnectionsState>,
    handle_id: ConnectionHandleId,
    name: String,
    primaries: u32,
    replicas: u32,
) -> Result<(), AppError> {
    let manager = state.manager();
    manager
        .ensure_writable(&handle_id, "create indices")
        .await?;
    let conn = manager.get_index_store(&handle_id).await?;
    conn.create_index(&name, primaries, replicas).await
}

#[tauri::command]
pub async fn es_delete_index(
    state: State<'_, ConnectionsState>,
    handle_id: ConnectionHandleId,
    name: String,
) -> Result<(), AppError> {
    let manager = state.manager();
    manager
        .ensure_writable(&handle_id, "delete indices")
        .await?;
    let conn = manager.get_index_store(&handle_id).await?;
    application::delete_index(conn.as_ref(), &name).await
}

#[tauri::command]
pub async fn es_delete_stream(
    state: State<'_, ConnectionsState>,
    handle_id: ConnectionHandleId,
    name: String,
) -> Result<(), AppError> {
    let manager = state.manager();
    manager
        .ensure_writable(&handle_id, "delete data streams")
        .await?;
    let conn = manager.get_index_store(&handle_id).await?;
    application::delete_stream(conn.as_ref(), &name).await
}

#[tauri::command]
pub async fn es_set_open(
    state: State<'_, ConnectionsState>,
    handle_id: ConnectionHandleId,
    index: String,
    open: bool,
) -> Result<(), AppError> {
    let manager = state.manager();
    manager
        .ensure_writable(&handle_id, "open or close indices")
        .await?;
    let conn = manager.get_index_store(&handle_id).await?;
    application::set_open(conn.as_ref(), &index, open).await
}

#[tauri::command]
pub async fn es_put_settings(
    state: State<'_, ConnectionsState>,
    handle_id: ConnectionHandleId,
    index: String,
    patch: SettingsPatch,
) -> Result<(), AppError> {
    let manager = state.manager();
    manager
        .ensure_writable(&handle_id, "change index settings")
        .await?;
    let conn = manager.get_index_store(&handle_id).await?;
    conn.put_settings(&index, &patch).await
}

#[tauri::command]
pub async fn es_put_fields(
    state: State<'_, ConnectionsState>,
    handle_id: ConnectionHandleId,
    index: String,
    properties: Value,
) -> Result<(), AppError> {
    let manager = state.manager();
    manager.ensure_writable(&handle_id, "add fields").await?;
    let conn = manager.get_index_store(&handle_id).await?;
    conn.put_fields(&index, properties).await
}

#[tauri::command]
pub async fn es_set_alias(
    state: State<'_, ConnectionsState>,
    handle_id: ConnectionHandleId,
    index: String,
    alias: String,
    on: bool,
) -> Result<(), AppError> {
    let manager = state.manager();
    manager
        .ensure_writable(&handle_id, "change aliases")
        .await?;
    let conn = manager.get_index_store(&handle_id).await?;
    conn.set_alias(&index, &alias, on).await
}

/// The REST console: one raw request.
#[tauri::command]
pub async fn es_request(
    state: State<'_, ConnectionsState>,
    handle_id: ConnectionHandleId,
    request: HttpConsoleRequest,
) -> Result<HttpConsoleResponse, AppError> {
    let manager = state.manager();
    if manager.is_read_only(&handle_id).await
        && !request_is_read_only(&request.method, &request.path)
    {
        return Err(crate::shared::readonly::read_only_error(
            "send a request that changes data",
        ));
    }
    manager
        .get_index_store(&handle_id)
        .await?
        .raw(request)
        .await
}
