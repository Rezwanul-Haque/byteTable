//! What `search` reads: the structure of a connection, whatever its engine
//! calls the parts. Each engine family says how to list its tables,
//! collections or indexes and how to describe one; the matching, the caps and
//! the notes are the same for all of them.
//!
//! Names and types only: never a row, a default value or a comment.

use std::sync::Arc;

use async_trait::async_trait;
use serde_json::{json, Value};

use crate::features::agent_access::domain::mask::name_is_data;
use crate::features::settings::domain::MaskSettings;
use crate::shared::document::DocumentStoreConnection;
use crate::shared::engine::{EngineConnection, TableMeta};
use crate::shared::error::AppError;
use crate::shared::index_store::{is_system_name, IndexStoreConnection};
use crate::shared::mongo::MongoConnection;
use crate::shared::search::SearchConnection;
use crate::shared::widecolumn::WideColumnConnection;

use super::{SEARCH_COLUMN_SCAN_CAP, SEARCH_NAME_CAP, SEARCH_TABLE_CAP};

/// Collections whose documents one search samples looking for a field name.
/// Lower than the SQL cap: MongoDB keeps no field list, so each one is a read.
const SAMPLED_SCAN_CAP: usize = 40;

/// One table, collection or index.
#[derive(Debug, Clone)]
pub(super) struct Listed {
    /// Schema, keyspace or database; `None` on engines without one.
    pub schema: Option<String>,
    pub name: String,
}

/// One described: the body the agent receives, minus its name and schema, and
/// the names a query is matched against.
pub(super) struct Described {
    pub columns: Vec<String>,
    pub body: Value,
}

#[async_trait]
pub(super) trait Catalog: Send + Sync {
    /// What the reply calls the parts: `tables`, `collections` or `indexes`.
    fn noun(&self) -> &'static str {
        "tables"
    }
    /// How many parts may be described looking for a column-name match.
    fn scan_cap(&self) -> usize {
        SEARCH_COLUMN_SCAN_CAP
    }
    async fn list(&self, schema: Option<&str>) -> Result<Vec<Listed>, AppError>;
    async fn describe(&self, part: &Listed) -> Result<Described, AppError>;
}

// ---- SQL ---------------------------------------------------------------------

pub(super) struct Sql(pub Arc<dyn EngineConnection>);

#[async_trait]
impl Catalog for Sql {
    async fn list(&self, schema: Option<&str>) -> Result<Vec<Listed>, AppError> {
        let schemas: Vec<String> = match schema {
            Some(name) => vec![name.to_string()],
            None => {
                let all = self.0.list_schemas().await?;
                all.into_iter().map(|s| s.name).collect()
            }
        };
        let mut out = Vec::new();
        for schema in schemas {
            for table in self.0.list_tables(&schema).await? {
                out.push(Listed {
                    schema: Some(schema.clone()),
                    name: table.name,
                });
            }
        }
        Ok(out)
    }

    async fn describe(&self, part: &Listed) -> Result<Described, AppError> {
        let schema = part.schema.as_deref().unwrap_or_default();
        let meta = self.0.table_meta(schema, &part.name).await?;
        Ok(Described {
            columns: meta.columns.iter().map(|c| c.name.clone()).collect(),
            body: sql_body(&meta),
        })
    }
}

/// Deliberately built field by field from [`TableMeta`] rather than serialized
/// from it, so a default value, a comment or the DDL can never ride along.
fn sql_body(meta: &TableMeta) -> Value {
    json!({
        "columns": meta
            .columns
            .iter()
            .map(|c| json!({
                "name": c.name,
                "type": c.data_type,
                "nullable": c.nullable,
                "primary_key": c.pk,
            }))
            .collect::<Vec<_>>(),
        "indexes": meta
            .indexes
            .iter()
            .map(|i| json!({
                "name": i.name,
                "columns": i.columns,
                "unique": i.unique,
                "primary": i.primary,
            }))
            .collect::<Vec<_>>(),
        "foreign_keys": meta
            .foreign_keys
            .iter()
            .map(|f| json!({
                "columns": f.columns,
                "references": f.ref_table,
                "referenced_columns": f.ref_columns,
            }))
            .collect::<Vec<_>>(),
    })
}

// ---- Cassandra ---------------------------------------------------------------

pub(super) struct Wide(pub Arc<dyn WideColumnConnection>);

#[async_trait]
impl Catalog for Wide {
    async fn list(&self, schema: Option<&str>) -> Result<Vec<Listed>, AppError> {
        let keyspaces: Vec<String> = match schema {
            Some(name) => vec![name.to_string()],
            None => {
                let all = self.0.list_keyspaces().await?;
                all.into_iter().map(|k| k.name).collect()
            }
        };
        let mut out = Vec::new();
        for keyspace in keyspaces {
            for table in self.0.list_tables(&keyspace).await? {
                out.push(Listed {
                    schema: Some(keyspace.clone()),
                    name: table.name,
                });
            }
        }
        Ok(out)
    }

    async fn describe(&self, part: &Listed) -> Result<Described, AppError> {
        let keyspace = part.schema.as_deref().unwrap_or_default();
        let t = self.0.table_meta(keyspace, &part.name).await?;
        Ok(Described {
            columns: t.columns.iter().map(|c| c.name.clone()).collect(),
            body: json!({
                "columns": t
                    .columns
                    .iter()
                    .map(|c| json!({ "name": c.name, "type": c.data_type, "kind": c.kind }))
                    .collect::<Vec<_>>(),
                "partition_key": t.partition_key,
                "clustering": t
                    .clustering
                    .iter()
                    .map(|c| json!({ "name": c.name, "order": c.order }))
                    .collect::<Vec<_>>(),
                "indexes": t
                    .indexes
                    .iter()
                    .map(|i| json!({ "name": i.name, "target": i.target }))
                    .collect::<Vec<_>>(),
            }),
        })
    }
}

// ---- DynamoDB ----------------------------------------------------------------

pub(super) struct Dynamo(pub Arc<dyn DocumentStoreConnection>);

#[async_trait]
impl Catalog for Dynamo {
    async fn list(&self, _schema: Option<&str>) -> Result<Vec<Listed>, AppError> {
        let names = self.0.list_table_names().await?;
        Ok(names
            .into_iter()
            .map(|name| Listed { schema: None, name })
            .collect())
    }

    async fn describe(&self, part: &Listed) -> Result<Described, AppError> {
        let t = self.0.describe_table(&part.name).await?;
        let index = |i: &crate::shared::document::SecondaryIndex| json!({ "name": i.name, "partition_key": i.pk, "sort_key": i.sk });
        Ok(Described {
            columns: t.attr_types.keys().cloned().collect(),
            body: json!({
                "partition_key": t.key_schema.pk,
                "sort_key": t.key_schema.sk,
                "columns": t
                    .attr_types
                    .iter()
                    .map(|(name, ty)| json!({ "name": name, "type": ty }))
                    .collect::<Vec<_>>(),
                "indexes": t.gsis.iter().chain(&t.lsis).map(index).collect::<Vec<_>>(),
                "columns_note": "DynamoDB declares key attributes only. Items may hold others; \
                                 read one to see them.",
            }),
        })
    }
}

// ---- MongoDB -----------------------------------------------------------------

pub(super) struct Mongo {
    pub conn: Arc<dyn MongoConnection>,
    pub mask: MaskSettings,
}

#[async_trait]
impl Catalog for Mongo {
    fn noun(&self) -> &'static str {
        "collections"
    }
    fn scan_cap(&self) -> usize {
        SAMPLED_SCAN_CAP
    }

    async fn list(&self, schema: Option<&str>) -> Result<Vec<Listed>, AppError> {
        // `list_databases` hides MongoDB's own; asking for one by name must not
        // bring it back.
        let all = self.conn.list_databases().await?;
        let mut out = Vec::new();
        for db in all.into_iter().filter(|db| schema.is_none_or(|s| s == db)) {
            for coll in self.conn.list_collections(&db).await? {
                if !coll.name.starts_with("system.") {
                    out.push(Listed {
                        schema: Some(db.clone()),
                        name: coll.name,
                    });
                }
            }
        }
        Ok(out)
    }

    async fn describe(&self, part: &Listed) -> Result<Described, AppError> {
        let db = part.schema.as_deref().unwrap_or_default();
        let fields = self.conn.infer_schema(db, &part.name).await?;
        let indexes = self.conn.list_indexes(db, &part.name).await?;
        // A map keyed by data (an email address, a token) has data for field
        // names. Those stay here.
        let fields: Vec<_> = fields
            .into_iter()
            .filter(|f| {
                !name_is_data(&f.path, &self.mask)
                    && !f.path.split('.').any(|part| name_is_data(part, &self.mask))
            })
            .collect();
        Ok(Described {
            columns: fields.iter().map(|f| f.path.clone()).collect(),
            body: json!({
                "fields": fields
                    .iter()
                    .map(|f| json!({ "name": f.path, "types": f.types }))
                    .collect::<Vec<_>>(),
                "indexes": indexes
                    .iter()
                    .map(|i| json!({ "name": i.name, "keys": i.keys, "unique": i.unique }))
                    .collect::<Vec<_>>(),
                "fields_note": "Worked out from a sample of documents; others may exist.",
            }),
        })
    }
}

// ---- Elasticsearch -----------------------------------------------------------

pub(super) struct Index(pub Arc<dyn IndexStoreConnection>);

#[async_trait]
impl Catalog for Index {
    fn noun(&self) -> &'static str {
        "indexes"
    }

    /// Data streams, aliases and plain indexes. The cluster's own, and the
    /// backing indexes behind a stream, are left out.
    async fn list(&self, _schema: Option<&str>) -> Result<Vec<Listed>, AppError> {
        let o = self.0.overview().await?;
        let streams = o
            .streams
            .into_iter()
            .filter(|s| !s.system && !s.hidden)
            .map(|s| s.name);
        let aliases = o.aliases.into_iter().map(|a| a.name);
        let indices = o
            .indices
            .into_iter()
            .filter(|i| i.open && !i.system && !i.hidden && i.stream.is_none())
            .map(|i| i.name);
        Ok(streams
            .chain(aliases)
            .chain(indices)
            .filter(|name| !is_system_name(name))
            .map(|name| Listed { schema: None, name })
            .collect())
    }

    async fn describe(&self, part: &Listed) -> Result<Described, AppError> {
        let fields = self.0.fields(&part.name).await?;
        Ok(Described {
            columns: fields.iter().map(|f| f.path.clone()).collect(),
            body: json!({
                "fields": fields
                    .iter()
                    .map(|f| json!({
                        "name": f.path,
                        "type": f.ty,
                        "sortable": f.sortable,
                        "exact_match_on": f.keyword.then(|| format!("{}.keyword", f.path)),
                    }))
                    .collect::<Vec<_>>(),
            }),
        })
    }
}

// ---- Typesense ---------------------------------------------------------------

pub(super) struct Search(pub Arc<dyn SearchConnection>);

#[async_trait]
impl Catalog for Search {
    fn noun(&self) -> &'static str {
        "collections"
    }

    async fn list(&self, _schema: Option<&str>) -> Result<Vec<Listed>, AppError> {
        let all = self.0.collections().await?;
        Ok(all
            .into_iter()
            .map(|c| Listed {
                schema: None,
                name: c.name,
            })
            .collect())
    }

    async fn describe(&self, part: &Listed) -> Result<Described, AppError> {
        let c = self.0.collection(&part.name).await?;
        Ok(Described {
            columns: c.fields.iter().map(|f| f.name.clone()).collect(),
            body: json!({
                "fields": c
                    .fields
                    .iter()
                    .map(|f| json!({
                        "name": f.name,
                        "type": f.ty,
                        "sortable": f.sort,
                        "filterable": f.index,
                    }))
                    .collect::<Vec<_>>(),
                "default_sorting_field": c.default_sorting_field,
            }),
        })
    }
}

// ---- the search itself -------------------------------------------------------

fn named(part: &Listed) -> Value {
    match &part.schema {
        Some(schema) => json!({ "schema": schema, "name": part.name }),
        None => json!({ "name": part.name }),
    }
}

fn body_of(part: &Listed, described: Described, needle: &str) -> (Value, bool) {
    let matched = matching(&described.columns, needle);
    let any = !matched.is_empty();
    let mut body = named(part);
    if let (Value::Object(out), Value::Object(more)) = (&mut body, described.body) {
        out.extend(more);
        out.insert("matched_columns".into(), json!(matched));
    }
    (body, any)
}

fn matching(columns: &[String], needle: &str) -> Vec<String> {
    columns
        .iter()
        .filter(|c| c.to_lowercase().contains(needle))
        .cloned()
        .collect()
}

/// The work behind `search`. Returns the reply body and the names it holds
/// (for the activity log).
pub(super) async fn search(
    catalog: &dyn Catalog,
    schema: Option<&str>,
    query: Option<&str>,
) -> Result<(Value, Vec<String>), AppError> {
    let noun = catalog.noun();
    let mut parts = catalog.list(schema).await?;

    // No query: the names, and nothing else.
    let Some(query) = query else {
        let truncated = parts.len() > SEARCH_NAME_CAP;
        parts.truncate(SEARCH_NAME_CAP);
        let names: Vec<String> = parts.iter().map(|p| p.name.clone()).collect();
        let body = json!({
            noun: parts.iter().map(named).collect::<Vec<_>>(),
            "truncated": truncated,
            "note": format!(
                "Names only. Pass a query to get the columns of the {noun} that match."
            ),
        });
        return Ok((body, names));
    };

    let needle = query.to_lowercase();
    let mut found: Vec<Value> = Vec::new();
    let mut names: Vec<String> = Vec::new();
    let mut truncated = false;
    let mut described = 0usize;
    let mut scan_stopped = false;

    // Those matching by name first: they are what was most likely meant.
    let (by_name, rest): (Vec<_>, Vec<_>) = parts
        .into_iter()
        .partition(|p| p.name.to_lowercase().contains(&needle));

    for part in by_name {
        if found.len() >= SEARCH_TABLE_CAP {
            truncated = true;
            break;
        }
        let (body, _) = body_of(&part, catalog.describe(&part).await?, &needle);
        found.push(body);
        names.push(part.name);
    }
    for part in rest {
        if found.len() >= SEARCH_TABLE_CAP {
            truncated = true;
            break;
        }
        if described >= catalog.scan_cap() {
            scan_stopped = true;
            break;
        }
        described += 1;
        // One unreadable table (dropped mid-search, no privilege) is skipped.
        let Ok(description) = catalog.describe(&part).await else {
            continue;
        };
        let (body, matched) = body_of(&part, description, &needle);
        if matched {
            found.push(body);
            names.push(part.name);
        }
    }

    let mut body = json!({ noun: found, "truncated": truncated });
    if truncated {
        body["note"] = json!(format!(
            "Only the first {SEARCH_TABLE_CAP} matching {noun} are listed. Use a narrower query."
        ));
    } else if scan_stopped {
        body["note"] = json!(format!(
            "Every name was searched, but columns were read for only the first {} other {noun}. \
             Pass a schema or a full name to narrow it.",
            catalog.scan_cap()
        ));
    }
    Ok((body, names))
}
