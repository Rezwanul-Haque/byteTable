//! Service-registry port family (Consul).
//!
//! Consul is neither a table store nor a search index: it is a **key-value
//! store** beside a **service catalog** (services, nodes, health checks, mesh
//! intentions, sessions, ACL), reached over an HTTP API. Bending it into the
//! key-value family would be wrong in both directions — Redis has typed values,
//! TTLs and a command language Consul lacks, and Consul has datacenters,
//! check-and-set indexes and transactions Redis lacks — so it gets its own
//! narrow port family, the same call the search family made for Typesense.
//!
//! # Wire shape
//!
//! All DTOs are camelCase on the wire (matching `src/features/browse/consul`).
//! Consul's own PascalCase payloads are read by `engines::consul::reader` and
//! mapped onto these.
//!
//! # Datacenters
//!
//! Every read and write takes an optional datacenter. `None` means the agent's
//! own; a name is sent as `?dc=<name>`, which Consul forwards over the WAN.
//! Keys are not shared between datacenters.
//!
//! # Values are bytes
//!
//! Consul stores bytes. ByteTable edits text, so a [`KvEntry`] carries the
//! value as UTF-8 text plus a `binary` flag for the values that are not text;
//! those are shown as "binary" and never rewritten from an editor. The raw
//! base64 Consul returned stays available for export ([`KvEntry::raw`]).
//!
//! # The token never leaves the adapter
//!
//! The ACL token is attached per request inside `engines::consul::http`. It is
//! never on a DTO. ACL **tokens listed from the server** are a separate matter:
//! [`AclToken`] carries the accessor id and never the secret id.

use std::collections::BTreeMap;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};

use crate::shared::engine::EngineInfo;
use crate::shared::error::AppError;
pub use crate::shared::search::{HttpConsoleRequest, HttpConsoleResponse};

/// Consul refuses a value larger than this (512 KB).
pub const KV_VALUE_LIMIT: usize = 512 * 1024;

/// Consul refuses a transaction with more operations than this.
pub const TXN_LIMIT: usize = 64;

// ---------------------------------------------------------------------------
// Agent
// ---------------------------------------------------------------------------

/// What `GET /v1/agent/self` says about the agent this connection dialled.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentInfo {
    /// The agent's own datacenter — what a `None` datacenter means.
    pub datacenter: String,
    pub node_name: String,
    pub version: String,
    /// Whether the agent is a server (as opposed to a client agent).
    pub server: bool,
    /// The user-facing base URL (`http://host:8500`). Carries no token.
    pub base_url: String,
}

// ---------------------------------------------------------------------------
// Key-value
// ---------------------------------------------------------------------------

/// One key as Consul stores it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KvEntry {
    pub key: String,
    /// The value as text. Empty when `binary`.
    pub value: String,
    /// The bytes are not valid UTF-8, so `value` is empty and the key is
    /// read-only in the editor.
    pub binary: bool,
    /// Size of the value in bytes.
    pub size: u64,
    pub flags: u64,
    pub create_index: u64,
    pub modify_index: u64,
    /// Non-zero once a session has ever acquired the key as a lock.
    pub lock_index: u64,
    /// The session holding the key as a lock right now, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session: Option<String>,
    /// The value exactly as Consul returned it (base64). Not sent to the
    /// renderer: export reads it so a binary value survives a round trip.
    #[serde(skip)]
    pub raw: String,
}

/// One row of `consul kv export`: `{ key, flags, value: base64 }`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KvExportRow {
    pub key: String,
    pub flags: u64,
    pub value: String,
}

/// One operation of a KV transaction (`PUT /v1/txn`). All of a transaction's
/// operations apply, or none does.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KvTxnOp {
    /// Write the key whatever it holds.
    Set {
        key: String,
        value: Vec<u8>,
        flags: u64,
    },
    /// Write the key only while its `ModifyIndex` is `index`. Index 0 means
    /// "only if the key does not exist".
    Cas {
        key: String,
        value: Vec<u8>,
        flags: u64,
        index: u64,
    },
    /// Delete the key whatever it holds.
    Delete { key: String },
    /// Delete the key only while its `ModifyIndex` is `index`.
    DeleteCas { key: String, index: u64 },
}

impl KvTxnOp {
    pub fn key(&self) -> &str {
        match self {
            Self::Set { key, .. }
            | Self::Cas { key, .. }
            | Self::Delete { key }
            | Self::DeleteCas { key, .. } => key,
        }
    }
}

/// How a transaction ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TxnOutcome {
    Applied,
    /// Consul rolled the whole transaction back; these are its reasons.
    Refused(Vec<String>),
}

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------

/// `passing` / `warning` / `critical`, as Consul spells them. Anything else
/// (`maintenance`) is reported as `critical`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CheckStatus {
    Passing,
    Warning,
    Critical,
}

impl CheckStatus {
    pub fn parse(s: &str) -> Self {
        match s {
            "passing" => Self::Passing,
            "warning" => Self::Warning,
            _ => Self::Critical,
        }
    }

    /// The worse of two statuses.
    pub fn worst(self, other: Self) -> Self {
        self.max(other)
    }
}

/// One registered service (`GET /v1/catalog/services`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceSummary {
    pub name: String,
    pub tags: Vec<String>,
}

/// One health check (`GET /v1/health/state/any`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HealthCheck {
    pub id: String,
    pub node: String,
    pub name: String,
    pub status: CheckStatus,
    pub output: String,
    pub notes: String,
    /// Empty for a node-level check (serf health).
    pub service_id: String,
    pub service_name: String,
    /// `http` / `tcp` / `ttl` / `grpc` / …; empty when Consul does not say.
    pub check_type: String,
    pub interval: String,
}

/// One instance of a service (`GET /v1/health/service/<name>`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceInstance {
    pub id: String,
    pub service: String,
    pub node: String,
    pub address: String,
    pub port: u16,
    pub tags: Vec<String>,
    /// The worst status among this instance's checks (node checks included).
    pub status: CheckStatus,
    /// `connect-proxy`, `mesh-gateway`, … or empty for an ordinary service.
    pub kind: String,
    pub checks: Vec<HealthCheck>,
}

/// One node of the catalog, with what the gossip pool says about it when the
/// agent can tell (`GET /v1/catalog/nodes` + `GET /v1/agent/members`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeInfo {
    pub id: String,
    pub name: String,
    pub address: String,
    pub datacenter: String,
    pub meta: BTreeMap<String, String>,
    /// `alive` / `leaving` / `left` / `failed`. `None` when the members list
    /// could not be read or does not cover this datacenter.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub member_status: Option<String>,
    /// `server` or `client`, from the member's tags.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    /// The agent's Consul version, from the member's tags.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
}

/// One Raft peer (`GET /v1/operator/raft/configuration`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RaftPeer {
    pub node: String,
    pub address: String,
    pub leader: bool,
    pub voter: bool,
}

/// One mesh intention (`GET /v1/connect/intentions`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Intention {
    pub source: String,
    pub destination: String,
    /// `allow` or `deny`. `None` for an L7 intention, which decides per
    /// request by HTTP permissions rather than with one action.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action: Option<String>,
    pub precedence: u64,
    pub description: String,
}

/// One session (`GET /v1/session/list`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionInfo {
    pub id: String,
    pub name: String,
    pub node: String,
    pub ttl: String,
    /// `release` or `delete`: what happens to its locks when it ends.
    pub behavior: String,
    pub checks: Vec<String>,
}

/// One ACL token (`GET /v1/acl/tokens`). Never carries the secret id.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AclToken {
    pub accessor_id: String,
    pub description: String,
    pub policies: Vec<String>,
    pub local: bool,
    pub create_time: String,
}

/// One ACL policy. `rules` is filled only by [`RegistryReader::acl_policy`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AclPolicy {
    pub id: String,
    pub name: String,
    pub description: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rules: Option<String>,
}

// ---------------------------------------------------------------------------
// Port traits
// ---------------------------------------------------------------------------

/// Read side of a registry connection.
#[async_trait]
pub trait RegistryReader: Send + Sync {
    /// `GET /v1/catalog/datacenters` — every datacenter this agent knows.
    async fn datacenters(&self) -> Result<Vec<String>, AppError>;

    /// `GET /v1/kv/<prefix>?keys` — every key name under a prefix, names only.
    /// An empty store is an empty list, not an error.
    async fn kv_keys(&self, dc: Option<&str>, prefix: &str) -> Result<Vec<String>, AppError>;

    /// `GET /v1/kv/<key>` — one key, or `None` when it does not exist.
    async fn kv_get(&self, dc: Option<&str>, key: &str) -> Result<Option<KvEntry>, AppError>;

    /// `GET /v1/kv/<prefix>?recurse` — every key under a prefix, with values.
    async fn kv_recurse(&self, dc: Option<&str>, prefix: &str) -> Result<Vec<KvEntry>, AppError>;

    /// Whether the token may write `key`. `true` when the server cannot say
    /// (ACLs off, or an agent too old to answer): the write itself is then the
    /// test.
    async fn kv_can_write(&self, dc: Option<&str>, key: &str) -> Result<bool, AppError>;

    /// `GET /v1/catalog/services`.
    async fn services(&self, dc: Option<&str>) -> Result<Vec<ServiceSummary>, AppError>;

    /// `GET /v1/health/service/<name>` — a service's instances and their checks.
    async fn service_instances(
        &self,
        dc: Option<&str>,
        name: &str,
    ) -> Result<Vec<ServiceInstance>, AppError>;

    /// `GET /v1/health/state/any` — every check in the datacenter.
    async fn checks(&self, dc: Option<&str>) -> Result<Vec<HealthCheck>, AppError>;

    /// `GET /v1/catalog/nodes`, joined with the gossip members when readable.
    async fn nodes(&self, dc: Option<&str>) -> Result<Vec<NodeInfo>, AppError>;

    /// `GET /v1/operator/raft/configuration`. Needs `operator:read`.
    async fn raft_peers(&self, dc: Option<&str>) -> Result<Vec<RaftPeer>, AppError>;

    /// `GET /v1/connect/intentions`.
    async fn intentions(&self, dc: Option<&str>) -> Result<Vec<Intention>, AppError>;

    /// `GET /v1/session/list`.
    async fn sessions(&self, dc: Option<&str>) -> Result<Vec<SessionInfo>, AppError>;

    /// `GET /v1/acl/tokens`. Needs `acl:read`.
    async fn acl_tokens(&self, dc: Option<&str>) -> Result<Vec<AclToken>, AppError>;

    /// `GET /v1/acl/policies`. Needs `acl:read`.
    async fn acl_policies(&self, dc: Option<&str>) -> Result<Vec<AclPolicy>, AppError>;

    /// `GET /v1/acl/policy/<id>` — one policy with its rules.
    async fn acl_policy(&self, dc: Option<&str>, id: &str) -> Result<AclPolicy, AppError>;

    /// Send one raw request (the HTTP API console). Failures come back as the
    /// status and body Consul sent, not as an [`AppError`].
    async fn raw_http(&self, request: HttpConsoleRequest) -> Result<HttpConsoleResponse, AppError>;
}

/// Write side of a registry connection: the key-value store only. Services,
/// intentions and ACL are read-only in ByteTable.
#[async_trait]
pub trait RegistryWriter: Send + Sync {
    /// `PUT /v1/kv/<key>`, with `?cas=<index>` when `cas` is given. `Ok(false)`
    /// means Consul refused the check-and-set: nothing was written.
    async fn kv_put(
        &self,
        dc: Option<&str>,
        key: &str,
        value: &[u8],
        flags: u64,
        cas: Option<u64>,
    ) -> Result<bool, AppError>;

    /// `DELETE /v1/kv/<key>`, with `?cas=<index>` when given. `Ok(false)` means
    /// the check-and-set was refused.
    async fn kv_delete(
        &self,
        dc: Option<&str>,
        key: &str,
        cas: Option<u64>,
    ) -> Result<bool, AppError>;

    /// `DELETE /v1/kv/<prefix>?recurse` — every key under a prefix.
    async fn kv_delete_tree(&self, dc: Option<&str>, prefix: &str) -> Result<(), AppError>;

    /// `PUT /v1/txn` — at most [`TXN_LIMIT`] operations, all or none.
    async fn kv_txn(&self, dc: Option<&str>, ops: &[KvTxnOp]) -> Result<TxnOutcome, AppError>;
}

/// A live Consul connection: the read and write ports plus the shared
/// [`EngineInfo`] accessor and the connect-time [`AgentInfo`]. The
/// [`crate::shared::engine::OpenConnection`] `Registry` arm holds an
/// `Arc<dyn RegistryConnection>`.
#[async_trait]
pub trait RegistryConnection: RegistryReader + RegistryWriter {
    /// Engine + version of this connection (`Consul 1.20.6`).
    fn engine_info(&self) -> EngineInfo;

    /// What the connect-time probe learned about the agent.
    fn agent(&self) -> AgentInfo;

    /// Release transport resources. `reqwest::Client` is `Drop`-managed, so
    /// this is a no-op, but the manager calls it for symmetry.
    async fn close(&self) -> Result<(), AppError>;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_worst_status_wins() {
        use CheckStatus::*;
        assert_eq!(Passing.worst(Warning), Warning);
        assert_eq!(Critical.worst(Warning), Critical);
        assert_eq!(Passing.worst(Passing), Passing);
    }

    #[test]
    fn an_unknown_status_reads_as_critical() {
        assert_eq!(CheckStatus::parse("maintenance"), CheckStatus::Critical);
        assert_eq!(CheckStatus::parse("passing"), CheckStatus::Passing);
    }

    #[test]
    fn an_entry_never_sends_its_raw_bytes_to_the_renderer() {
        let entry = KvEntry {
            key: "app/a".into(),
            value: "hello".into(),
            binary: false,
            size: 5,
            flags: 0,
            create_index: 1,
            modify_index: 2,
            lock_index: 0,
            session: None,
            raw: "aGVsbG8=".into(),
        };
        let json = serde_json::to_value(&entry).expect("serialize");
        assert!(json.get("raw").is_none());
        assert_eq!(json["modifyIndex"], 2);
    }

    #[test]
    fn a_token_dto_has_no_secret_field() {
        let token = AclToken {
            accessor_id: "a".into(),
            description: "d".into(),
            policies: vec![],
            local: false,
            create_time: String::new(),
        };
        let json = serde_json::to_string(&token).expect("serialize");
        assert!(!json.to_lowercase().contains("secret"));
    }
}
