//! The write half of the Elasticsearch adapter.
//!
//! Every document write asks for a refresh of the shard it touched, so the
//! search the view runs next already finds it. That is right for one edit at a
//! time by hand, which is all ByteTable does here; it would be wrong for a load.

use async_trait::async_trait;
use serde_json::{json, Map, Value};

use crate::shared::error::AppError;
use crate::shared::index_store::{
    DocRef, DocWrite, Guard, HttpConsoleRequest, HttpConsoleResponse, IndexWriter, SettingsPatch,
    Written,
};

use super::http::encode;
use super::ElasticConnection;

fn with_params(path: String, routing: Option<&str>, guard: Option<Guard>) -> String {
    let mut out = path + "?refresh=true";
    if let Some(r) = routing {
        out.push_str(&format!("&routing={}", encode(r)));
    }
    if let Some(g) = guard {
        out.push_str(&format!(
            "&if_seq_no={}&if_primary_term={}",
            g.seq_no, g.primary_term
        ));
    }
    out
}

/// How a document write is sent. A new document uses `_create`, which refuses
/// an id that is taken, so adding one can never replace another.
fn document_request(doc: &DocWrite) -> (&'static str, String) {
    let index = encode(&doc.index);
    let routing = doc.routing.as_deref();
    match (&doc.id, doc.guard) {
        (Some(id), Some(guard)) => (
            "PUT",
            with_params(
                format!("/{index}/_doc/{}", encode(id)),
                routing,
                Some(guard),
            ),
        ),
        (Some(id), None) => (
            "PUT",
            with_params(format!("/{index}/_create/{}", encode(id)), routing, None),
        ),
        (None, _) => ("POST", with_params(format!("/{index}/_doc"), routing, None)),
    }
}

fn settings_body(patch: &SettingsPatch) -> Value {
    let mut out = Map::new();
    if let Some(n) = patch.replicas {
        out.insert("index.number_of_replicas".into(), json!(n));
    }
    if let Some(r) = &patch.refresh_interval {
        out.insert("index.refresh_interval".into(), json!(r));
    }
    if let Some(b) = patch.read_only {
        out.insert("index.blocks.write".into(), json!(b));
    }
    Value::Object(out)
}

#[async_trait]
impl IndexWriter for ElasticConnection {
    async fn write_document(&self, doc: &DocWrite) -> Result<Written, AppError> {
        let (method, path) = document_request(doc);
        let v = self.http.call(method, &path, Some(&doc.source)).await?;
        let text = |k: &str| {
            v.get(k)
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string()
        };
        Ok(Written {
            index: text("_index"),
            id: text("_id"),
            version: v.get("_version").and_then(Value::as_u64).unwrap_or(1),
            created: text("result") == "created",
        })
    }

    async fn delete_document(&self, doc: &DocRef) -> Result<(), AppError> {
        let path = with_params(
            format!("/{}/_doc/{}", encode(&doc.index), encode(&doc.id)),
            doc.routing.as_deref(),
            doc.guard,
        );
        self.http.call("DELETE", &path, None).await.map(|_| ())
    }

    async fn create_index(
        &self,
        name: &str,
        primaries: u32,
        replicas: u32,
    ) -> Result<(), AppError> {
        let body = json!({ "settings": { "index": {
            "number_of_shards": primaries, "number_of_replicas": replicas,
        } } });
        self.http
            .call("PUT", &format!("/{}", encode(name)), Some(&body))
            .await
            .map(|_| ())
    }

    async fn delete_index(&self, name: &str) -> Result<(), AppError> {
        self.http
            .call("DELETE", &format!("/{}", encode(name)), None)
            .await
            .map(|_| ())
    }

    async fn delete_stream(&self, name: &str) -> Result<(), AppError> {
        self.http
            .call("DELETE", &format!("/_data_stream/{}", encode(name)), None)
            .await
            .map(|_| ())
    }

    async fn set_open(&self, index: &str, open: bool) -> Result<(), AppError> {
        let op = if open { "_open" } else { "_close" };
        self.http
            .call("POST", &format!("/{}/{op}", encode(index)), None)
            .await
            .map(|_| ())
    }

    async fn put_settings(&self, index: &str, patch: &SettingsPatch) -> Result<(), AppError> {
        self.http
            .call(
                "PUT",
                &format!("/{}/_settings", encode(index)),
                Some(&settings_body(patch)),
            )
            .await
            .map(|_| ())
    }

    async fn put_fields(&self, index: &str, properties: Value) -> Result<(), AppError> {
        self.http
            .call(
                "PUT",
                &format!("/{}/_mapping", encode(index)),
                Some(&json!({ "properties": properties })),
            )
            .await
            .map(|_| ())
    }

    async fn set_alias(&self, index: &str, alias: &str, on: bool) -> Result<(), AppError> {
        let what = json!({ "index": index, "alias": alias });
        let action = if on {
            json!({ "add": what })
        } else {
            json!({ "remove": what })
        };
        self.http
            .call("POST", "/_aliases", Some(&json!({ "actions": [action] })))
            .await
            .map(|_| ())
    }

    async fn raw(&self, request: HttpConsoleRequest) -> Result<HttpConsoleResponse, AppError> {
        // The path is joined to the connection's own address. Without the
        // slash it could change the host the secret is sent to.
        if !request.path.starts_with('/') {
            return Err(AppError::Invalid(
                "a request path starts with a slash".into(),
            ));
        }
        let body = request.body.filter(|b| !b.trim().is_empty());
        let response = self.http.send(&request.method, &request.path, body).await?;
        Ok(HttpConsoleResponse {
            status: response.status,
            body: serde_json::from_str(&response.body)
                .unwrap_or_else(|_| Value::String(response.body.clone())),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn doc(id: Option<&str>, guard: Option<Guard>) -> DocWrite {
        DocWrite {
            index: "orders".into(),
            id: id.map(str::to_string),
            routing: None,
            source: json!({}),
            guard,
        }
    }

    #[test]
    fn an_edit_carries_the_version_it_was_read_at() {
        let guard = Guard {
            seq_no: 7,
            primary_term: 2,
        };
        assert_eq!(
            document_request(&doc(Some("a/b"), Some(guard))),
            (
                "PUT",
                "/orders/_doc/a%2Fb?refresh=true&if_seq_no=7&if_primary_term=2".to_string()
            )
        );
    }

    #[test]
    fn a_new_document_never_replaces_one() {
        assert_eq!(
            document_request(&doc(Some("1"), None)),
            ("PUT", "/orders/_create/1?refresh=true".to_string())
        );
        assert_eq!(
            document_request(&doc(None, None)),
            ("POST", "/orders/_doc?refresh=true".to_string())
        );
    }

    #[test]
    fn only_the_settings_that_change_are_sent() {
        let patch = SettingsPatch {
            read_only: Some(true),
            ..SettingsPatch::default()
        };
        assert_eq!(settings_body(&patch), json!({ "index.blocks.write": true }));
    }
}
