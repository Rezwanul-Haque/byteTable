//! The assistant's view of each engine: which language it speaks, how its
//! structure becomes a [`SchemaSnapshot`], and how a sample of its rows is
//! read when the user turns rows on. One place per engine, behind one enum, so
//! the use-cases in `application` never branch on the engine themselves.
//!
//! Structure only, everywhere: names, types and keys. MongoDB has no declared
//! schema, so its fields come from `infer_schema` (the driver samples documents
//! locally; only paths and types go into the prompt). Redis has none either:
//! its "schema" is the shape of its key names, with every id-like segment
//! masked (see [`key_pattern`]) — and its values are never sent at all.
//! Consul is the same: its key-value paths become patterns, its services are
//! listed by name, and no value is ever read for the prompt.

use std::collections::BTreeMap;
use std::sync::Arc;

use futures_util::stream::{self, StreamExt};

use crate::features::connections::application::{ConnectionHandleId, ConnectionManager};
use crate::shared::engine::{Engine, EngineConnection, FetchRowsRequest, TableMeta};
use crate::shared::error::AppError;
use crate::shared::widecolumn::{ColumnKind, WideColumnConnection};

use super::domain::key_pattern;
use super::domain::prompt::{
    ColumnSnap, IndexSnap, Language, RowSample, SchemaSnapshot, TableSnap,
};

/// Introspect at most this many tables / collections concurrently.
const META_CONCURRENCY: usize = 8;
/// Collections whose fields are inferred (each infer samples documents).
const MONGO_MAX_COLLECTIONS: usize = 100;
/// Redis keys sampled with SCAN to find the key patterns.
const REDIS_SAMPLE_KEYS: usize = 1000;
/// Key patterns listed, most common first.
const REDIS_MAX_PATTERNS: usize = 60;
/// Consul keys read (names only) to find the key patterns.
const CONSUL_SAMPLE_KEYS: usize = 2000;
/// Buckets described to the model.
const MINIO_MAX_BUCKETS: usize = 20;
/// Elasticsearch indices and data streams whose fields are read.
const ELASTIC_MAX_INDICES: usize = 40;
/// Consul services listed by name.
const CONSUL_MAX_SERVICES: usize = 60;

/// An open handle, as the engine family it is.
pub enum Conn {
    Sql(Arc<dyn EngineConnection>),
    Wide(Arc<dyn WideColumnConnection>),
    Doc(Arc<dyn crate::shared::document::DocumentStoreConnection>),
    Mongo(Arc<dyn crate::shared::mongo::MongoConnection>),
    Search(Arc<dyn crate::shared::search::SearchConnection>),
    Kv(Arc<dyn crate::shared::keyvalue::KeyValueConnection>),
    Registry(Arc<dyn crate::shared::registry::RegistryConnection>),
    Object(Arc<dyn crate::shared::object_store::ObjectStoreConnection>),
    Index(Arc<dyn crate::shared::index_store::IndexStoreConnection>),
}

impl Conn {
    /// The connection behind `handle`, whichever family it is. A closed handle
    /// reports the SQL accessor's "not open" error.
    pub async fn open(
        manager: &ConnectionManager,
        handle: &ConnectionHandleId,
    ) -> Result<Self, AppError> {
        let sql = manager.get_sql(handle).await;
        if let Ok(c) = sql {
            return Ok(Self::Sql(c));
        }
        if let Ok(c) = manager.get_wide_column(handle).await {
            return Ok(Self::Wide(c));
        }
        if let Ok(c) = manager.get_document(handle).await {
            return Ok(Self::Doc(c));
        }
        if let Ok(c) = manager.get_mongo(handle).await {
            return Ok(Self::Mongo(c));
        }
        if let Ok(c) = manager.get_search(handle).await {
            return Ok(Self::Search(c));
        }
        if let Ok(c) = manager.get_kv(handle).await {
            return Ok(Self::Kv(c));
        }
        if let Ok(c) = manager.get_registry(handle).await {
            return Ok(Self::Registry(c));
        }
        if let Ok(c) = manager.get_object_store(handle).await {
            return Ok(Self::Object(c));
        }
        if let Ok(c) = manager.get_index_store(handle).await {
            return Ok(Self::Index(c));
        }
        Err(sql
            .err()
            .unwrap_or_else(|| AppError::NotFound("connection".into())))
    }

    pub fn language(&self) -> Language {
        match self {
            Self::Sql(_) => Language::Sql,
            Self::Wide(_) => Language::Cql,
            Self::Doc(_) => Language::PartiQl,
            Self::Mongo(_) => Language::Mongo,
            Self::Search(_) => Language::Typesense,
            Self::Kv(_) => Language::Redis,
            Self::Registry(_) => Language::Consul,
            Self::Object(_) => Language::Minio,
            Self::Index(_) => Language::Elasticsearch,
        }
    }

    /// The engine and version named in `[system]`: `PostgreSQL 16.4`.
    pub fn dialect(&self) -> String {
        let info = match self {
            Self::Sql(c) => c.engine_info(),
            Self::Wide(c) => c.engine_info(),
            Self::Doc(c) => c.engine_info(),
            Self::Mongo(c) => c.engine_info(),
            Self::Search(c) => c.engine_info(),
            Self::Kv(c) => c.engine_info(),
            Self::Registry(c) => c.engine_info(),
            Self::Object(c) => c.engine_info(),
            Self::Index(c) => c.engine_info(),
        };
        dialect(info.engine, &info.server_version)
    }

    /// Every table / collection / key pattern of `scope` — a SQL schema, a
    /// Cassandra keyspace, a MongoDB database, a Redis db number, a Consul
    /// datacenter (empty: the agent's own); DynamoDB and Typesense have one
    /// namespace and ignore it.
    pub async fn snapshot(&self, scope: &str) -> Result<SchemaSnapshot, AppError> {
        let tables = match self {
            Self::Sql(c) => sql_tables(c, scope).await?,
            Self::Wide(c) => wide_tables(c, scope).await?,
            Self::Doc(c) => doc_tables(c).await?,
            Self::Mongo(c) => mongo_tables(c, scope).await?,
            Self::Search(c) => search_tables(c).await?,
            Self::Kv(c) => kv_patterns(c, db_of(scope)).await?,
            Self::Registry(c) => consul_tables(c, scope).await?,
            Self::Object(c) => object_tables(c).await?,
            Self::Index(c) => index_tables(c).await?,
        };
        let name = match self {
            Self::Doc(_) => "DynamoDB".to_string(),
            Self::Search(_) => "Typesense".to_string(),
            Self::Index(_) => "Elasticsearch".to_string(),
            Self::Kv(_) => format!("db{}", db_of(scope)),
            Self::Object(c) => c.engine_info().engine.display_name().to_string(),
            Self::Registry(_) if scope.trim().is_empty() => "Consul".to_string(),
            _ => scope.to_string(),
        };
        Ok(SchemaSnapshot { name, tables })
    }

    /// Up to `n` sample rows / documents of one table. Redis never has any:
    /// the caller refuses rows for it before getting here.
    pub async fn rows(&self, scope: &str, table: &str, n: u32) -> Result<RowSample, AppError> {
        let doc_sample = |docs: Vec<serde_json::Value>| RowSample {
            table: table.to_string(),
            total: None,
            rows: docs.into_iter().map(|d| vec![d]).collect(),
            docs: true,
        };
        Ok(match self {
            Self::Sql(c) => {
                let page = c
                    .fetch_rows(FetchRowsRequest {
                        skip_count: false,
                        schema: scope.to_string(),
                        table: table.to_string(),
                        sort: None,
                        filter: None,
                        offset: 0,
                        limit: n,
                    })
                    .await?;
                RowSample {
                    table: table.to_string(),
                    total: page.total_rows,
                    rows: page.rows,
                    docs: false,
                }
            }
            Self::Wide(c) => {
                let cql = format!("SELECT * FROM \"{}\" LIMIT {n}", table.replace('"', "\"\""));
                match c.run_cql(scope, &cql, None).await? {
                    crate::shared::widecolumn::CassCqlResult::Rows { rows, .. } => doc_sample(rows),
                    _ => doc_sample(Vec::new()),
                }
            }
            Self::Doc(c) => {
                let req = crate::shared::document::ScanRequest {
                    limit: n,
                    ..Default::default()
                };
                doc_sample(c.scan(table, req).await?.items)
            }
            Self::Mongo(c) => {
                let req = crate::shared::mongo::FindRequest {
                    limit: Some(n),
                    ..Default::default()
                };
                doc_sample(c.find(scope, table, req).await?.docs)
            }
            Self::Search(c) => doc_sample(c.documents(table, 1, n).await?.documents),
            Self::Index(c) => {
                let body = serde_json::json!({ "size": n });
                let hits = c.search(table, body, false).await?.hits;
                doc_sample(hits.into_iter().map(|h| h.source).collect())
            }
            Self::Kv(_) => {
                return Err(AppError::Unsupported(
                    "Redis values are never sent to the assistant.".into(),
                ))
            }
            Self::Registry(_) => {
                return Err(AppError::Unsupported(
                    "Consul values are never sent to the assistant.".into(),
                ))
            }
            Self::Object(_) => {
                return Err(AppError::Unsupported(
                    "File contents are never sent to the assistant.".into(),
                ))
            }
        })
    }
}

/// The dialect named in `[system]`.
pub fn dialect(engine: Engine, server_version: &str) -> String {
    let name = match engine {
        Engine::Postgres => "PostgreSQL",
        Engine::Mysql => "MySQL",
        Engine::Sqlite => "SQLite",
        Engine::Mssql => "SQL Server",
        Engine::Clickhouse => "ClickHouse",
        Engine::Cassandra => "Apache Cassandra",
        Engine::Dynamodb => "DynamoDB",
        Engine::Mongodb => "MongoDB",
        Engine::Typesense => "Typesense",
        Engine::Consul => "Consul",
        Engine::Minio => "MinIO",
        Engine::S3 => "Amazon S3",
        Engine::R2 => "Cloudflare R2",
        Engine::Elasticsearch => "Elasticsearch",
        Engine::Redis => "Redis",
        #[allow(unreachable_patterns)]
        _ => "SQL",
    };
    // The first version-looking word, wherever the engine put it.
    let version = server_version
        .split_whitespace()
        .find(|w| w.chars().next().is_some_and(|c| c.is_ascii_digit()))
        .map(|w| w.trim_end_matches([',', ';', ')']));
    match version {
        Some(v) => format!("{name} {v}"),
        None => name.to_string(),
    }
}

fn db_of(scope: &str) -> u8 {
    scope.trim().trim_start_matches("db").parse().unwrap_or(0)
}

fn col(name: &str, data_type: &str, pk: bool, tag: Option<String>) -> ColumnSnap {
    ColumnSnap {
        name: name.to_string(),
        data_type: data_type.to_string(),
        pk,
        unique: false,
        fk: None,
        comment: None,
        tag,
    }
}

fn idx(name: &str) -> IndexSnap {
    IndexSnap {
        name: name.to_string(),
        primary: false,
    }
}

/// Convert SQL introspection into the snapshot the prompt prints.
pub fn table_snap(name: &str, meta: &TableMeta) -> TableSnap {
    let unique_single = |col: &str| {
        meta.indexes
            .iter()
            .any(|i| i.unique && !i.primary && i.columns.len() == 1 && i.columns[0] == col)
    };
    TableSnap {
        name: name.to_string(),
        comment: meta.comment.clone(),
        columns: meta
            .columns
            .iter()
            .map(|c| ColumnSnap {
                name: c.name.clone(),
                data_type: c.data_type.clone(),
                pk: c.pk,
                unique: !c.pk && unique_single(&c.name),
                fk: c.fk.as_ref().map(|f| format!("{}.{}", f.table, f.column)),
                comment: c.comment.clone(),
                tag: None,
            })
            .collect(),
        indexes: meta
            .indexes
            .iter()
            .map(|i| IndexSnap {
                name: i.name.clone(),
                primary: i.primary,
            })
            .collect(),
        note: None,
    }
}

async fn sql_tables(
    conn: &Arc<dyn EngineConnection>,
    schema: &str,
) -> Result<Vec<TableSnap>, AppError> {
    let tables = conn.list_tables(schema).await?;
    // Futures are built up front (owned data only) so the buffered stream
    // holds no borrowing closure — that keeps the command future `Send`.
    let futures: Vec<_> = tables
        .iter()
        .enumerate()
        .map(|(i, t)| {
            let conn = Arc::clone(conn);
            let schema = schema.to_string();
            let name = t.name.clone();
            async move {
                // A table whose metadata can't be read still appears by name;
                // the prompt just lists no columns for it.
                let meta = conn.table_meta(&schema, &name).await.unwrap_or_default();
                (i, table_snap(&name, &meta))
            }
        })
        .collect();
    let mut metas: Vec<(usize, TableSnap)> = stream::iter(futures)
        .buffer_unordered(META_CONCURRENCY)
        .collect()
        .await;
    metas.sort_by_key(|(i, _)| *i);
    Ok(metas.into_iter().map(|(_, t)| t).collect())
}

/// Cassandra: columns tagged with their key role, so the model knows what a
/// WHERE may restrict; secondary indexes and materialized views by name.
async fn wide_tables(
    conn: &Arc<dyn WideColumnConnection>,
    keyspace: &str,
) -> Result<Vec<TableSnap>, AppError> {
    Ok(conn
        .list_tables(keyspace)
        .await?
        .into_iter()
        .map(|d| {
            let order = |name: &str| {
                d.clustering
                    .iter()
                    .find(|c| c.name == name)
                    .map(|c| c.order.to_lowercase())
                    .unwrap_or_else(|| "asc".into())
            };
            TableSnap {
                name: d.name.clone(),
                comment: d.comment.clone().filter(|c| !c.is_empty()),
                columns: d
                    .columns
                    .iter()
                    .map(|c| {
                        // The key role is the tag ("partition key", "clustering
                        // desc") — a bare `pk` would say less, twice.
                        let tag = match c.kind {
                            ColumnKind::PartitionKey => Some("partition key".to_string()),
                            ColumnKind::Clustering => {
                                Some(format!("clustering {}", order(&c.name)))
                            }
                            ColumnKind::Static => Some("static".to_string()),
                            ColumnKind::Regular => None,
                        };
                        col(&c.name, &c.data_type, false, tag)
                    })
                    .collect(),
                indexes: d
                    .indexes
                    .iter()
                    .map(|i| idx(&i.name))
                    .chain(
                        d.mvs
                            .iter()
                            .map(|m| idx(&format!("{} (materialized view)", m.name))),
                    )
                    .collect(),
                note: None,
            }
        })
        .collect())
}

/// DynamoDB declares only keys: the table's partition / sort key and each
/// index's, with their attribute types.
async fn doc_tables(
    conn: &Arc<dyn crate::shared::document::DocumentStoreConnection>,
) -> Result<Vec<TableSnap>, AppError> {
    let ty = |t: Option<&String>| match t.map(String::as_str) {
        Some("S") => "string".to_string(),
        Some("N") => "number".to_string(),
        Some("B") => "binary".to_string(),
        Some(other) => other.to_lowercase(),
        None => "any".to_string(),
    };
    Ok(conn
        .list_tables()
        .await?
        .into_iter()
        .map(|d| {
            let mut columns = vec![col(
                &d.key_schema.pk,
                &ty(d.attr_types.get(&d.key_schema.pk)),
                false,
                Some("partition key".into()),
            )];
            if let Some(sk) = &d.key_schema.sk {
                columns.push(col(
                    sk,
                    &ty(d.attr_types.get(sk)),
                    false,
                    Some("sort key".into()),
                ));
            }
            for ix in d.gsis.iter().chain(d.lsis.iter()) {
                for key in std::iter::once(&ix.pk).chain(ix.sk.iter()) {
                    if !columns.iter().any(|c| &c.name == key) {
                        columns.push(col(
                            key,
                            &ty(d.attr_types.get(key)),
                            false,
                            Some(format!("key of index {}", ix.name)),
                        ));
                    }
                }
            }
            TableSnap {
                name: d.name.clone(),
                comment: None,
                columns,
                indexes: d
                    .gsis
                    .iter()
                    .chain(d.lsis.iter())
                    .map(|i| idx(&i.name))
                    .collect(),
                note: None,
            }
        })
        .collect())
}

/// MongoDB: each collection's field paths and the types seen in a local
/// sample (`infer_schema`). Paths and types only — never a value.
async fn mongo_tables(
    conn: &Arc<dyn crate::shared::mongo::MongoConnection>,
    db: &str,
) -> Result<Vec<TableSnap>, AppError> {
    let colls = conn.list_collections(db).await?;
    let futures: Vec<_> = colls
        .into_iter()
        .take(MONGO_MAX_COLLECTIONS)
        .enumerate()
        .map(|(i, c)| {
            let conn = Arc::clone(conn);
            let db = db.to_string();
            async move {
                let fields = conn.infer_schema(&db, &c.name).await.unwrap_or_default();
                let columns = fields
                    .iter()
                    .map(|f| col(&f.path, &f.types.join("|"), f.path == "_id", None))
                    .collect();
                let indexes = c
                    .indexes
                    .iter()
                    .filter(|ix| ix.name != "_id_")
                    .map(|ix| idx(&ix.name))
                    .collect();
                (
                    i,
                    TableSnap {
                        name: c.name.clone(),
                        comment: None,
                        columns,
                        indexes,
                        note: None,
                    },
                )
            }
        })
        .collect();
    let mut out: Vec<(usize, TableSnap)> = stream::iter(futures)
        .buffer_unordered(META_CONCURRENCY)
        .collect()
        .await;
    out.sort_by_key(|(i, _)| *i);
    Ok(out.into_iter().map(|(_, t)| t).collect())
}

/// Typesense: each collection's fields with what they can be used for.
async fn search_tables(
    conn: &Arc<dyn crate::shared::search::SearchConnection>,
) -> Result<Vec<TableSnap>, AppError> {
    Ok(conn
        .collections()
        .await?
        .into_iter()
        .map(|c| TableSnap {
            name: c.name.clone(),
            comment: None,
            columns: c
                .fields
                .iter()
                .map(|f| {
                    let mut roles = Vec::new();
                    if f.facet {
                        roles.push("facet");
                    }
                    if f.sort {
                        roles.push("sort");
                    }
                    if !f.index {
                        roles.push("not indexed");
                    }
                    let tag = (!roles.is_empty()).then(|| roles.join(" "));
                    col(&f.name, &f.ty, false, tag)
                })
                .collect(),
            indexes: Vec::new(),
            note: None,
        })
        .collect())
}

/// Elasticsearch: each open index, data stream and alias with its mapped
/// fields. Hidden and system indices are left out, and so is every value.
async fn index_tables(
    conn: &Arc<dyn crate::shared::index_store::IndexStoreConnection>,
) -> Result<Vec<TableSnap>, AppError> {
    let all = conn.overview().await?;
    let mut names: Vec<(String, String)> = Vec::new();
    names.extend(
        all.streams
            .iter()
            .filter(|s| !s.hidden && !s.system)
            .map(|s| (s.name.clone(), "data stream".to_string())),
    );
    names.extend(
        all.indices
            .iter()
            .filter(|i| !i.hidden && !i.system && i.open)
            .map(|i| (i.name.clone(), "index".to_string())),
    );
    let mut tables = Vec::new();
    for (name, note) in names.into_iter().take(ELASTIC_MAX_INDICES) {
        // One unreadable mapping must not lose the others.
        let Ok(fields) = conn.fields(&name).await else {
            continue;
        };
        let columns = fields
            .iter()
            .map(|f| {
                let tag = if f.keyword {
                    Some(format!("exact copy in {}.keyword", f.path))
                } else {
                    f.nested.as_ref().map(|n| format!("inside nested {n}"))
                };
                col(&f.path, &f.ty, false, tag)
            })
            .collect();
        tables.push(TableSnap {
            name,
            comment: None,
            columns,
            indexes: Vec::new(),
            note: Some(note),
        });
    }
    Ok(tables)
}

/// Redis: the shape of the key names, from a SCAN sample — `user:*:session`
/// with its type and how many sampled keys share it. Values are never read.
/// Consul's structure for the prompt: its key-value paths as patterns (each
/// id-like segment masked, the most common first) and its services by name.
/// Only key NAMES are read (`?keys`); values never are.
async fn consul_tables(
    conn: &Arc<dyn crate::shared::registry::RegistryConnection>,
    scope: &str,
) -> Result<Vec<TableSnap>, AppError> {
    let dc = Some(scope.trim()).filter(|d| !d.is_empty());
    let keys = conn.kv_keys(dc, "").await?;
    let mut tables = consul_patterns(keys.iter().take(CONSUL_SAMPLE_KEYS).map(String::as_str));
    // A token without service:read still gets the key-value half.
    let services = conn.services(dc).await.unwrap_or_default();
    tables.extend(
        services
            .into_iter()
            .take(CONSUL_MAX_SERVICES)
            .map(|s| TableSnap {
                name: format!("service {}", s.name),
                comment: None,
                columns: Vec::new(),
                indexes: Vec::new(),
                note: (!s.tags.is_empty()).then(|| format!("tags: {}", s.tags.join(", "))),
            }),
    );
    Ok(tables)
}

/// Key names → `kv <pattern>` entries with a count, most common first. A
/// folder marker (a key ending in `/`) counts as a folder, not a key.
fn consul_patterns<'k>(keys: impl Iterator<Item = &'k str>) -> Vec<TableSnap> {
    let mut seen: BTreeMap<String, u64> = BTreeMap::new();
    for k in keys {
        *seen.entry(key_pattern(k)).or_default() += 1;
    }
    let mut patterns: Vec<(String, u64)> = seen.into_iter().collect();
    patterns.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    patterns
        .into_iter()
        .take(REDIS_MAX_PATTERNS)
        .map(|(name, n)| {
            let what = if name.ends_with('/') { "folder" } else { "key" };
            TableSnap {
                note: Some(format!(
                    "{n} {what}{} in the sample",
                    if n == 1 { "" } else { "s" }
                )),
                name: format!("kv {name}"),
                comment: None,
                columns: Vec::new(),
                indexes: Vec::new(),
            }
        })
        .collect()
}

/// Object storage's structure for the prompt: each bucket with its settings, and
/// what its folders hold as `<bucket>/<folder>/*.<ext>`, from the first page of
/// names. A file's own name is never sent (it is often a person's or a
/// customer's), only its extension; folder names are masked like any key.
async fn object_tables(
    conn: &Arc<dyn crate::shared::object_store::ObjectStoreConnection>,
) -> Result<Vec<TableSnap>, AppError> {
    use crate::shared::object_store::{BucketAccess, ListQuery, Versioning};
    let buckets = conn.list_buckets().await?;
    let looks = buckets.iter().take(MINIO_MAX_BUCKETS).map(|b| async {
        let query = ListQuery {
            bucket: b.name.clone(),
            ..ListQuery::default()
        };
        let (flags, page) = tokio::join!(conn.bucket_flags(&b.name), conn.list(&query));
        (b.name.clone(), flags, page.unwrap_or_default())
    });
    let mut tables = Vec::new();
    let mut folders = Vec::new();
    for (name, flags, page) in futures_util::future::join_all(looks).await {
        let mut facts = vec![match flags.access {
            BucketAccess::PublicRead => "public",
            BucketAccess::PublicWrite => "public, anyone can change it",
            BucketAccess::Custom => "custom policy",
            BucketAccess::Private | BucketAccess::Unknown => "private",
        }];
        match flags.versioning {
            Versioning::On => facts.push("versioned"),
            Versioning::Paused => facts.push("versioning paused"),
            Versioning::Off | Versioning::Unknown => {}
        }
        if flags.lock.is_some() {
            facts.push("object lock");
        }
        if page.objects.is_empty() {
            facts.push("empty");
        }
        tables.push(note_only(format!("bucket {name}"), facts.join(", ")));
        folders.extend(folder_patterns(
            &name,
            page.objects.iter().map(|o| (o.key.as_str(), o.size)),
        ));
    }
    folders.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    tables.extend(
        folders
            .into_iter()
            .take(REDIS_MAX_PATTERNS)
            .map(|(name, n, size)| {
                let s = if n == 1 { "" } else { "s" };
                let mb = size as f64 / 1_048_576.0;
                note_only(name, format!("{n} file{s}, {mb:.1} MB in the sample"))
            }),
    );
    Ok(tables)
}

fn note_only(name: String, note: String) -> TableSnap {
    TableSnap {
        name,
        comment: None,
        columns: Vec::new(),
        indexes: Vec::new(),
        note: Some(note),
    }
}

/// Keys → `<bucket>/<folder>/*.<ext>` with a count and a size.
fn folder_patterns<'k>(
    bucket: &str,
    objects: impl Iterator<Item = (&'k str, u64)>,
) -> Vec<(String, u64, u64)> {
    let mut seen: BTreeMap<String, (u64, u64)> = BTreeMap::new();
    for (key, size) in objects.filter(|(k, _)| !k.ends_with('/')) {
        let (folder, leaf) = key.rsplit_once('/').map_or(("", key), |(f, l)| (f, l));
        let slash = if folder.is_empty() { "" } else { "/" };
        // Only something that looks like an extension: the rest of a name
        // after a dot can be anything.
        let ext = leaf
            .rsplit_once('.')
            .map(|(_, e)| e)
            .filter(|e| (1..=8).contains(&e.len()) && e.chars().all(|c| c.is_ascii_alphanumeric()))
            .map(|e| format!(".{}", e.to_lowercase()))
            .unwrap_or_default();
        let entry = seen
            .entry(format!("{bucket}/{}{slash}*{ext}", key_pattern(folder)))
            .or_default();
        entry.0 += 1;
        entry.1 += size;
    }
    seen.into_iter().map(|(k, (n, s))| (k, n, s)).collect()
}

async fn kv_patterns(
    conn: &Arc<dyn crate::shared::keyvalue::KeyValueConnection>,
    db: u8,
) -> Result<Vec<TableSnap>, AppError> {
    let mut cursor = "0".to_string();
    let mut seen: BTreeMap<(String, &'static str), u64> = BTreeMap::new();
    let mut total = 0usize;
    loop {
        let req = crate::shared::keyvalue::ScanRequest {
            cursor: cursor.clone(),
            count: 500,
            ..Default::default()
        };
        let page = conn.scan(db, req).await?;
        for k in &page.keys {
            *seen
                .entry((key_pattern(&k.name), k.key_type.as_token()))
                .or_default() += 1;
        }
        total += page.keys.len();
        cursor = page.cursor;
        if cursor == "0" || total >= REDIS_SAMPLE_KEYS {
            break;
        }
    }
    let mut patterns: Vec<((String, &'static str), u64)> = seen.into_iter().collect();
    patterns.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    Ok(patterns
        .into_iter()
        .take(REDIS_MAX_PATTERNS)
        .map(|((name, ty), n)| TableSnap {
            name,
            comment: None,
            columns: Vec::new(),
            indexes: Vec::new(),
            note: Some(format!(
                "{ty} · {n} {} in the sample",
                if n == 1 { "key" } else { "keys" }
            )),
        })
        .collect())
}

#[cfg(test)]
mod tests {

    #[test]
    fn consul_keys_become_patterns_without_their_ids() {
        let keys = [
            "app/config",
            "app/users/1042/prefs",
            "app/users/2210/prefs",
            "app/flags/",
        ];
        let t = consul_patterns(keys.into_iter());
        let names: Vec<&str> = t.iter().map(|t| t.name.as_str()).collect();
        assert_eq!(names[0], "kv app/users/*/prefs");
        assert!(names.contains(&"kv app/config"));
        assert!(names.contains(&"kv app/flags/"));
        assert!(names.iter().all(|n| !n.contains("1042")));
        assert_eq!(t[0].note.as_deref(), Some("2 keys in the sample"));
        let folder = t.iter().find(|t| t.name == "kv app/flags/").unwrap();
        assert_eq!(folder.note.as_deref(), Some("1 folder in the sample"));
    }

    use super::*;

    #[test]
    fn file_names_never_reach_the_prompt() {
        let keys = [
            ("cv/jane-doe.pdf", 10),
            ("cv/john.roe.pdf", 20),
            ("app/2026/09/10/api.jsonl.gz", 5),
            ("app/2026/09/11/api.jsonl.gz", 5),
            ("notes.about jane", 1),
            ("cv/", 0),
        ];
        let p = folder_patterns("hr", keys.into_iter());
        assert_eq!(
            p,
            [
                ("hr/*".to_string(), 1, 1),
                ("hr/app/*/*/*/*.gz".to_string(), 2, 10),
                ("hr/cv/*.pdf".to_string(), 2, 30),
            ]
        );
    }

    #[test]
    fn dialects_name_every_engine() {
        assert_eq!(dialect(Engine::Postgres, "16.4"), "PostgreSQL 16.4");
        assert_eq!(
            dialect(Engine::Cassandra, "Cassandra 4.1.3"),
            "Apache Cassandra 4.1.3"
        );
        assert_eq!(dialect(Engine::Mongodb, "MongoDB 7.0.9"), "MongoDB 7.0.9");
        assert_eq!(dialect(Engine::Dynamodb, "DynamoDB (AWS SDK)"), "DynamoDB");
        assert_eq!(dialect(Engine::Sqlite, ""), "SQLite");
    }

    #[test]
    fn redis_db_scope_parses() {
        assert_eq!(db_of("3"), 3);
        assert_eq!(db_of("db2"), 2);
        assert_eq!(db_of(""), 0);
    }
}
