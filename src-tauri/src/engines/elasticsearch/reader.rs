//! The read half of the Elasticsearch adapter: Elasticsearch's own payloads in,
//! the DTOs of [`crate::shared::index_store`] out.

use std::collections::{BTreeMap, HashMap, HashSet};

use async_trait::async_trait;
use serde_json::{json, Map, Value};

use crate::shared::error::AppError;
use crate::shared::index_store::{
    is_system_name, AliasInfo, AliasTarget, ClusterHealth, FieldInfo, Hit, IndexInfo, IndexReader,
    IndexSettings, NodeInfo, Overview, SearchPage, ShardFailure, ShardInfo, ShardMap, StreamInfo,
    TemplateInfo, TimeBounds, TimeBucket,
};

use super::error::describe;
use super::http::encode;
use super::ElasticConnection;

fn text(v: &Value, key: &str) -> Option<String> {
    v.get(key).and_then(Value::as_str).map(str::to_string)
}

/// A number, whether it came as one or as the text the cat API writes.
fn number<T: std::str::FromStr>(v: &Value, key: &str) -> Option<T> {
    match v.get(key)? {
        Value::String(s) => s.trim().parse().ok(),
        Value::Number(n) => n.to_string().parse().ok(),
        _ => None,
    }
}

fn percent(v: &Value, key: &str) -> Option<u32> {
    number::<f64>(v, key).map(|p| p.round() as u32)
}

fn list<'v>(v: &'v Value, key: &str) -> impl Iterator<Item = &'v Value> {
    v.get(key).and_then(Value::as_array).into_iter().flatten()
}

fn rows(v: Option<Value>) -> Vec<Value> {
    match v {
        Some(Value::Array(rows)) => rows,
        _ => Vec::new(),
    }
}

// ---------------------------------------------------------------------------
// Overview
// ---------------------------------------------------------------------------

fn health_of(v: &Value) -> ClusterHealth {
    let n = |k: &str| v.get(k).and_then(Value::as_u64).unwrap_or(0);
    ClusterHealth {
        status: text(v, "status").unwrap_or_default(),
        nodes: n("number_of_nodes"),
        data_nodes: n("number_of_data_nodes"),
        active_primary_shards: n("active_primary_shards"),
        active_shards: n("active_shards"),
        unassigned_shards: n("unassigned_shards"),
    }
}

fn streams_of(v: Option<&Value>) -> Vec<StreamInfo> {
    let Some(v) = v else { return Vec::new() };
    let mut out: Vec<StreamInfo> = list(v, "data_streams")
        .filter_map(|s| {
            let name = text(s, "name")?;
            Some(StreamInfo {
                timestamp: s
                    .get("timestamp_field")
                    .and_then(|t| text(t, "name"))
                    .unwrap_or_else(|| "@timestamp".into()),
                indices: list(s, "indices")
                    .filter_map(|i| text(i, "index_name"))
                    .collect(),
                template: text(s, "template"),
                policy: text(s, "ilm_policy"),
                retention: s.get("lifecycle").and_then(|l| text(l, "data_retention")),
                hidden: s.get("hidden").and_then(Value::as_bool).unwrap_or(false)
                    || name.starts_with('.'),
                system: s.get("system").and_then(Value::as_bool).unwrap_or(false)
                    || name.starts_with('.'),
                name,
            })
        })
        .collect();
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

fn aliases_of(v: Option<&Value>) -> Vec<AliasInfo> {
    let mut by_alias: BTreeMap<String, Vec<AliasTarget>> = BTreeMap::new();
    for (target, held) in v.and_then(Value::as_object).into_iter().flatten() {
        for (alias, how) in held
            .get("aliases")
            .and_then(Value::as_object)
            .into_iter()
            .flatten()
        {
            by_alias
                .entry(alias.clone())
                .or_default()
                .push(AliasTarget {
                    name: target.clone(),
                    write: how
                        .get("is_write_index")
                        .and_then(Value::as_bool)
                        .unwrap_or(false),
                });
        }
    }
    by_alias
        .into_iter()
        .map(|(name, mut targets)| {
            targets.sort_by(|a, b| a.name.cmp(&b.name));
            AliasInfo { name, targets }
        })
        .collect()
}

/// The indices, from the names (`_resolve/index`, which any reader may ask) and
/// the statistics (`_cat/indices`, which needs `monitor`). Either may be
/// missing; what the other says still counts.
fn indices_of(
    resolved: Option<&Value>,
    stats: Option<&[Value]>,
    streams: &[StreamInfo],
) -> Vec<IndexInfo> {
    let mut stream_of: HashMap<&str, &str> = HashMap::new();
    for s in streams {
        for i in &s.indices {
            stream_of.insert(i, &s.name);
        }
    }
    let mut out: BTreeMap<String, IndexInfo> = BTreeMap::new();
    let blank = |name: &str| IndexInfo {
        name: name.to_string(),
        open: true,
        health: None,
        docs: None,
        bytes: None,
        primaries: None,
        replicas: None,
        created: None,
        hidden: name.starts_with('.'),
        system: is_system_name(name),
        stream: stream_of.get(name).map(|s| s.to_string()),
    };
    for i in resolved.into_iter().flat_map(|r| list(r, "indices")) {
        let Some(name) = text(i, "name") else {
            continue;
        };
        let has = |a: &str| list(i, "attributes").any(|x| x.as_str() == Some(a));
        let base = blank(&name);
        out.insert(
            name,
            IndexInfo {
                open: !has("closed"),
                hidden: base.hidden || has("hidden"),
                system: base.system || has("system"),
                stream: base.stream.clone().or_else(|| text(i, "data_stream")),
                ..base
            },
        );
    }
    for row in stats.unwrap_or_default() {
        let Some(name) = text(row, "index") else {
            continue;
        };
        let info = out.entry(name.clone()).or_insert_with(|| blank(&name));
        info.open = row.get("status").and_then(Value::as_str) != Some("close");
        info.health = text(row, "health").map(|h| h.to_lowercase());
        info.docs = number(row, "docs.count");
        info.bytes = number(row, "store.size");
        info.primaries = number(row, "pri");
        info.replicas = number(row, "rep");
        info.created = number(row, "creation.date");
    }
    out.into_values().collect()
}

// ---------------------------------------------------------------------------
// Mapping
// ---------------------------------------------------------------------------

/// Types whose values are analysed text, matched word by word.
const TEXT_TYPES: [&str; 5] = [
    "text",
    "match_only_text",
    "annotated_text",
    "search_as_you_type",
    "semantic_text",
];

/// Types Elasticsearch keeps no sortable values for.
const UNSORTABLE: [&str; 14] = [
    "nested",
    "object",
    "geo_point",
    "geo_shape",
    "point",
    "shape",
    "binary",
    "completion",
    "dense_vector",
    "sparse_vector",
    "rank_feature",
    "rank_features",
    "percolator",
    "histogram",
];

fn flatten(properties: &Map<String, Value>, prefix: &str, nested: Option<&str>) -> Vec<FieldInfo> {
    let mut out = Vec::new();
    for (name, m) in properties {
        let path = if prefix.is_empty() {
            name.clone()
        } else {
            format!("{prefix}.{name}")
        };
        let inner = m.get("properties").and_then(Value::as_object);
        let ty = text(m, "type").unwrap_or_else(|| "object".to_string());
        let is_nested = ty == "nested";
        let group = |ty: &str| FieldInfo {
            path: path.clone(),
            ty: ty.to_string(),
            keyword: false,
            analyzer: None,
            nested: nested.map(str::to_string),
            group: true,
            sortable: false,
        };
        if is_nested {
            out.push(group("nested"));
        } else if ty == "object" && inner.is_none_or(Map::is_empty) {
            // Nothing below it is mapped, so this line is all there is to show.
            out.push(group("object"));
            continue;
        }
        if let Some(inner) = inner {
            let within = if is_nested {
                Some(path.as_str())
            } else {
                nested
            };
            out.extend(flatten(inner, &path, within));
            continue;
        }
        if is_nested {
            continue;
        }
        let is_text = TEXT_TYPES.contains(&ty.as_str());
        let keyword = m
            .get("fields")
            .and_then(|f| f.get("keyword"))
            .and_then(|k| k.get("type"))
            .and_then(Value::as_str)
            == Some("keyword");
        let has_values = m.get("doc_values").and_then(Value::as_bool) != Some(false);
        out.push(FieldInfo {
            analyzer: is_text
                .then(|| text(m, "analyzer").unwrap_or_else(|| "standard".to_string())),
            sortable: nested.is_none()
                && if is_text {
                    keyword
                } else {
                    has_values && !UNSORTABLE.contains(&ty.as_str())
                },
            path,
            ty,
            keyword,
            nested: nested.map(str::to_string),
            group: false,
        });
    }
    out
}

/// The fields of every index in a `_mapping` answer, each listed once. The
/// newest index comes first, so where two disagree about a type, the one new
/// documents follow wins.
fn fields_of(mappings: &Value) -> Vec<FieldInfo> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    let mut indices: Vec<_> = mappings.as_object().into_iter().flatten().collect();
    indices.sort_by(|a, b| b.0.cmp(a.0));
    for (_, index) in indices {
        let Some(properties) = index
            .get("mappings")
            .and_then(|m| m.get("properties"))
            .and_then(Value::as_object)
        else {
            continue;
        };
        for f in flatten(properties, "", None) {
            if seen.insert(f.path.clone()) {
                out.push(f);
            }
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

fn hit_of(h: &Value) -> Option<Hit> {
    Some(Hit {
        index: text(h, "_index")?,
        id: text(h, "_id")?,
        routing: text(h, "_routing"),
        version: h.get("_version").and_then(Value::as_u64),
        seq_no: h.get("_seq_no").and_then(Value::as_i64),
        primary_term: h.get("_primary_term").and_then(Value::as_i64),
        score: h.get("_score").and_then(Value::as_f64),
        source: h
            .get("_source")
            .cloned()
            .unwrap_or_else(|| Value::Object(Map::new())),
    })
}

fn page_of(v: &Value) -> SearchPage {
    let hits = v.get("hits");
    let total = hits.and_then(|h| h.get("total"));
    let shards = v.get("_shards");
    let failed = shards
        .and_then(|s| s.get("failed"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    SearchPage {
        hits: hits
            .into_iter()
            .flat_map(|h| list(h, "hits"))
            .filter_map(hit_of)
            .collect(),
        total: total
            .and_then(|t| t.get("value"))
            .and_then(Value::as_u64)
            .unwrap_or(0),
        at_least: total
            .and_then(|t| t.get("relation"))
            .and_then(Value::as_str)
            == Some("gte"),
        took_ms: v.get("took").and_then(Value::as_u64).unwrap_or(0),
        failure: (failed > 0).then(|| ShardFailure {
            failed,
            total: shards
                .and_then(|s| s.get("total"))
                .and_then(Value::as_u64)
                .unwrap_or(failed),
            reason: shards
                .and_then(|s| s.get("failures"))
                .and_then(|f| f.get(0))
                .and_then(|f| f.get("reason"))
                .and_then(describe)
                .unwrap_or_default(),
        }),
    }
}

fn search_path(name: &str, skip_closed: bool) -> String {
    format!(
        "/{}/_search{}",
        encode(name),
        if skip_closed {
            "?ignore_unavailable=true"
        } else {
            ""
        }
    )
}

/// A search that only wants its aggregations.
fn aggregate(query: Option<Value>, aggs: Value) -> Value {
    let mut body = json!({ "size": 0, "track_total_hits": false, "aggs": aggs });
    if let Some(q) = query {
        body["query"] = q;
    }
    body
}

// ---------------------------------------------------------------------------
// Shards and nodes
// ---------------------------------------------------------------------------

/// Why a shard has no node, in one paragraph: the overall verdict, or the
/// reasons the nodes gave, which say more.
fn allocation_reason(v: &Value) -> Option<String> {
    let mut said: Vec<String> = Vec::new();
    for node in list(v, "node_allocation_decisions") {
        for d in list(node, "deciders") {
            if d.get("decision").and_then(Value::as_str) != Some("NO") {
                continue;
            }
            // The same-shard rule names one copy per node; say it once.
            let line = if text(d, "decider").as_deref() == Some("same_shard") {
                "Every node that could take it already holds a copy of this shard.".to_string()
            } else {
                text(d, "explanation").unwrap_or_default()
            };
            if !line.is_empty() && !said.contains(&line) {
                said.push(line);
            }
        }
    }
    if said.is_empty() {
        return text(v, "allocate_explanation");
    }
    Some(said.join(" "))
}

/// The letters of `node.role`, as the names people use.
fn roles_of(letters: &str) -> Vec<String> {
    let named = [
        ('m', "master"),
        ('v', "voting only"),
        ('d', "data"),
        ('s', "data content"),
        ('h', "data hot"),
        ('w', "data warm"),
        ('c', "data cold"),
        ('f', "data frozen"),
        ('i', "ingest"),
        ('l', "ml"),
        ('t', "transform"),
        ('r', "remote client"),
    ];
    // A plain data node holds every tier: naming each says nothing more.
    let plain = letters.contains('d');
    let roles: Vec<String> = named
        .iter()
        .filter(|(c, name)| letters.contains(*c) && !(plain && name.starts_with("data ")))
        .map(|(_, name)| name.to_string())
        .collect();
    if roles.is_empty() {
        vec!["coordinating only".to_string()]
    } else {
        roles
    }
}

fn templates_of(v: Option<&Value>) -> Vec<TemplateInfo> {
    let mut out: Vec<TemplateInfo> = v
        .into_iter()
        .flat_map(|v| list(v, "index_templates"))
        .filter_map(|t| {
            let name = text(t, "name")?;
            let body = t.get("index_template")?;
            let patterns = match body.get("index_patterns") {
                Some(Value::String(p)) => vec![p.clone()],
                _ => list(body, "index_patterns")
                    .filter_map(|p| p.as_str().map(str::to_string))
                    .collect(),
            };
            Some(TemplateInfo {
                patterns,
                data_stream: body.get("data_stream").is_some(),
                priority: body.get("priority").and_then(Value::as_i64),
                policy: body
                    .pointer("/template/settings/index/lifecycle/name")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                managed: name.starts_with('.')
                    || body
                        .pointer("/_meta/managed")
                        .and_then(Value::as_bool)
                        .unwrap_or(false),
                name,
            })
        })
        .collect();
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

fn settings_of(v: &Value) -> IndexSettings {
    let flat = v
        .as_object()
        .and_then(|o| o.values().next())
        .and_then(|i| i.get("settings"))
        .cloned()
        .unwrap_or(Value::Null);
    IndexSettings {
        replicas: number(&flat, "index.number_of_replicas").unwrap_or(0),
        refresh_interval: text(&flat, "index.refresh_interval").unwrap_or_else(|| "1s".to_string()),
        read_only: match flat.get("index.blocks.write") {
            Some(Value::Bool(b)) => *b,
            Some(Value::String(s)) => s == "true",
            _ => false,
        },
    }
}

#[async_trait]
impl IndexReader for ElasticConnection {
    async fn overview(&self) -> Result<Overview, AppError> {
        let http = &self.http;
        let (health, resolved, stats, streams, aliases) = tokio::try_join!(
            http.get_optional("/_cluster/health"),
            http.get_optional("/_resolve/index/*?expand_wildcards=all"),
            http.get_optional(
                "/_cat/indices?format=json&bytes=b&expand_wildcards=all\
                 &h=health,status,index,pri,rep,docs.count,store.size,creation.date"
            ),
            http.get_optional("/_data_stream?expand_wildcards=all"),
            http.get_optional("/_alias?expand_wildcards=all"),
        )?;
        if resolved.is_none() && stats.is_none() {
            // Neither may be read. Ask again for the refusal itself: it names
            // the privilege that is missing.
            http.get("/_resolve/index/*?expand_wildcards=all").await?;
        }
        let streams = streams_of(streams.as_ref());
        let stats = stats.map(|s| rows(Some(s)));
        Ok(Overview {
            cluster: self.cluster.clone(),
            health: health.as_ref().map(health_of),
            indices: indices_of(resolved.as_ref(), stats.as_deref(), &streams),
            aliases: aliases_of(aliases.as_ref()),
            streams,
        })
    }

    async fn fields(&self, name: &str) -> Result<Vec<FieldInfo>, AppError> {
        let v = self
            .http
            .get(&format!("/{}/_mapping", encode(name)))
            .await?;
        Ok(fields_of(&v))
    }

    async fn search(
        &self,
        name: &str,
        body: Value,
        skip_closed: bool,
    ) -> Result<SearchPage, AppError> {
        let path = search_path(name, skip_closed);
        let v = self.http.call("POST", &path, Some(&body)).await?;
        Ok(page_of(&v))
    }

    async fn time_bounds(
        &self,
        name: &str,
        query: Option<Value>,
        field: &str,
        skip_closed: bool,
    ) -> Result<Option<TimeBounds>, AppError> {
        let body = aggregate(
            query,
            json!({ "from": { "min": { "field": field } }, "to": { "max": { "field": field } } }),
        );
        let path = search_path(name, skip_closed);
        let v = self.http.call("POST", &path, Some(&body)).await?;
        let at = |k: &str| {
            v.pointer(&format!("/aggregations/{k}/value"))
                .and_then(Value::as_f64)
                .map(|n| n as i64)
        };
        Ok(at("from")
            .zip(at("to"))
            .map(|(from, to)| TimeBounds { from, to }))
    }

    async fn histogram(
        &self,
        name: &str,
        query: Option<Value>,
        field: &str,
        interval: &str,
        skip_closed: bool,
    ) -> Result<Vec<TimeBucket>, AppError> {
        let body = aggregate(
            query,
            json!({ "bars": { "date_histogram": { "field": field, "fixed_interval": interval } } }),
        );
        let path = search_path(name, skip_closed);
        let v = self.http.call("POST", &path, Some(&body)).await?;
        Ok(v.pointer("/aggregations/bars/buckets")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|b| {
                Some(TimeBucket {
                    t: b.get("key")?.as_i64()?,
                    count: b.get("doc_count")?.as_u64()?,
                })
            })
            .collect())
    }

    async fn document(
        &self,
        index: &str,
        id: &str,
        routing: Option<&str>,
    ) -> Result<Option<Hit>, AppError> {
        let mut path = format!("/{}/_doc/{}", encode(index), encode(id));
        if let Some(r) = routing {
            path.push_str(&format!("?routing={}", encode(r)));
        }
        match self.http.get(&path).await {
            Ok(v) => Ok(hit_of(&v)),
            Err(AppError::NotFound(_)) => Ok(None),
            Err(e) => Err(e),
        }
    }

    async fn shards(&self, name: &str) -> Result<ShardMap, AppError> {
        let v = self
            .http
            .get(&format!(
                "/_cat/shards/{}?format=json&bytes=b&h=index,shard,prirep,state,docs,store,node",
                encode(name)
            ))
            .await?;
        let shards: Vec<ShardInfo> = rows(Some(v))
            .iter()
            .filter_map(|s| {
                Some(ShardInfo {
                    index: text(s, "index")?,
                    shard: number(s, "shard")?,
                    primary: text(s, "prirep")?.starts_with('p'),
                    state: text(s, "state")?,
                    docs: number(s, "docs"),
                    bytes: number(s, "store"),
                    // A moving shard reads "from -> ip id to"; it is still on
                    // the first one.
                    node: text(s, "node").and_then(|n| n.split(" -> ").next().map(str::to_string)),
                })
            })
            .collect();
        let reason = match shards.iter().find(|s| s.state == "UNASSIGNED") {
            None => None,
            Some(s) => {
                let ask = json!({ "index": s.index, "shard": s.shard, "primary": s.primary });
                // The reason is an extra: without it the map is still right.
                self.http
                    .call("POST", "/_cluster/allocation/explain", Some(&ask))
                    .await
                    .ok()
                    .and_then(|v| allocation_reason(&v))
            }
        };
        Ok(ShardMap { shards, reason })
    }

    async fn nodes(&self) -> Result<Vec<NodeInfo>, AppError> {
        let nodes = self
            .http
            .get(
                "/_cat/nodes?format=json\
                 &h=name,ip,node.role,master,heap.percent,disk.used_percent,cpu,uptime",
            )
            .await?;
        let held: HashMap<String, u32> = rows(
            self.http
                .get_optional("/_cat/allocation?format=json&h=node,shards")
                .await?,
        )
        .iter()
        .filter_map(|r| Some((text(r, "node")?, number(r, "shards")?)))
        .collect();
        let mut out: Vec<NodeInfo> = rows(Some(nodes))
            .iter()
            .filter_map(|n| {
                let name = text(n, "name")?;
                Some(NodeInfo {
                    ip: text(n, "ip").unwrap_or_default(),
                    roles: roles_of(&text(n, "node.role").unwrap_or_default()),
                    master: text(n, "master").as_deref() == Some("*"),
                    heap_percent: percent(n, "heap.percent"),
                    disk_percent: percent(n, "disk.used_percent"),
                    cpu_percent: percent(n, "cpu"),
                    uptime: text(n, "uptime").unwrap_or_default(),
                    shards: held.get(&name).copied(),
                    name,
                })
            })
            .collect();
        out.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(out)
    }

    async fn templates(&self) -> Result<Vec<TemplateInfo>, AppError> {
        let v = self.http.get("/_index_template").await?;
        Ok(templates_of(Some(&v)))
    }

    async fn settings(&self, index: &str) -> Result<IndexSettings, AppError> {
        let v = self
            .http
            .get(&format!("/{}/_settings?flat_settings=true", encode(index)))
            .await?;
        Ok(settings_of(&v))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stream() -> Value {
        json!({ "data_streams": [{
            "name": "logs-api", "timestamp_field": { "name": "@timestamp" },
            "indices": [{ "index_name": ".ds-logs-api-000001" }, { "index_name": ".ds-logs-api-000002" }],
            "template": "logs", "ilm_policy": "logs-30d", "hidden": false, "system": false
        }] })
    }

    #[test]
    fn names_and_statistics_are_joined() {
        let resolved = json!({ "indices": [
            { "name": "orders", "attributes": ["open"] },
            { "name": "old", "attributes": ["closed"] },
            { "name": ".security-7", "attributes": ["hidden", "open", "system"] },
            { "name": ".ds-logs-api-000002", "attributes": ["hidden", "open"], "data_stream": "logs-api" }
        ] });
        let stats = vec![
            json!({ "health": "yellow", "status": "open", "index": "orders", "pri": "3",
            "rep": "1", "docs.count": "96", "store.size": "2048", "creation.date": "1798692862196" }),
        ];
        let streams = streams_of(Some(&stream()));
        let all = indices_of(Some(&resolved), Some(&stats), &streams);
        let find = |n: &str| all.iter().find(|i| i.name == n).unwrap();
        let orders = find("orders");
        assert_eq!(orders.health.as_deref(), Some("yellow"));
        assert_eq!(
            (orders.docs, orders.bytes, orders.primaries, orders.replicas),
            (Some(96), Some(2048), Some(3), Some(1))
        );
        assert!(!find("old").open);
        assert!(find(".security-7").system);
        let backing = find(".ds-logs-api-000002");
        assert!(backing.hidden && !backing.system);
        assert_eq!(backing.stream.as_deref(), Some("logs-api"));
    }

    #[test]
    fn indices_are_still_listed_when_statistics_are_refused() {
        let resolved = json!({ "indices": [{ "name": "orders", "attributes": ["open"] }] });
        let all = indices_of(Some(&resolved), None, &[]);
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].docs, None);
        assert_eq!(all[0].health, None);
    }

    #[test]
    fn an_alias_lists_each_target_and_which_one_takes_writes() {
        let v = json!({
            "products-v3": { "aliases": { "products": { "is_write_index": true }, "all": {} } },
            "orders": { "aliases": { "all": {} } }
        });
        let a = aliases_of(Some(&v));
        assert_eq!(a.len(), 2);
        assert_eq!(a[0].name, "all");
        assert_eq!(a[0].targets.len(), 2);
        assert!(a[1].targets[0].write);
    }

    #[test]
    fn a_mapping_is_flattened_with_what_each_field_can_do() {
        let v = json!({ "orders": { "mappings": { "properties": {
            "name": { "type": "text", "analyzer": "english", "fields": { "keyword": { "type": "keyword" } } },
            "note": { "type": "text" },
            "customer": { "properties": { "email": { "type": "keyword" } } },
            "items": { "type": "nested", "properties": { "sku": { "type": "keyword" } } },
            "blob": { "type": "object", "enabled": false },
            "raw": { "type": "keyword", "doc_values": false },
            "total": { "type": "scaled_float", "scaling_factor": 100 }
        } } } });
        let all = fields_of(&v);
        let find = |p: &str| all.iter().find(|f| f.path == p).unwrap();
        assert_eq!(find("name").analyzer.as_deref(), Some("english"));
        assert!(find("name").keyword && find("name").sortable);
        assert_eq!(find("note").analyzer.as_deref(), Some("standard"));
        assert!(!find("note").sortable);
        assert_eq!(find("customer.email").nested, None);
        // An object with mapped fields is only its fields.
        assert!(!all.iter().any(|f| f.path == "customer"));
        assert!(find("items").group);
        assert_eq!(find("items.sku").nested.as_deref(), Some("items"));
        assert!(!find("items.sku").sortable);
        assert!(find("blob").group);
        assert!(!find("raw").sortable);
        assert!(find("total").sortable);
    }

    #[test]
    fn fields_behind_an_alias_are_listed_once_and_the_newest_type_wins() {
        let v = json!({
            "p-v2": { "mappings": { "properties": { "sku": { "type": "text" }, "old": { "type": "long" } } } },
            "p-v3": { "mappings": { "properties": { "sku": { "type": "keyword" } } } }
        });
        let all = fields_of(&v);
        assert_eq!(all.len(), 2);
        assert_eq!(all.iter().find(|f| f.path == "sku").unwrap().ty, "keyword");
    }

    #[test]
    fn a_page_carries_versions_and_shard_failures() {
        let v = json!({ "took": 3,
            "_shards": { "total": 5, "failed": 2, "failures": [{ "reason": { "type": "query_shard_exception", "reason": "No mapping" } }] },
            "hits": { "total": { "value": 10000, "relation": "gte" }, "hits": [
                { "_index": "orders", "_id": "1", "_version": 4, "_seq_no": 9, "_primary_term": 1, "_score": 1.5, "_source": { "a": 1 } }
            ] } });
        let p = page_of(&v);
        assert!(p.at_least);
        assert_eq!(p.hits[0].seq_no, Some(9));
        let failure = p.failure.unwrap();
        assert_eq!((failure.failed, failure.total), (2, 5));
        assert_eq!(failure.reason, "query_shard_exception: No mapping");
    }

    #[test]
    fn the_reason_a_copy_is_unplaced_is_said_once() {
        let same =
            json!({ "decider": "same_shard", "decision": "NO", "explanation": "a copy [[x][0]]" });
        let v = json!({ "allocate_explanation": "general", "node_allocation_decisions": [
            { "deciders": [same] }, { "deciders": [same] },
            { "deciders": [{ "decider": "disk_threshold", "decision": "NO", "explanation": "the node is above the high watermark" }] }
        ] });
        assert_eq!(
            allocation_reason(&v).unwrap(),
            "Every node that could take it already holds a copy of this shard. \
             the node is above the high watermark"
        );
        assert_eq!(
            allocation_reason(&json!({ "allocate_explanation": "general" })).unwrap(),
            "general"
        );
    }

    #[test]
    fn node_roles_are_named() {
        assert_eq!(
            roles_of("cdfhilmrstw"),
            [
                "master",
                "data",
                "ingest",
                "ml",
                "transform",
                "remote client"
            ]
        );
        assert_eq!(roles_of("hs"), ["data content", "data hot"]);
        assert_eq!(roles_of("-"), ["coordinating only"]);
    }

    #[test]
    fn settings_fall_back_to_elasticsearchs_defaults() {
        let s = settings_of(&json!({ "o": { "settings": { "index.number_of_replicas": "2" } } }));
        assert_eq!(s.replicas, 2);
        assert_eq!(s.refresh_interval, "1s");
        assert!(!s.read_only);
        let s = settings_of(
            &json!({ "o": { "settings": { "index.blocks.write": "true", "index.refresh_interval": "-1" } } }),
        );
        assert!(s.read_only);
        assert_eq!(s.refresh_interval, "-1");
    }

    #[test]
    fn templates_say_which_came_with_elasticsearch() {
        let t = templates_of(Some(&json!({ "index_templates": [
            { "name": "logs", "index_template": { "index_patterns": ["logs-*-*"], "priority": 100, "_meta": { "managed": true }, "data_stream": {} } },
            { "name": "audit", "index_template": { "index_patterns": ["audit-*"], "template": { "settings": { "index": { "lifecycle": { "name": "p" } } } } } }
        ] })));
        assert_eq!(t[0].name, "audit");
        assert!(!t[0].managed && t[1].managed && t[1].data_stream);
        assert_eq!(t[0].policy.as_deref(), Some("p"));
    }
}
