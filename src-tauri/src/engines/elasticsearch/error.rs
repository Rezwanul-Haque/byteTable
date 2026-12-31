//! Elasticsearch error → [`AppError`] mapping.
//!
//! Elasticsearch answers a failure with JSON: `{"error": {"type", "reason",
//! "root_cause"}, "status"}`. The type and the reason are what a person looks
//! up, so they are passed through as `<type>: <reason>` and the renderer draws
//! the type apart from the reason. Two kinds carry a meaning of their own:
//!
//! - **a missing privilege** (`security_exception`, 401 or 403) is
//!   [`AppError::Unsupported`]. The reason names the privilege that grants the
//!   action, and the renderer turns the action off with it.
//! - **404** is [`AppError::NotFound`].
//!
//! A 403 is not always a privilege: writing to an index with a write block is a
//! `cluster_block_exception`, also 403. That one is the index's own setting, so
//! it stays [`AppError::Database`].

use std::error::Error as _;

use serde_json::Value;

use crate::shared::error::AppError;

/// Why no answer came back at all, in the words of what to change.
pub(super) fn map_connect_error(
    scheme: &str,
    host: &str,
    port: u16,
    err: &reqwest::Error,
) -> AppError {
    let mut chain = String::new();
    let mut cause = err.source();
    while let Some(e) = cause {
        chain.push_str(&e.to_string());
        chain.push('\n');
        cause = e.source();
    }
    AppError::Database(transport_sentence(
        scheme,
        host,
        port,
        &chain,
        err.is_timeout(),
    ))
}

fn transport_sentence(scheme: &str, host: &str, port: u16, chain: &str, timeout: bool) -> String {
    let at = format!("{host}:{port}");
    let has = |words: &[&str]| words.iter().any(|w| chain.contains(w));
    if timeout {
        return format!(
            "Timed out reaching Elasticsearch at {at}. \
             Check the host, the port, and that the node is running."
        );
    }
    if has(&["NotValidForName", "not valid for name"]) {
        return format!(
            "The certificate at {at} was made for another host name. \
             Connect with a name the certificate lists."
        );
    }
    if has(&["certificate", "UnknownIssuer", "CertExpired"]) {
        return format!(
            "The certificate at {at} is not trusted. For a self-managed cluster, choose its \
             http_ca.crt under CA certificate: it is in the config/certs folder of any node."
        );
    }
    if scheme == "https"
        && has(&[
            "InvalidContentType",
            "corrupt message",
            "InvalidMessage",
            "wrong version",
        ])
    {
        return format!("{at} answers over http, not https. Change the protocol to http.");
    }
    if scheme == "http" && has(&["connection closed", "reset", "IncompleteMessage"]) {
        return format!(
            "{at} closed the connection. It most likely expects https: change the protocol to https."
        );
    }
    format!(
        "Could not reach Elasticsearch at {at}. \
         Check the host, the port, and the protocol (http or https)."
    )
}

/// `<type>: <reason>` from an error object, preferring the root cause: the
/// outer one is often only "all shards failed".
pub(super) fn describe(error: &Value) -> Option<String> {
    if let Some(text) = error.as_str() {
        return Some(text.to_string());
    }
    let pair = |e: &Value| {
        let ty = e.get("type").and_then(Value::as_str)?;
        let reason = e.get("reason").and_then(Value::as_str).unwrap_or_default();
        Some(if reason.is_empty() {
            ty.to_string()
        } else {
            format!("{ty}: {reason}")
        })
    };
    let root = error
        .get("root_cause")
        .and_then(|r| r.get(0))
        .and_then(pair);
    // A document that does not fit its mapping says which value broke it only
    // in `caused_by`.
    let detail = error
        .get("caused_by")
        .and_then(|c| c.get("reason"))
        .and_then(Value::as_str);
    let said = root.or_else(|| pair(error))?;
    Some(match detail {
        Some(d) if !said.contains(d) => format!("{said} ({d})"),
        _ => said,
    })
}

/// Map a non-2xx answer to the right [`AppError`] kind.
pub(super) fn map_status(status: u16, path: &str, body: &str) -> AppError {
    let parsed: Option<Value> = serde_json::from_str(body).ok();
    let error = parsed.as_ref().and_then(|v| v.get("error"));
    let said = error.and_then(describe);
    let privilege = said
        .as_deref()
        .is_some_and(|s| s.starts_with("security_exception"));
    match (status, said) {
        (401 | 403, Some(s)) if privilege => AppError::Unsupported(s),
        (401 | 403, None) => AppError::Unsupported(format!(
            "Elasticsearch refused the request to '{path}' (HTTP {status})."
        )),
        (404, Some(s)) => AppError::NotFound(s),
        (404, None) => AppError::NotFound(format!("Elasticsearch has no '{path}'.")),
        (_, Some(s)) => AppError::Database(s),
        (_, None) => AppError::Database(format!(
            "Elasticsearch rejected the request to '{path}' (HTTP {status})."
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_missing_privilege_is_unsupported_and_keeps_its_name() {
        let body = json!({ "error": { "root_cause": [{ "type": "security_exception",
            "reason": "action [indices:admin/delete] is unauthorized for API key id [k], this action is granted by the index privileges [delete_index,manage,all]" }],
            "type": "security_exception", "reason": "x" }, "status": 403 });
        let err = map_status(403, "/orders", &body.to_string());
        assert!(matches!(err, AppError::Unsupported(_)));
        assert!(err.to_string().contains("delete_index"));
    }

    #[test]
    fn a_write_block_is_not_a_missing_privilege() {
        let body = json!({ "error": { "type": "cluster_block_exception",
            "reason": "index [orders] blocked by: [FORBIDDEN/8/index write (api)];" }, "status": 403 });
        let err = map_status(403, "/orders/_doc/1", &body.to_string());
        assert!(matches!(err, AppError::Database(_)));
        assert!(err.to_string().starts_with("cluster_block_exception: "));
    }

    #[test]
    fn the_root_cause_is_said_rather_than_all_shards_failed() {
        let error = json!({ "root_cause": [{ "type": "query_shard_exception", "reason": "No mapping found for [x]" }],
            "type": "search_phase_execution_exception", "reason": "all shards failed" });
        assert_eq!(
            describe(&error).unwrap(),
            "query_shard_exception: No mapping found for [x]"
        );
    }

    #[test]
    fn a_value_that_does_not_fit_says_which() {
        let error = json!({ "root_cause": [{ "type": "document_parsing_exception", "reason": "failed to parse field [total]" }],
            "type": "document_parsing_exception", "reason": "failed to parse field [total]",
            "caused_by": { "type": "number_format_exception", "reason": "For input string: \"abc\"" } });
        assert_eq!(
            describe(&error).unwrap(),
            "document_parsing_exception: failed to parse field [total] (For input string: \"abc\")"
        );
    }

    #[test]
    fn a_missing_index_is_not_found() {
        let body = json!({ "error": { "type": "index_not_found_exception", "reason": "no such index [nope]" }, "status": 404 });
        let err = map_status(404, "/nope", &body.to_string());
        assert!(matches!(err, AppError::NotFound(_)));
        assert!(err.to_string().contains("no such index [nope]"));
    }

    #[test]
    fn each_transport_failure_says_what_to_change() {
        let say = |scheme: &str, chain: &str| transport_sentence(scheme, "h", 9200, chain, false);
        assert!(say("https", "invalid peer certificate: UnknownIssuer").contains("http_ca.crt"));
        assert!(say(
            "https",
            "invalid peer certificate: certificate not valid for name \"h\""
        )
        .contains("another host name"));
        assert!(say(
            "https",
            "received corrupt message of type InvalidContentType"
        )
        .contains("protocol to http."));
        assert!(
            say("http", "connection closed before message completed").contains("protocol to https")
        );
        assert!(say("http", "Connection refused").contains("Could not reach"));
        assert!(transport_sentence("http", "h", 1, "", true).contains("Timed out"));
    }
}
