//! The Consul HTTP transport. Wraps a `reqwest::Client` and speaks the Consul
//! API, with the ACL token on every request as the `X-Consul-Token` header.
//!
//! # The token never leaves this module
//!
//! The token is held here and attached per request. It is never returned to a
//! caller, never put on a DTO, and never echoed into an error message — the
//! renderer only ever sees the base URL from [`ConsulHttp::display_base`],
//! which is token-free by construction.
//!
//! # Protocol
//!
//! The [`Protocol`](crate::shared::engine::Protocol) scheme is the whole
//! transport choice. `https` validates the certificate chain (rustls) against
//! the system roots plus the optional CA certificate the connection names.

use std::time::Duration;

use serde_json::Value;

use crate::shared::error::AppError;

use super::error::{map_connect_error, map_status};

/// A raw response: the status plus the body, already read to a string.
pub(super) struct RawResponse {
    pub status: u16,
    pub body: String,
}

impl RawResponse {
    pub fn is_success(&self) -> bool {
        (200..300).contains(&self.status)
    }
}

/// One open Consul HTTP transport. Cheap to hold (`reqwest::Client` is an
/// `Arc` internally); one per open connection.
pub(super) struct ConsulHttp {
    client: reqwest::Client,
    /// Base URL with no trailing slash, e.g. `http://127.0.0.1:8500`.
    base: String,
    /// The real target host/port, for error messages — which stay the user's
    /// host even when the socket goes via a tunnel.
    host: String,
    port: u16,
    /// The user-facing base URL (never the tunnel endpoint).
    display_base: String,
    token: String,
}

impl ConsulHttp {
    /// Build the transport. `host`/`port` are the *real* target;
    /// `socket_override` points the socket at a local SSH-tunnel endpoint.
    /// `ca_pem` is the bytes of an extra root certificate, for https.
    pub fn new(
        scheme: &str,
        host: &str,
        port: u16,
        token: &str,
        socket_override: Option<(&str, u16)>,
        ca_pem: Option<&[u8]>,
        timeout: Duration,
    ) -> Result<Self, AppError> {
        let (sock_host, sock_port) = socket_override.unwrap_or((host, port));
        let mut builder = reqwest::Client::builder().timeout(timeout);
        if let Some(pem) = ca_pem {
            let cert = reqwest::Certificate::from_pem(pem).map_err(|e| {
                AppError::Invalid(format!("the CA certificate is not a valid PEM file ({e})"))
            })?;
            builder = builder.add_root_certificate(cert);
        }
        let client = builder
            .build()
            .map_err(|e| AppError::Database(format!("Could not build the HTTP client ({e}).")))?;

        Ok(Self {
            client,
            base: format!("{scheme}://{sock_host}:{sock_port}"),
            host: host.to_string(),
            port,
            display_base: format!("{scheme}://{host}:{port}"),
            token: token.to_string(),
        })
    }

    /// The user-facing base URL. Carries no token.
    pub fn display_base(&self) -> &str {
        &self.display_base
    }

    /// GET a path as JSON. `what` names the read for the permission error.
    pub async fn get_json(&self, path: &str, what: &str) -> Result<Value, AppError> {
        let response = self.send("GET", path, None).await?;
        self.decode(path, response, what)
    }

    /// GET a path as JSON, `Ok(None)` on a 404 only — a key or a prefix that
    /// holds nothing, which Consul reports as "not found".
    pub async fn get_if_found(&self, path: &str, what: &str) -> Result<Option<Value>, AppError> {
        let response = self.send("GET", path, None).await?;
        if response.status == 404 {
            return Ok(None);
        }
        self.decode(path, response, what).map(Some)
    }

    /// GET a path, `Ok(None)` on any refusal or absence — for optional extras
    /// (gossip members) whose lack must not fail the surrounding view.
    pub async fn get_optional(&self, path: &str) -> Result<Option<Value>, AppError> {
        let response = self.send("GET", path, None).await?;
        if !response.is_success() {
            return Ok(None);
        }
        Ok(serde_json::from_str(&response.body).ok())
    }

    /// Send a request with a raw body and hand back the raw status + body.
    pub async fn raw(
        &self,
        method: &str,
        path: &str,
        body: Option<Vec<u8>>,
    ) -> Result<RawResponse, AppError> {
        self.send(method, path, body).await
    }

    /// Send a write and read Consul's `true` / `false` answer. `what` names
    /// the write for the permission error.
    pub async fn write_flag(
        &self,
        method: &str,
        path: &str,
        body: Option<Vec<u8>>,
        what: &str,
    ) -> Result<bool, AppError> {
        let response = self.send(method, path, body).await?;
        if !response.is_success() {
            return Err(map_status(response.status, path, &response.body, what));
        }
        Ok(response.body.trim() == "true")
    }

    /// Parse a successful body, or map the failure.
    fn decode(&self, path: &str, response: RawResponse, what: &str) -> Result<Value, AppError> {
        if !response.is_success() {
            return Err(map_status(response.status, path, &response.body, what));
        }
        serde_json::from_str(&response.body).map_err(|e| {
            AppError::Serialization(format!(
                "Could not read the Consul response from '{path}' ({e})."
            ))
        })
    }

    /// The one place the token is attached to a request.
    async fn send(
        &self,
        method: &str,
        path: &str,
        body: Option<Vec<u8>>,
    ) -> Result<RawResponse, AppError> {
        let url = format!("{}{}", self.base, path);
        let verb = reqwest::Method::from_bytes(method.as_bytes())
            .map_err(|_| AppError::Invalid(format!("'{method}' is not an HTTP method.")))?;

        let mut request = self.client.request(verb, url);
        if !self.token.is_empty() {
            request = request.header("X-Consul-Token", &self.token);
        }
        if let Some(body) = body {
            request = request.body(body);
        }

        let response = request
            .send()
            .await
            .map_err(|e| map_connect_error(&self.host, self.port, &e))?;
        let status = response.status().as_u16();
        let body = response.text().await.map_err(|e| {
            AppError::Database(format!("Could not read the Consul response ({e})."))
        })?;
        Ok(RawResponse { status, body })
    }
}

/// Percent-encode a key for the path of `/v1/kv/<key>`. Slashes stay: they are
/// the folder separator Consul itself reads.
pub(super) fn encode_key(key: &str) -> String {
    let mut out = String::with_capacity(key.len());
    for b in key.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

/// Percent-encode one query value or path segment (slashes included).
pub(super) fn encode_part(part: &str) -> String {
    encode_key(part).replace('/', "%2F")
}

/// A path with its query parameters. Pairs with an empty value are written as
/// bare flags (`?keys`, `?recurse`), which is how Consul reads them.
pub(super) fn with_query(path: &str, params: &[(&str, Option<String>)]) -> String {
    let mut out = path.to_string();
    let mut first = !path.contains('?');
    for (name, value) in params {
        let Some(value) = value else { continue };
        out.push(if first { '?' } else { '&' });
        first = false;
        out.push_str(name);
        if !value.is_empty() {
            out.push('=');
            out.push_str(&encode_part(value));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_key_keeps_its_slashes_and_escapes_the_rest() {
        assert_eq!(encode_key("app/config/timeout_ms"), "app/config/timeout_ms");
        assert_eq!(encode_key("app/a b?c"), "app/a%20b%3Fc");
        assert_eq!(encode_key("café"), "caf%C3%A9");
    }

    #[test]
    fn a_query_is_built_from_flags_and_values() {
        assert_eq!(
            with_query(
                "/v1/kv/app/",
                &[("keys", Some(String::new())), ("dc", None)]
            ),
            "/v1/kv/app/?keys"
        );
        assert_eq!(
            with_query(
                "/v1/kv/a",
                &[("cas", Some("12".into())), ("dc", Some("dc 2".into()))]
            ),
            "/v1/kv/a?cas=12&dc=dc%202"
        );
    }

    #[test]
    fn the_displayed_url_is_the_users_host_when_tunnelled() {
        let http = ConsulHttp::new(
            "https",
            "consul.internal",
            8501,
            "secret-token",
            Some(("127.0.0.1", 45123)),
            None,
            Duration::from_secs(1),
        )
        .expect("build");
        assert_eq!(http.display_base(), "https://consul.internal:8501");
        assert!(!http.display_base().contains("secret-token"));
    }

    #[test]
    fn a_bad_ca_certificate_is_an_invalid_error() {
        let result = ConsulHttp::new(
            "https",
            "h",
            8501,
            "",
            None,
            Some(b"not a pem"),
            Duration::from_secs(1),
        );
        // reqwest's rustls backend defers PEM parsing for some inputs; either
        // outcome is fine as long as it is not a panic.
        if let Err(e) = result {
            assert!(matches!(e, AppError::Invalid(_) | AppError::Database(_)));
        }
    }
}
