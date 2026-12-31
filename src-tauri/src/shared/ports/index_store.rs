//! Index-store port family (Elasticsearch).
//!
//! Elasticsearch keeps JSON documents in **indices**, groups indices behind
//! **aliases** and **data streams**, and spreads each index over **shards** on
//! the nodes of a cluster. Typesense's family ([`crate::shared::search`]) is a
//! search playground over typed collections with curation and scoped keys; it
//! has no aliases that write, no data streams, no replicas to place and no
//! query language to build. So this is its own narrow family.
//!
//! # Wire shape
//!
//! All DTOs are camelCase on the wire (matching
//! `src/features/browse/elasticsearch`). Documents and query bodies are JSON and
//! pass through unchanged. Everything else is read field by field.
//!
//! # Errors
//!
//! A refusal carries Elasticsearch's own words as `<type>: <reason>` (see
//! `engines::elasticsearch::error`). A missing privilege is
//! [`AppError::Unsupported`], so the renderer can turn that action off.
//!
//! # The secret never leaves the adapter
//!
//! The API key or password is attached per request inside
//! `engines::elasticsearch::http`. It is never on a DTO.

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::shared::engine::EngineInfo;
use crate::shared::error::AppError;
pub use crate::shared::search::{HttpConsoleRequest, HttpConsoleResponse};

// ---------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------

/// Whether a name belongs to Elasticsearch itself or a tool built on it
/// (`.kibana_8.15.1_001`, `.security-7`). The backing indices of an ordinary
/// data stream start with a dot too, and are not system indices.
pub fn is_system_name(name: &str) -> bool {
    match name.strip_prefix(".ds-") {
        Some(stream) => stream.starts_with('.'),
        None => name.starts_with('.'),
    }
}

// ---------------------------------------------------------------------------
// Overview
// ---------------------------------------------------------------------------

/// What `GET /` said when the connection opened.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClusterInfo {
    pub name: String,
    pub version: String,
    pub lucene: String,
    /// The user-facing base URL (`https://host:9200`). Carries no secret.
    pub base_url: String,
}

/// `GET /_cluster/health`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClusterHealth {
    /// `green`, `yellow` or `red`.
    pub status: String,
    pub nodes: u64,
    pub data_nodes: u64,
    pub active_primary_shards: u64,
    pub active_shards: u64,
    pub unassigned_shards: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexInfo {
    pub name: String,
    /// `false` for a closed index: its data is on disk but not served.
    pub open: bool,
    /// `None` when the sign-in may not read index statistics.
    pub health: Option<String>,
    pub docs: Option<u64>,
    /// Size on disk of every copy.
    pub bytes: Option<u64>,
    pub primaries: Option<u32>,
    pub replicas: Option<u32>,
    /// Milliseconds since the epoch.
    pub created: Option<i64>,
    pub hidden: bool,
    pub system: bool,
    /// The data stream this is a backing index of.
    pub stream: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamInfo {
    pub name: String,
    /// The field every document must have, `@timestamp` as a rule.
    pub timestamp: String,
    /// Backing indices, oldest first. The last one takes new documents.
    pub indices: Vec<String>,
    pub template: Option<String>,
    /// The index lifecycle policy.
    pub policy: Option<String>,
    /// How long documents are kept, when the stream itself says so.
    pub retention: Option<String>,
    pub hidden: bool,
    pub system: bool,
}

/// One place an alias points at.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AliasTarget {
    /// An index, or a data stream.
    pub name: String,
    /// Documents written through the alias land here.
    pub write: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AliasInfo {
    pub name: String,
    pub targets: Vec<AliasTarget>,
}

/// Everything the sidebar and the home tab list.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Overview {
    pub cluster: ClusterInfo,
    /// `None` when the sign-in may not read cluster health.
    pub health: Option<ClusterHealth>,
    pub indices: Vec<IndexInfo>,
    pub streams: Vec<StreamInfo>,
    pub aliases: Vec<AliasInfo>,
}

// ---------------------------------------------------------------------------
// Mapping
// ---------------------------------------------------------------------------

/// One field of a mapping, flattened to its dotted path.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldInfo {
    pub path: String,
    /// Elasticsearch's own type name.
    #[serde(rename = "type")]
    pub ty: String,
    /// The field has an exact copy at `<path>.keyword`.
    pub keyword: bool,
    /// Text fields only.
    pub analyzer: Option<String>,
    /// The nested list this field is inside.
    pub nested: Option<String>,
    /// The field holds objects, not a value.
    pub group: bool,
    /// The field can be sorted on, itself or through its keyword copy.
    pub sortable: bool,
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Hit {
    pub index: String,
    pub id: String,
    pub routing: Option<String>,
    pub version: Option<u64>,
    pub seq_no: Option<i64>,
    pub primary_term: Option<i64>,
    pub score: Option<f64>,
    pub source: Value,
}

/// A search that went through. `failure` is set when some shards could not
/// answer, so the hits are not all there is.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchPage {
    pub hits: Vec<Hit>,
    pub total: u64,
    /// `total` is a lower bound.
    pub at_least: bool,
    pub took_ms: u64,
    pub failure: Option<ShardFailure>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShardFailure {
    pub failed: u64,
    pub total: u64,
    /// `<type>: <reason>` of the first one.
    pub reason: String,
}

/// The earliest and latest value of a date field, in epoch milliseconds.
/// `None` when no matching document has one.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimeBounds {
    pub from: i64,
    pub to: i64,
}

/// One bar of the time chart.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimeBucket {
    /// Start of the slice, epoch milliseconds.
    pub t: i64,
    pub count: u64,
}

// ---------------------------------------------------------------------------
// Shards, nodes, templates, settings
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShardInfo {
    pub index: String,
    pub shard: u32,
    pub primary: bool,
    /// `STARTED`, `UNASSIGNED`, `INITIALIZING`, `RELOCATING`.
    pub state: String,
    pub docs: Option<u64>,
    pub bytes: Option<u64>,
    pub node: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShardMap {
    pub shards: Vec<ShardInfo>,
    /// Why the first unassigned shard has no node, from the allocation explain
    /// API. `None` when every shard has one, or when it may not be asked.
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeInfo {
    pub name: String,
    pub ip: String,
    pub roles: Vec<String>,
    pub master: bool,
    pub heap_percent: Option<u32>,
    pub disk_percent: Option<u32>,
    pub cpu_percent: Option<u32>,
    pub uptime: String,
    pub shards: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TemplateInfo {
    pub name: String,
    pub patterns: Vec<String>,
    pub data_stream: bool,
    pub priority: Option<i64>,
    pub policy: Option<String>,
    /// Shipped with Elasticsearch or a tool, not made by the user.
    pub managed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexSettings {
    pub replicas: u32,
    /// `1s` when the index does not set one; `-1` is off.
    pub refresh_interval: String,
    /// `index.blocks.write`.
    pub read_only: bool,
}

/// The settings to change. What is absent stays.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SettingsPatch {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replicas: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refresh_interval: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub read_only: Option<bool>,
}

// ---------------------------------------------------------------------------
// Documents
// ---------------------------------------------------------------------------

/// The version a document was read at. A write that carries one is refused when
/// someone else has written the document since.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Guard {
    pub seq_no: i64,
    pub primary_term: i64,
}

/// One whole document to write.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocWrite {
    /// An index, a data stream, or an alias with a write index.
    pub index: String,
    /// Absent: Elasticsearch makes one.
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub routing: Option<String>,
    pub source: Value,
    /// Present: replace the document as it was at this version. Absent: add a
    /// new one, and refuse an id that is taken.
    #[serde(default)]
    pub guard: Option<Guard>,
}

/// A document to delete.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocRef {
    pub index: String,
    pub id: String,
    #[serde(default)]
    pub routing: Option<String>,
    #[serde(default)]
    pub guard: Option<Guard>,
}

/// Where a write landed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Written {
    /// The concrete index, also when an alias or a data stream was named.
    pub index: String,
    pub id: String,
    pub version: u64,
    pub created: bool,
}

// ---------------------------------------------------------------------------
// Port traits
// ---------------------------------------------------------------------------

#[async_trait]
pub trait IndexReader: Send + Sync {
    async fn overview(&self) -> Result<Overview, AppError>;

    /// The fields of a name. For an alias or a data stream, the fields of every
    /// index behind it, each listed once.
    async fn fields(&self, name: &str) -> Result<Vec<FieldInfo>, AppError>;

    /// `POST /<name>/_search` with `body` unchanged. `skip_closed` leaves out
    /// closed indices behind an alias instead of failing on them.
    async fn search(
        &self,
        name: &str,
        body: Value,
        skip_closed: bool,
    ) -> Result<SearchPage, AppError>;

    async fn time_bounds(
        &self,
        name: &str,
        query: Option<Value>,
        field: &str,
        skip_closed: bool,
    ) -> Result<Option<TimeBounds>, AppError>;

    /// Matches per slice of time. `interval` is a fixed interval (`1h`, `7d`).
    async fn histogram(
        &self,
        name: &str,
        query: Option<Value>,
        field: &str,
        interval: &str,
        skip_closed: bool,
    ) -> Result<Vec<TimeBucket>, AppError>;

    /// One document as it is now, not as of the last refresh.
    async fn document(
        &self,
        index: &str,
        id: &str,
        routing: Option<&str>,
    ) -> Result<Option<Hit>, AppError>;

    async fn shards(&self, name: &str) -> Result<ShardMap, AppError>;
    async fn nodes(&self) -> Result<Vec<NodeInfo>, AppError>;
    async fn templates(&self) -> Result<Vec<TemplateInfo>, AppError>;
    async fn settings(&self, index: &str) -> Result<IndexSettings, AppError>;
}

#[async_trait]
pub trait IndexWriter: Send + Sync {
    async fn write_document(&self, doc: &DocWrite) -> Result<Written, AppError>;
    async fn delete_document(&self, doc: &DocRef) -> Result<(), AppError>;

    async fn create_index(&self, name: &str, primaries: u32, replicas: u32)
        -> Result<(), AppError>;
    async fn delete_index(&self, name: &str) -> Result<(), AppError>;
    async fn delete_stream(&self, name: &str) -> Result<(), AppError>;
    async fn set_open(&self, index: &str, open: bool) -> Result<(), AppError>;
    async fn put_settings(&self, index: &str, patch: &SettingsPatch) -> Result<(), AppError>;
    /// Add fields. `properties` is the body of a mapping's `properties`.
    async fn put_fields(&self, index: &str, properties: Value) -> Result<(), AppError>;
    async fn set_alias(&self, index: &str, alias: &str, on: bool) -> Result<(), AppError>;

    /// Send one raw request and hand back what Elasticsearch answered.
    async fn raw(&self, request: HttpConsoleRequest) -> Result<HttpConsoleResponse, AppError>;
}

/// A live Elasticsearch connection.
#[async_trait]
pub trait IndexStoreConnection: IndexReader + IndexWriter {
    fn engine_info(&self) -> EngineInfo;
    fn cluster(&self) -> ClusterInfo;
    async fn close(&self) -> Result<(), AppError>;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_dot_name_is_a_system_index_unless_a_data_stream_wrote_it() {
        assert!(is_system_name(".kibana_8.15.1_001"));
        assert!(is_system_name(".security-7"));
        assert!(is_system_name(".ds-.kibana-event-log-2026.09.01-000001"));
        assert!(!is_system_name(".ds-logs-byteshop-api-2026.09.25-000001"));
        assert!(!is_system_name("orders"));
    }

    #[test]
    fn a_settings_patch_only_carries_what_changes() {
        let patch = SettingsPatch {
            replicas: Some(2),
            ..SettingsPatch::default()
        };
        assert_eq!(
            serde_json::to_value(&patch).unwrap(),
            serde_json::json!({ "replicas": 2 })
        );
    }

    #[test]
    fn a_field_uses_elasticsearchs_word_for_its_type() {
        let field = FieldInfo {
            path: "a.b".into(),
            ty: "keyword".into(),
            keyword: false,
            analyzer: None,
            nested: None,
            group: false,
            sortable: true,
        };
        assert_eq!(serde_json::to_value(&field).unwrap()["type"], "keyword");
    }
}
