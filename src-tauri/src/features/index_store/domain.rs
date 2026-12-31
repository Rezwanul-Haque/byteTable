//! Rules of the index-store slice. Pure.

use serde_json::{Map, Value};

use crate::shared::error::AppError;
use crate::shared::index_store::is_system_name;

/// Refuse a name that stands for more than the one index the user confirmed: a
/// wildcard, a list, or `_all`.
fn one_name(name: &str) -> Result<(), AppError> {
    let n = name.trim();
    if n.is_empty() || n.starts_with(['_', '-', '<']) || n.contains(['*', '?', ',']) {
        return Err(AppError::Invalid(format!(
            "'{name}' is not the name of one index"
        )));
    }
    Ok(())
}

/// Whether ByteTable will delete or close `name`. System indices belong to
/// Elasticsearch and Kibana: removing one can lock everybody out of the cluster.
pub fn may_remove(name: &str, action: &str) -> Result<(), AppError> {
    one_name(name)?;
    if is_system_name(name.trim()) {
        return Err(AppError::Invalid(format!(
            "'{name}' is a system index, so ByteTable will not {action} it"
        )));
    }
    Ok(())
}

/// Set the field at a dotted `path` in a document, or remove it when `value` is
/// null. A document may spell a path as levels (`{"a": {"b": 1}}`) or as one
/// dotted key (`{"a.b": 1}`), and Elasticsearch reads both alike, so the
/// spelling the document already uses is kept.
pub fn set_field(source: &mut Map<String, Value>, path: &str, value: Value) {
    let dots = || path.match_indices('.').map(|(i, _)| i);
    let level = dots().find(|&i| matches!(source.get(&path[..i]), Some(Value::Object(_))));
    if !source.contains_key(path) {
        if let Some(i) = level {
            if let Some(Value::Object(inner)) = source.get_mut(&path[..i]) {
                return set_field(inner, &path[i + 1..], value);
            }
        }
        if !value.is_null() {
            if let Some(i) = dots().next() {
                let mut inner = Map::new();
                set_field(&mut inner, &path[i + 1..], value);
                source.insert(path[..i].to_string(), Value::Object(inner));
                return;
            }
        }
    }
    if value.is_null() {
        source.remove(path);
    } else {
        source.insert(path.to_string(), value);
    }
}

/// Whether a console request only reads. Elasticsearch takes a body with a
/// search, so many clients send searches as POST; those endpoints still read.
/// Their place in the path matters: `POST /orders/_doc/_search` writes a
/// document whose id is `_search`.
pub fn request_is_read_only(method: &str, path: &str) -> bool {
    if crate::shared::readonly::http_method_is_read_only(method) {
        return true;
    }
    if !method.trim().eq_ignore_ascii_case("POST") {
        return false;
    }
    const READS: [&str; 7] = [
        "_search",
        "_count",
        "_msearch",
        "_mget",
        "_field_caps",
        "_analyze",
        "_eql",
    ];
    let path = path.split(['?', '#']).next().unwrap_or_default();
    let parts: Vec<&str> = path.split('/').filter(|p| !p.is_empty()).collect();
    match parts.as_slice() {
        [op] => READS.contains(op),
        [target, op] => !target.starts_with('_') && READS.contains(op),
        [target, "_validate", "query"] => !target.starts_with('_'),
        ["_cluster", "allocation", "explain"] => true,
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn system_indices_and_patterns_are_not_removed() {
        for name in [
            ".kibana_8.15.1_001",
            ".security-7",
            "*",
            "_all",
            "a,b",
            "logs-*",
            "",
        ] {
            assert!(may_remove(name, "delete").is_err(), "{name}");
        }
        assert!(may_remove("orders", "delete").is_ok());
        assert!(may_remove(".ds-logs-api-2026.09.25-000001", "delete").is_ok());
    }

    #[test]
    fn a_change_lands_where_the_document_keeps_the_field() {
        let after = |source: Value, path: &str, value: Value| {
            let mut m = source.as_object().unwrap().clone();
            set_field(&mut m, path, value);
            Value::Object(m)
        };
        assert_eq!(
            after(json!({ "a": { "b": 1, "c": 2 } }), "a.b", json!(9)),
            json!({ "a": { "b": 9, "c": 2 } })
        );
        assert_eq!(
            after(json!({ "a.b": 1 }), "a.b", json!(9)),
            json!({ "a.b": 9 })
        );
        assert_eq!(
            after(json!({ "a": { "b.c": 1 } }), "a.b.c", json!(9)),
            json!({ "a": { "b.c": 9 } })
        );
        assert_eq!(
            after(json!({}), "a.b.c", json!(9)),
            json!({ "a": { "b": { "c": 9 } } })
        );
        assert_eq!(
            after(json!({ "a": { "b": 1, "c": 2 } }), "a.b", Value::Null),
            json!({ "a": { "c": 2 } })
        );
        assert_eq!(
            after(json!({ "x": 1 }), "a.b", Value::Null),
            json!({ "x": 1 })
        );
    }

    #[test]
    fn a_posted_search_reads_and_everything_else_posted_writes() {
        for path in [
            "/orders/_search",
            "/_search?size=1",
            "/a,b/_count",
            "/orders/_validate/query",
        ] {
            assert!(request_is_read_only("POST", path), "{path}");
        }
        for path in [
            "/orders/_doc",
            "/orders/_doc/_search",
            "/_bulk",
            "/orders/_delete_by_query",
            "/_aliases",
            "/orders/_close",
            "/",
        ] {
            assert!(!request_is_read_only("POST", path), "{path}");
        }
        assert!(request_is_read_only("get", "/_cat/indices"));
        assert!(!request_is_read_only("DELETE", "/orders"));
        assert!(!request_is_read_only("PUT", "/orders/_search"));
    }
}
