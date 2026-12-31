//! The reads that are not SQL: `run_query` on Cassandra and DynamoDB,
//! `find_documents`, and Redis's `search` and `read_key`.
//!
//! These run after the gateway's checks and return what was read, unmasked;
//! the gateway masks, logs and sends it.

use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Map, Value};

use crate::features::agent_access::domain::find::{heavy_mongo, FindArgs};
use crate::features::agent_access::domain::mask::{key_kind, mask_doc, mask_key, render};
use crate::features::agent_access::domain::{cql, Refusal};
use crate::features::settings::domain::Settings;
use crate::shared::document::DocumentStoreConnection;
use crate::shared::error::AppError;
use crate::shared::index_store::IndexStoreConnection;
use crate::shared::keyvalue::{KeyValueConnection, KvField, KvValue, RespReply, ScanRequest};
use crate::shared::mongo::{FindRequest, MongoConnection};
use crate::shared::search::{QueryByField, SearchConnection, SearchRequest};
use crate::shared::widecolumn::{CassCqlResult, WideColumnConnection};

use super::catalog::{Catalog, Index};
use super::HEAVY_TABLE_ROWS;

/// Text one document reply may hold. Documents have no size limit of their own
/// worth relying on, and an agent cannot use megabytes of them.
const REPLY_BYTES: usize = 1_000_000;
/// Typesense answers at most this many documents a page.
const TYPESENSE_PAGE: usize = 250;
/// Elasticsearch refuses a page past this.
const ELASTIC_PAGE: usize = 10_000;
/// A Redis value above either is not fetched: the reply comes whole or not at
/// all, and reading it can stall the server for everyone.
const REDIS_MAX_ITEMS: i64 = 10_000;
const REDIS_MAX_BYTES: i64 = 1_000_000;
/// Keys one Redis search returns, and the SCAN rounds it may take.
const REDIS_KEY_CAP: usize = 500;
const REDIS_SCAN_ROUNDS: usize = 50;
const REDIS_SCAN_COUNT: u32 = 1_000;

/// Why a read produced nothing to send.
pub(super) enum Stopped {
    /// Refused before it ran.
    Refused(Refusal),
    /// The database said no, or could not be reached.
    Failed(AppError),
}

impl From<AppError> for Stopped {
    fn from(err: AppError) -> Self {
        Self::Failed(err)
    }
}

fn refused<T>(why: impl Into<String>) -> Result<T, Stopped> {
    Err(Stopped::Refused(Refusal::Other(why.into())))
}

/// Limits for one read, from the settings.
#[derive(Clone, Copy)]
pub(super) struct Limits {
    pub cap: usize,
    pub timeout: Duration,
    pub guard: bool,
}

/// A table-shaped result.
pub(super) struct Rows {
    /// Name and type.
    pub columns: Vec<(String, String)>,
    pub rows: Vec<Vec<Value>>,
    pub truncated: bool,
    /// Something the agent should know about what it got.
    pub note: Option<&'static str>,
}

/// Turn one-object-per-row into cells, in column order.
fn cells(columns: &[(String, String)], items: Vec<Value>) -> Vec<Vec<Value>> {
    items
        .into_iter()
        .map(|mut item| {
            columns
                .iter()
                .map(|(name, _)| item.get_mut(name).map(Value::take).unwrap_or(Value::Null))
                .collect()
        })
        .collect()
}

/// One CQL `SELECT`, with the cap written into its `LIMIT`.
pub(super) async fn cassandra(
    conn: &Arc<dyn WideColumnConnection>,
    statement: &str,
    keyspace: Option<&str>,
    limits: Limits,
) -> Result<Rows, Stopped> {
    if limits.guard {
        if let Some(why) = cql::heavy(statement) {
            return Err(Stopped::Refused(Refusal::Heavy(why)));
        }
    }
    let bounded = match cql::bounded(statement, keyspace, limits.cap + 1) {
        Ok(bounded) => bounded,
        Err(why) => return refused(why),
    };
    match conn
        .run_cql(keyspace.unwrap_or_default(), &bounded, None)
        .await?
    {
        CassCqlResult::Rows { columns, rows, .. } => {
            let columns: Vec<(String, String)> =
                columns.into_iter().map(|c| (c.name, c.data_type)).collect();
            let truncated = rows.len() > limits.cap;
            let rows = rows.into_iter().take(limits.cap).collect();
            Ok(Rows {
                rows: cells(&columns, rows),
                columns,
                truncated,
                note: None,
            })
        }
        _ => refused("run_query only accepts one SELECT statement."),
    }
}

/// One PartiQL `SELECT`. DynamoDB answers a page at a time and one page is all
/// that is read, which is also what bounds the cost of a scan.
pub(super) async fn dynamo(
    conn: &Arc<dyn DocumentStoreConnection>,
    statement: &str,
    limits: Limits,
) -> Result<Rows, Stopped> {
    let statement = statement.trim().trim_end_matches(';');
    let page = conn.execute_statement(statement, None).await?;
    let more = page.next_token.is_some();
    let columns: Vec<(String, String)> = page
        .columns
        .into_iter()
        .map(|name| (name, String::new()))
        .collect();
    let truncated = more || page.items.len() > limits.cap;
    let items = page.items.into_iter().take(limits.cap).collect();
    Ok(Rows {
        rows: cells(&columns, items),
        columns,
        truncated,
        note: more.then_some(
            "DynamoDB returned the first page only, so matching items may be missing. Filter on \
             the partition key (search shows it) to read exactly what you need.",
        ),
    })
}

/// Documents, before masking.
pub(super) struct Found {
    pub docs: Vec<Value>,
    pub truncated: bool,
    /// How many match in all, where the engine says.
    pub total: Option<u64>,
}

impl Found {
    /// Apply the row cap and the size cap.
    fn capped(mut docs: Vec<Value>, limit: usize, total: Option<u64>) -> Self {
        let mut truncated = docs.len() > limit;
        docs.truncate(limit);
        let mut size = 0usize;
        // The first document always goes: an empty reply would say "no match".
        let keep = docs
            .iter()
            .enumerate()
            .take_while(|(i, doc)| {
                size += doc.to_string().len();
                *i == 0 || size <= REPLY_BYTES
            })
            .count();
        if keep < docs.len() {
            docs.truncate(keep);
            truncated = true;
        }
        Self {
            docs,
            truncated,
            total,
        }
    }
}

pub(super) async fn mongo(
    conn: &Arc<dyn MongoConnection>,
    args: &FindArgs,
    default_db: Option<&str>,
    limits: Limits,
) -> Result<Found, Stopped> {
    let Some(db) = args.schema.as_deref().or(default_db) else {
        return refused("Say which database in schema. search lists them.");
    };
    // The call's own schema was checked already; the connection's default may
    // be `admin`, where users sign in.
    if matches!(db, "admin" | "config" | "local") {
        return refused("Say which database in schema. MongoDB's own are not available to agents.");
    }
    if limits.guard {
        let count = conn
            .count_documents(db, &args.collection, json!({}))
            .await?;
        let indexes = conn.list_indexes(db, &args.collection).await?;
        if let Some(why) = heavy_mongo(
            count,
            HEAVY_TABLE_ROWS,
            args.filter.as_ref(),
            args.sort.as_ref(),
            &indexes,
        ) {
            return Err(Stopped::Refused(Refusal::Heavy(why)));
        }
    }
    let limit = page_size(args.limit, limits.cap);
    let projection = (!args.fields.is_empty()).then(|| {
        Value::Object(
            args.fields
                .iter()
                .map(|f| (f.clone(), json!(1)))
                .collect::<Map<_, _>>(),
        )
    });
    let found = conn
        .find(
            db,
            &args.collection,
            FindRequest {
                filter: args.filter.clone().unwrap_or_else(|| json!({})),
                projection,
                sort: args.sort.clone(),
                limit: Some(limit as u32 + 1),
                skip: 0,
                max_time_ms: Some(limits.timeout.as_millis() as u64),
            },
        )
        .await?;
    Ok(Found::capped(found.docs, limit, Some(found.matched)))
}

pub(super) async fn elastic(
    conn: &Arc<dyn IndexStoreConnection>,
    args: &FindArgs,
    limits: Limits,
) -> Result<Found, Stopped> {
    // Only a name `search` would show. That keeps out the cluster's own
    // indexes, patterns (`*`) and names reaching into another cluster.
    let listed = Index(Arc::clone(conn)).list(None).await?;
    if !listed.iter().any(|l| l.name == args.collection) {
        return refused(format!(
            "There is no index named \"{}\" that agents can read. search lists them; patterns \
             are not accepted.",
            args.collection
        ));
    }
    let limit = page_size(args.limit, limits.cap).min(ELASTIC_PAGE - 1);
    let mut must = Vec::new();
    if let Some(text) = &args.text {
        must.push(json!({ "multi_match": { "query": text, "lenient": true } }));
    }
    must.extend(args.filter.clone());
    let query = match must.len() {
        0 => json!({ "match_all": {} }),
        1 => must.remove(0),
        _ => json!({ "bool": { "must": must } }),
    };
    let mut body = json!({
        "query": query,
        "size": limit + 1,
        "timeout": format!("{}ms", limits.timeout.as_millis()),
    });
    if let Some(sort) = &args.sort {
        body["sort"] = sort.clone();
    }
    if !args.fields.is_empty() {
        body["_source"] = json!(args.fields);
    }
    let page = conn.search(&args.collection, body, true).await?;
    if let (true, Some(failure)) = (page.hits.is_empty(), &page.failure) {
        return Err(Stopped::Failed(AppError::Database(failure.reason.clone())));
    }
    let docs = page
        .hits
        .into_iter()
        .map(|hit| {
            let mut doc = Map::new();
            doc.insert("_id".into(), json!(hit.id));
            match hit.source {
                Value::Object(source) => doc.extend(source),
                Value::Null => {}
                other => {
                    doc.insert("_source".into(), other);
                }
            }
            Value::Object(doc)
        })
        .collect();
    Ok(Found::capped(docs, limit, Some(page.total)))
}

pub(super) async fn typesense(
    conn: &Arc<dyn SearchConnection>,
    args: &FindArgs,
    limits: Limits,
) -> Result<Found, Stopped> {
    let limit = page_size(args.limit, limits.cap);
    // Typesense has no "search everything": the fields are named, and only
    // indexed text can be searched.
    let query_by = if args.text.is_some() {
        conn.collection(&args.collection)
            .await?
            .fields
            .into_iter()
            .filter(|f| {
                f.index && matches!(f.ty.as_str(), "string" | "string[]") && !f.name.contains('*')
            })
            .map(|f| QueryByField {
                field: f.name,
                weight: 1,
            })
            .collect()
    } else {
        Vec::new()
    };
    if args.text.is_some() && query_by.is_empty() {
        return refused("This collection has no text field to search. Use filter instead.");
    }
    let string = |v: &Option<Value>| v.as_ref().and_then(Value::as_str).map(str::to_string);
    let per_page = (limit + 1).min(TYPESENSE_PAGE);
    let mut docs = Vec::new();
    let mut total;
    let mut page = 1;
    loop {
        let answer = conn
            .search(SearchRequest {
                collection: args.collection.clone(),
                q: args.text.clone().unwrap_or_default(),
                query_by: query_by.clone(),
                num_typos: 1,
                prefix: true,
                filter_by: string(&args.filter),
                facet_by: Vec::new(),
                sort_by: string(&args.sort),
                per_page: per_page as u32,
                page,
                relax_min_len: false,
                enable_synonyms: true,
                enable_curation: false,
                count_hidden: false,
            })
            .await?;
        total = answer.found;
        let got = answer.hits.len();
        docs.extend(answer.hits.into_iter().map(|h| h.document));
        if docs.len() > limit || got < per_page {
            break;
        }
        page += 1;
    }
    if !args.fields.is_empty() {
        for doc in &mut docs {
            if let Value::Object(map) = doc {
                map.retain(|key, _| args.fields.iter().any(|f| f == key));
            }
        }
    }
    Ok(Found::capped(docs, limit, Some(total)))
}

fn page_size(asked: Option<usize>, cap: usize) -> usize {
    asked.unwrap_or(cap).clamp(1, cap.max(1))
}

/// Keys matching `query`: a glob if it looks like one, else any key holding it.
/// Key names are data, so they are masked like values.
pub(super) async fn redis_keys(
    conn: &Arc<dyn KeyValueConnection>,
    db: u8,
    query: Option<&str>,
    settings: &Settings,
) -> Result<(Value, Vec<String>), AppError> {
    let pattern = match query {
        None => "*".to_string(),
        Some(q) if q.contains(['*', '?', '[']) => q.to_string(),
        Some(q) => format!("*{}*", q.replace('\\', "\\\\")),
    };
    let mut keys: Vec<Value> = Vec::new();
    let mut names: Vec<String> = Vec::new();
    let mut hidden_any = false;
    let mut cursor = "0".to_string();
    let mut finished = false;
    for _ in 0..REDIS_SCAN_ROUNDS {
        let page = conn
            .scan(
                db,
                ScanRequest {
                    pattern: pattern.clone(),
                    type_filter: None,
                    cursor,
                    count: REDIS_SCAN_COUNT,
                },
            )
            .await?;
        for key in page.keys {
            if keys.len() >= REDIS_KEY_CAP {
                break;
            }
            let (shown, hidden) = if settings.agent.mcp_mask {
                mask_key(&key.name, &settings.mask)
            } else {
                (key.name, false)
            };
            hidden_any |= hidden;
            keys.push(json!({
                "key": shown,
                "type": key.key_type,
                "ttl_seconds": (key.ttl >= 0).then_some(key.ttl),
            }));
            names.push(shown);
        }
        cursor = page.cursor;
        finished = cursor == "0";
        if finished || keys.len() >= REDIS_KEY_CAP {
            break;
        }
    }
    let mut body = json!({ "keys": keys, "truncated": !finished });
    if !finished {
        body["note"] = json!(
            "Not every key was looked at. Use a narrower pattern, such as \"cart:*\", to see the \
             rest."
        );
    }
    if hidden_any {
        body["masking_note"] =
            json!("Parts shown as dots are masked, so those keys cannot be read by this name.");
    }
    Ok((body, names))
}

/// One key's value, masked.
pub(super) struct ReadKey {
    pub body: Value,
    pub masked: Vec<String>,
    pub count: usize,
    pub truncated: bool,
}

pub(super) async fn redis_key(
    conn: &Arc<dyn KeyValueConnection>,
    db: u8,
    key: &str,
    settings: &Settings,
) -> Result<ReadKey, Stopped> {
    // Its size first, which costs nothing, before a read that comes whole.
    let command = |name: &str| conn.run_command(db, vec![name.to_string(), key.to_string()]);
    let kind = match command("TYPE").await? {
        RespReply::Status { value } | RespReply::Bulk { value: Some(value) } => value,
        RespReply::Error { value } => {
            return Err(Stopped::Failed(AppError::Database(value)));
        }
        _ => String::new(),
    };
    let (size, max) = match kind.as_str() {
        "string" => ("STRLEN", REDIS_MAX_BYTES),
        "list" => ("LLEN", REDIS_MAX_ITEMS),
        "set" => ("SCARD", REDIS_MAX_ITEMS),
        "zset" => ("ZCARD", REDIS_MAX_ITEMS),
        "hash" => ("HLEN", REDIS_MAX_ITEMS),
        "stream" => ("XLEN", REDIS_MAX_ITEMS),
        "none" => {
            return Err(Stopped::Failed(AppError::NotFound(format!("key '{key}'"))));
        }
        other => {
            return refused(format!(
                "This key holds a \"{other}\", which ByteTable cannot read for agents."
            ));
        }
    };
    if let RespReply::Int { value } = command(size).await? {
        if value > max {
            let unit = if kind == "string" { "bytes" } else { "entries" };
            return Err(Stopped::Refused(Refusal::Heavy(format!(
                "This key holds {value} {unit}, more than agents may read at once ({max})."
            ))));
        }
    }

    let view = conn.get_key(db, key).await?;
    let cap = settings.agent.mcp_row_cap as usize;
    let pairs = |fields: Vec<KvField>| {
        Value::Object(
            fields
                .into_iter()
                .map(|f| (f.field, Value::String(f.value)))
                .collect(),
        )
    };
    let (mut items, single): (Vec<Value>, bool) = match view.value {
        KvValue::Str { value } => (vec![json!(value)], true),
        KvValue::List { items } | KvValue::Set { members: items } => {
            (items.into_iter().map(Value::String).collect(), false)
        }
        KvValue::Hash { fields } => {
            let kept = fields.len().min(cap);
            let more = fields.len() > cap;
            let hash = pairs(fields.into_iter().take(cap).collect());
            return Ok(finish_key(
                key,
                &kind,
                view.ttl,
                vec![hash],
                Shape::One,
                (kept, more),
                settings,
            ));
        }
        KvValue::Zset { entries } => (
            entries
                .into_iter()
                .map(|e| json!({ "member": e.member, "score": e.score }))
                .collect(),
            false,
        ),
        KvValue::Stream { entries } => (
            entries
                .into_iter()
                .map(|e| json!({ "id": e.id, "fields": pairs(e.fields) }))
                .collect(),
            false,
        ),
        KvValue::Missing {} => {
            return Err(Stopped::Failed(AppError::NotFound(format!("key '{key}'"))));
        }
    };
    let more = items.len() > cap;
    items.truncate(cap);
    let count = items.len();
    let shape = if single { Shape::One } else { Shape::Many };
    Ok(finish_key(
        key,
        &kind,
        view.ttl,
        items,
        shape,
        (count, more),
        settings,
    ))
}

enum Shape {
    /// The value itself.
    One,
    /// A list of entries.
    Many,
}

fn finish_key(
    key: &str,
    kind: &str,
    ttl: i64,
    mut items: Vec<Value>,
    shape: Shape,
    (count, truncated): (usize, bool),
    settings: &Settings,
) -> ReadKey {
    let mut masked = Vec::new();
    if settings.agent.mcp_mask {
        let named = key_kind(key, &settings.mask);
        for item in &mut items {
            match (named, &item) {
                // The key's own name says what a bare value under it is.
                (Some(kind), Value::String(text)) if !text.is_empty() => {
                    *item = Value::String(render(item, kind));
                    note(&mut masked, "value");
                }
                (Some(kind), Value::Object(map)) if map.contains_key("member") => {
                    item["member"] = json!(render(&item["member"], kind));
                    note(&mut masked, "member");
                }
                (_, Value::String(_)) => {
                    let mut holder = json!({ "value": item.take() });
                    mask_doc(&mut holder, &settings.mask, &mut masked);
                    *item = holder["value"].take();
                }
                _ => mask_doc(item, &settings.mask, &mut masked),
            }
        }
    }
    let value = match shape {
        Shape::One => items.pop().unwrap_or(Value::Null),
        Shape::Many => Value::Array(items),
    };
    ReadKey {
        body: json!({
            "key": key,
            "type": kind,
            "ttl_seconds": (ttl >= 0).then_some(ttl),
            "value": value,
            "count": count,
            "truncated": truncated,
            "masked_fields": masked,
        }),
        masked,
        count,
        truncated,
    }
}

fn note(masked: &mut Vec<String>, name: &str) {
    if !masked.iter().any(|m| m == name) {
        masked.push(name.to_string());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn found_stops_at_the_limit_and_at_the_size() {
        let docs: Vec<Value> = (0..5).map(|n| json!({ "n": n })).collect();
        let found = Found::capped(docs, 3, None);
        assert_eq!((found.docs.len(), found.truncated), (3, true));

        let big = json!({ "text": "x".repeat(REPLY_BYTES - 100) });
        let found = Found::capped(vec![big.clone(), big.clone(), big], 10, None);
        assert_eq!((found.docs.len(), found.truncated), (1, true));
    }

    #[test]
    fn a_value_is_masked_by_what_its_key_is_called() {
        let settings = Settings::default();
        let read = |key: &str, value: Value| {
            finish_key(
                key,
                "string",
                -1,
                vec![value],
                Shape::One,
                (1, false),
                &settings,
            )
        };
        assert!(!read("session:1", json!("abc")).body["value"]
            .to_string()
            .contains("abc"));
        let cart = read("cart:1", json!("{\"email\":\"a@example.com\",\"n\":2}"));
        assert!(!cart.body.to_string().contains("a@example.com"));
        assert_eq!(cart.masked, ["value.email"]);
        assert_eq!(read("views:1", json!("42")).body["value"], "42");
        // A session kept as a hash stays readable, field by field.
        let hash = read("session:1", json!({ "user_id": "7", "token": "abc" }));
        assert_eq!(hash.body["value"]["user_id"], "7");
        assert_ne!(hash.body["value"]["token"], "abc");
    }
}
