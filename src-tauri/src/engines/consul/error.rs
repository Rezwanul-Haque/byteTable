//! Consul error → [`AppError`] mapping (complete, human sentences; never a raw
//! status code or a driver Debug dump).
//!
//! Consul answers a failure with a plain-text body (`Permission denied`,
//! `ACL support disabled`) and an HTTP status. The status carries the meaning:
//!
//! - **401 / 403** → [`AppError::Unsupported`]. A token that may read keys but
//!   not sessions or ACL is the ordinary case, and `Unsupported` is the kind
//!   the renderer branches on to show "this token cannot read …" in place of
//!   the view rather than an error toast.
//! - **404** → [`AppError::NotFound`].
//! - everything else → [`AppError::Database`] with the server's own text.

use crate::shared::error::AppError;

/// Human sentence for a transport failure (host unreachable / timed out).
pub(super) fn map_connect_error(host: &str, port: u16, err: &reqwest::Error) -> AppError {
    if err.is_timeout() {
        AppError::Database(format!(
            "Timed out reaching the Consul agent at {host}:{port}. \
             Check the host, the port, and that the agent is running."
        ))
    } else {
        AppError::Database(format!(
            "Could not reach the Consul agent at {host}:{port}. \
             Check the host, the port, and the protocol (http vs https)."
        ))
    }
}

/// Consul's error text, trimmed. It is plain text, not JSON.
pub(super) fn server_message(body: &str) -> String {
    body.trim().to_string()
}

/// Map a non-2xx response to the right [`AppError`] kind. `what` says what was
/// being done, as it reads after "to" ("read sessions", "write this key").
pub(super) fn map_status(status: u16, path: &str, body: &str, what: &str) -> AppError {
    let message = server_message(body);
    match status {
        401 | 403 => {
            if message.contains("ACL support disabled") {
                AppError::Unsupported(format!(
                    "ACLs are turned off on this Consul agent, so there is nothing to {what}."
                ))
            } else {
                AppError::Unsupported(format!(
                    "This ACL token is not allowed to {what}. Reconnect with a token whose \
                     policy grants it."
                ))
            }
        }
        404 => AppError::NotFound(format!("Consul has no '{path}'.")),
        _ if message.is_empty() => AppError::Database(format!(
            "The Consul agent rejected the request to '{path}' (HTTP {status})."
        )),
        _ => AppError::Database(message),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_refused_token_is_unsupported_and_says_what_it_could_not_do() {
        let err = map_status(
            403,
            "/v1/session/list",
            "Permission denied",
            "read sessions",
        );
        assert!(matches!(err, AppError::Unsupported(_)));
        assert!(err.to_string().contains("read sessions"));
    }

    #[test]
    fn acls_turned_off_is_said_plainly() {
        let err = map_status(
            401,
            "/v1/acl/tokens",
            "ACL support disabled",
            "read ACL tokens",
        );
        assert!(matches!(err, AppError::Unsupported(_)));
        assert!(err.to_string().contains("turned off"));
    }

    #[test]
    fn a_missing_route_names_the_path() {
        let err = map_status(404, "/v1/nope", "", "read it");
        assert!(matches!(err, AppError::NotFound(_)));
        assert!(err.to_string().contains("/v1/nope"));
    }

    #[test]
    fn other_failures_pass_the_servers_own_text_through() {
        let err = map_status(
            500,
            "/v1/connect/intentions",
            "Connect must be enabled",
            "x",
        );
        assert_eq!(err.to_string(), "Connect must be enabled");
    }

    #[test]
    fn an_empty_body_falls_back_to_naming_the_status_and_path() {
        let err = map_status(502, "/v1/kv/a", "", "x");
        assert!(err.to_string().contains("502"));
        assert!(err.to_string().contains("/v1/kv/a"));
    }
}
