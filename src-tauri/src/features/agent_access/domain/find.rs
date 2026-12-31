//! What `find_documents` accepts, checked before anything is sent.
//!
//! One tool covers three engines whose query languages differ, so each checks
//! the parts it understands and refuses the rest by name: a filter silently
//! ignored would hand the agent documents it did not ask for.

use serde_json::Value;

use crate::shared::engine::Engine;
use crate::shared::mongo::IndexInfo;

/// One `find_documents` call, as the agent sent it.
#[derive(Debug, Clone, Default)]
pub struct FindArgs {
    /// Collection, index, data stream or alias.
    pub collection: String,
    /// MongoDB only: the database.
    pub schema: Option<String>,
    /// MongoDB filter, Elasticsearch query clause, or Typesense `filter_by`.
    pub filter: Option<Value>,
    /// Words to search for (Elasticsearch, Typesense).
    pub text: Option<String>,
    pub sort: Option<Value>,
    /// Top-level or dotted field names to return. Empty means all.
    pub fields: Vec<String>,
    pub limit: Option<usize>,
}

/// Keys that run code on the server: MongoDB's JavaScript operators and
/// Elasticsearch's scripts. None is needed to read a document.
const RUNS_CODE: &[&str] = &[
    "$where",
    "$function",
    "$accumulator",
    "script",
    "script_score",
    "_script",
    "script_fields",
    "runtime_mappings",
];

fn runs_code(value: &Value) -> Option<&str> {
    match value {
        Value::Object(map) => map.iter().find_map(|(key, inner)| {
            if RUNS_CODE.contains(&key.as_str()) {
                return Some(key.as_str());
            }
            runs_code(inner)
        }),
        Value::Array(items) => items.iter().find_map(runs_code),
        Value::String(text) => RUNS_CODE.contains(&text.as_str()).then_some(text.as_str()),
        _ => None,
    }
}

/// Check a call for one engine. `Err` is a sentence for the agent.
pub fn check(engine: Engine, args: &FindArgs) -> Result<(), String> {
    let name = engine.display_name();
    if args.collection.trim().is_empty() {
        return Err("find_documents needs a collection.".into());
    }
    match engine {
        Engine::Typesense => {
            if args.filter.as_ref().is_some_and(|f| !f.is_string()) {
                return Err(
                    "On Typesense, filter is a filter_by string such as \"price:>10\".".into(),
                );
            }
            if args.sort.as_ref().is_some_and(|s| !s.is_string()) {
                return Err("On Typesense, sort is a string such as \"price:desc\".".into());
            }
            // The name becomes part of a URL path.
            if !args
                .collection
                .chars()
                .all(|c| c.is_alphanumeric() || matches!(c, '_' | '-' | '.'))
                || args.collection.starts_with('.')
            {
                return Err("That is not a Typesense collection name.".into());
            }
        }
        Engine::Mongodb => {
            if args.text.is_some() {
                return Err("text is not available on MongoDB. Use filter.".into());
            }
            if args.filter.as_ref().is_some_and(|f| !f.is_object()) {
                return Err(
                    "On MongoDB, filter is an object such as {\"status\": \"paid\"}.".into(),
                );
            }
            if args.sort.as_ref().is_some_and(|s| !s.is_object()) {
                return Err("On MongoDB, sort is an object such as {\"created_at\": -1}.".into());
            }
            if args.fields.iter().any(|f| f.starts_with('$')) {
                return Err("fields takes plain field names.".into());
            }
            if args.collection.starts_with("system.")
                || args
                    .schema
                    .as_deref()
                    .is_some_and(|db| matches!(db.trim(), "admin" | "config" | "local"))
            {
                return Err("MongoDB's own system data is not available to agents.".into());
            }
        }
        _ => {
            if args.filter.as_ref().is_some_and(|f| !f.is_object()) {
                return Err(format!(
                    "On {name}, filter is one query clause such as {{\"term\": {{\"status\": \"paid\"}}}}."
                ));
            }
        }
    }
    let code = [&args.filter, &args.sort]
        .into_iter()
        .flatten()
        .find_map(runs_code);
    match code {
        Some(key) => Err(format!(
            "\"{key}\" runs code on the server and is not available to agents."
        )),
        None => Ok(()),
    }
}

/// Why the heavy-query guard refuses a MongoDB read of a collection holding
/// `count` documents. No plan is read: MongoDB's explain runs the query to
/// produce one. An unfiltered, unsorted read stops at its limit and passes.
pub fn heavy_mongo(
    count: u64,
    at_least: u64,
    filter: Option<&Value>,
    sort: Option<&Value>,
    indexes: &[IndexInfo],
) -> Option<String> {
    fn keys(value: Option<&Value>) -> Vec<&str> {
        value
            .and_then(Value::as_object)
            .map(|o| o.keys().map(String::as_str).collect())
            .unwrap_or_default()
    }
    let leads: Vec<&str> = indexes
        .iter()
        .filter_map(|i| i.keys.as_object()?.keys().next().map(String::as_str))
        .collect();
    let filter = keys(filter);
    let sort = keys(sort);
    if count < at_least || (filter.is_empty() && sort.is_empty()) {
        return None;
    }
    let indexed = filter.iter().any(|k| leads.contains(k))
        || (filter.is_empty() && sort.first().is_some_and(|k| leads.contains(k)));
    (!indexed).then(|| {
        format!(
            "This would read the whole collection (about {count} documents). Filter on an indexed \
             field (search shows them) and try again."
        )
    })
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn args(filter: Value) -> FindArgs {
        FindArgs {
            collection: "orders".into(),
            filter: Some(filter),
            ..FindArgs::default()
        }
    }

    #[test]
    fn each_engine_takes_its_own_filter_shape() {
        assert!(check(Engine::Mongodb, &args(json!({ "a": 1 }))).is_ok());
        assert!(check(Engine::Mongodb, &args(json!("a:1"))).is_err());
        assert!(check(Engine::Elasticsearch, &args(json!({ "term": { "a": 1 } }))).is_ok());
        assert!(check(Engine::Typesense, &args(json!("a:1"))).is_ok());
        assert!(check(Engine::Typesense, &args(json!({ "a": 1 }))).is_err());
    }

    #[test]
    fn code_is_refused_however_deep_it_sits() {
        for filter in [
            json!({ "$where": "sleep(1000)" }),
            json!({ "$or": [{ "a": 1 }, { "$expr": { "$function": {} } }] }),
        ] {
            assert!(check(Engine::Mongodb, &args(filter)).is_err());
        }
        let nested = json!({ "bool": { "must": [{ "script": { "script": "1" } }] } });
        assert!(check(Engine::Elasticsearch, &args(nested)).is_err());
        let sort = FindArgs {
            collection: "orders".into(),
            sort: Some(json!([{ "_script": {} }])),
            ..FindArgs::default()
        };
        assert!(check(Engine::Elasticsearch, &sort).is_err());
    }

    #[test]
    fn a_typesense_name_cannot_leave_its_path() {
        for name in ["../keys", "a/b", "a?x=1", "..", "a%2Fb"] {
            let call = FindArgs {
                collection: name.into(),
                ..FindArgs::default()
            };
            assert!(check(Engine::Typesense, &call).is_err(), "{name}");
        }
    }

    #[test]
    fn mongo_system_data_is_refused() {
        let call = FindArgs {
            collection: "system.users".into(),
            ..FindArgs::default()
        };
        assert!(check(Engine::Mongodb, &call).is_err());
        let call = FindArgs {
            collection: "x".into(),
            schema: Some("admin".into()),
            ..FindArgs::default()
        };
        assert!(check(Engine::Mongodb, &call).is_err());
    }

    #[test]
    fn a_large_collection_needs_an_index() {
        let indexes = [IndexInfo {
            name: "email_1".into(),
            keys: json!({ "email": 1 }),
            unique: None,
            sparse: None,
        }];
        let heavy = |count, filter: Value, sort: Option<Value>| {
            heavy_mongo(count, 1000, Some(&filter), sort.as_ref(), &indexes).is_some()
        };
        assert!(heavy(5000, json!({ "name": "x" }), None));
        assert!(!heavy(5000, json!({ "email": "x" }), None));
        assert!(!heavy(10, json!({ "name": "x" }), None));
        assert!(!heavy(5000, json!({}), None));
        assert!(heavy(5000, json!({}), Some(json!({ "name": 1 }))));
        assert!(!heavy(5000, json!({}), Some(json!({ "email": 1 }))));
    }
}
