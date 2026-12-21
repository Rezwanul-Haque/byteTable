//! Tauri command handlers for the registry slice. Deserialize → use-case →
//! serialize; no logic lives here. Each command reads the connections feature's
//! `ConnectionsState` for the open-handle manager and resolves the Consul
//! connection via `ConnectionManager::get_registry`.
//!
//! All commands are `async fn` per the async-commands rule — they drive real
//! HTTP work against the Consul agent.
//!
//! Wire: camelCase args (matching `src/features/browse/consul/api.ts`). Every
//! command takes an optional `dc`; absent means the agent's own datacenter.
//!
//! Naming: the commands are prefixed `consul_` (the engine the user
//! recognises), while the slice is named for the family — the same split the
//! `typesense` commands / `search` slice already use.
//!
//! Every command that writes checks the workspace is not read-only first.

use tauri::State;

use crate::features::connections::application::ConnectionHandleId;
use crate::features::connections::commands::ConnectionsState;
use crate::shared::error::AppError;
use crate::shared::registry::{
    AclPolicy, AclToken, AgentInfo, HealthCheck, HttpConsoleRequest, HttpConsoleResponse,
    Intention, KvEntry, NodeInfo, RaftPeer, ServiceInstance, ServiceSummary, SessionInfo,
};

use super::application::{self, ExportResult, ImportItem, LockHolder, PutOutcome, SearchResult};

#[tauri::command]
pub async fn consul_agent(
    state: State<'_, ConnectionsState>,
    handle_id: ConnectionHandleId,
) -> Result<AgentInfo, AppError> {
    let scope = application::scope(state.manager(), &handle_id, None).await?;
    Ok(application::agent(&scope))
}

#[tauri::command]
pub async fn consul_datacenters(
    state: State<'_, ConnectionsState>,
    handle_id: ConnectionHandleId,
) -> Result<Vec<String>, AppError> {
    let scope = application::scope(state.manager(), &handle_id, None).await?;
    application::datacenters(&scope).await
}

#[tauri::command]
pub async fn consul_kv_keys(
    state: State<'_, ConnectionsState>,
    handle_id: ConnectionHandleId,
    dc: Option<String>,
) -> Result<Vec<String>, AppError> {
    let scope = application::scope(state.manager(), &handle_id, dc).await?;
    application::kv_keys(&scope).await
}

#[tauri::command]
pub async fn consul_kv_get(
    state: State<'_, ConnectionsState>,
    handle_id: ConnectionHandleId,
    dc: Option<String>,
    key: String,
) -> Result<Option<KvEntry>, AppError> {
    let scope = application::scope(state.manager(), &handle_id, dc).await?;
    application::kv_get(&scope, &key).await
}

#[tauri::command]
pub async fn consul_kv_values(
    state: State<'_, ConnectionsState>,
    handle_id: ConnectionHandleId,
    dc: Option<String>,
    keys: Vec<String>,
) -> Result<Vec<KvEntry>, AppError> {
    let scope = application::scope(state.manager(), &handle_id, dc).await?;
    application::kv_values(&scope, keys).await
}

#[tauri::command]
pub async fn consul_kv_search(
    state: State<'_, ConnectionsState>,
    handle_id: ConnectionHandleId,
    dc: Option<String>,
    text: String,
) -> Result<SearchResult, AppError> {
    let scope = application::scope(state.manager(), &handle_id, dc).await?;
    application::kv_search(&scope, &text).await
}

#[tauri::command]
pub async fn consul_kv_can_write(
    state: State<'_, ConnectionsState>,
    handle_id: ConnectionHandleId,
    dc: Option<String>,
    key: String,
) -> Result<bool, AppError> {
    let scope = application::scope(state.manager(), &handle_id, dc).await?;
    application::kv_can_write(&scope, &key).await
}

#[tauri::command]
pub async fn consul_kv_locks(
    state: State<'_, ConnectionsState>,
    handle_id: ConnectionHandleId,
    dc: Option<String>,
) -> Result<Vec<LockHolder>, AppError> {
    let scope = application::scope(state.manager(), &handle_id, dc).await?;
    application::kv_locks(&scope).await
}

#[tauri::command]
pub async fn consul_kv_export(
    state: State<'_, ConnectionsState>,
    handle_id: ConnectionHandleId,
    dc: Option<String>,
    prefix: String,
) -> Result<ExportResult, AppError> {
    let scope = application::scope(state.manager(), &handle_id, dc).await?;
    application::kv_export(&scope, &prefix).await
}

#[tauri::command]
pub async fn consul_services(
    state: State<'_, ConnectionsState>,
    handle_id: ConnectionHandleId,
    dc: Option<String>,
) -> Result<Vec<ServiceSummary>, AppError> {
    let scope = application::scope(state.manager(), &handle_id, dc).await?;
    application::services(&scope).await
}

#[tauri::command]
pub async fn consul_service(
    state: State<'_, ConnectionsState>,
    handle_id: ConnectionHandleId,
    dc: Option<String>,
    name: String,
) -> Result<Vec<ServiceInstance>, AppError> {
    let scope = application::scope(state.manager(), &handle_id, dc).await?;
    application::service_instances(&scope, &name).await
}

#[tauri::command]
pub async fn consul_checks(
    state: State<'_, ConnectionsState>,
    handle_id: ConnectionHandleId,
    dc: Option<String>,
) -> Result<Vec<HealthCheck>, AppError> {
    let scope = application::scope(state.manager(), &handle_id, dc).await?;
    application::checks(&scope).await
}

#[tauri::command]
pub async fn consul_nodes(
    state: State<'_, ConnectionsState>,
    handle_id: ConnectionHandleId,
    dc: Option<String>,
) -> Result<Vec<NodeInfo>, AppError> {
    let scope = application::scope(state.manager(), &handle_id, dc).await?;
    application::nodes(&scope).await
}

#[tauri::command]
pub async fn consul_raft_peers(
    state: State<'_, ConnectionsState>,
    handle_id: ConnectionHandleId,
    dc: Option<String>,
) -> Result<Vec<RaftPeer>, AppError> {
    let scope = application::scope(state.manager(), &handle_id, dc).await?;
    application::raft_peers(&scope).await
}

#[tauri::command]
pub async fn consul_intentions(
    state: State<'_, ConnectionsState>,
    handle_id: ConnectionHandleId,
    dc: Option<String>,
) -> Result<Vec<Intention>, AppError> {
    let scope = application::scope(state.manager(), &handle_id, dc).await?;
    application::intentions(&scope).await
}

#[tauri::command]
pub async fn consul_sessions(
    state: State<'_, ConnectionsState>,
    handle_id: ConnectionHandleId,
    dc: Option<String>,
) -> Result<Vec<SessionInfo>, AppError> {
    let scope = application::scope(state.manager(), &handle_id, dc).await?;
    application::sessions(&scope).await
}

#[tauri::command]
pub async fn consul_acl_tokens(
    state: State<'_, ConnectionsState>,
    handle_id: ConnectionHandleId,
    dc: Option<String>,
) -> Result<Vec<AclToken>, AppError> {
    let scope = application::scope(state.manager(), &handle_id, dc).await?;
    application::acl_tokens(&scope).await
}

#[tauri::command]
pub async fn consul_acl_policies(
    state: State<'_, ConnectionsState>,
    handle_id: ConnectionHandleId,
    dc: Option<String>,
) -> Result<Vec<AclPolicy>, AppError> {
    let scope = application::scope(state.manager(), &handle_id, dc).await?;
    application::acl_policies(&scope).await
}

#[tauri::command]
pub async fn consul_acl_policy(
    state: State<'_, ConnectionsState>,
    handle_id: ConnectionHandleId,
    dc: Option<String>,
    id: String,
) -> Result<AclPolicy, AppError> {
    let scope = application::scope(state.manager(), &handle_id, dc).await?;
    application::acl_policy(&scope, &id).await
}

/// Write a value without recording it. The renderer calls this only while the
/// change history is off for the connection; otherwise it goes through
/// `history_consul_edit`, which makes the same write and records it.
#[tauri::command]
pub async fn consul_kv_put(
    state: State<'_, ConnectionsState>,
    handle_id: ConnectionHandleId,
    dc: Option<String>,
    key: String,
    value: String,
    cas: Option<u64>,
) -> Result<PutOutcome, AppError> {
    state
        .manager()
        .ensure_writable(&handle_id, "write keys")
        .await?;
    let scope = application::scope(state.manager(), &handle_id, dc).await?;
    Ok(application::kv_put(&scope, &key, &value, cas).await?.0)
}

#[tauri::command]
pub async fn consul_kv_delete(
    state: State<'_, ConnectionsState>,
    handle_id: ConnectionHandleId,
    dc: Option<String>,
    key: String,
    recurse: bool,
) -> Result<usize, AppError> {
    state
        .manager()
        .ensure_writable(&handle_id, "delete keys")
        .await?;
    let scope = application::scope(state.manager(), &handle_id, dc).await?;
    Ok(application::kv_delete(&scope, &key, recurse).await?.0)
}

#[tauri::command]
pub async fn consul_kv_move(
    state: State<'_, ConnectionsState>,
    handle_id: ConnectionHandleId,
    dc: Option<String>,
    from: String,
    to: String,
    copy: bool,
) -> Result<KvEntry, AppError> {
    state
        .manager()
        .ensure_writable(&handle_id, "rename or duplicate keys")
        .await?;
    let scope = application::scope(state.manager(), &handle_id, dc).await?;
    Ok(application::kv_move(&scope, &from, &to, copy).await?.0)
}

#[tauri::command]
pub async fn consul_kv_import(
    state: State<'_, ConnectionsState>,
    handle_id: ConnectionHandleId,
    dc: Option<String>,
    items: Vec<ImportItem>,
) -> Result<usize, AppError> {
    state
        .manager()
        .ensure_writable(&handle_id, "import keys")
        .await?;
    let scope = application::scope(state.manager(), &handle_id, dc).await?;
    let (written, _, refused) = application::kv_import(&scope, items).await?;
    match refused {
        Some(why) => Err(why),
        None => Ok(written),
    }
}

#[tauri::command]
pub async fn consul_raw_http(
    state: State<'_, ConnectionsState>,
    handle_id: ConnectionHandleId,
    request: HttpConsoleRequest,
) -> Result<HttpConsoleResponse, AppError> {
    // The console sends arbitrary requests, so the method decides: GET/HEAD
    // read, everything else can change keys, sessions, ACL or the catalog.
    if state.manager().is_read_only(&handle_id).await
        && !crate::shared::readonly::http_method_is_read_only(&request.method)
    {
        return Err(crate::shared::readonly::read_only_error(
            "send a request that changes data",
        ));
    }
    application::raw_http(state.manager(), &handle_id, request).await
}
