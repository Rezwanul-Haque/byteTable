//! The Elasticsearch HTTP transport: a `reqwest::Client` that signs every
//! request with the connection's `Authorization` header.
//!
//! # The secret never leaves this module
//!
//! The header value is built once and attached per request. It is never
//! returned, never put on a DTO, and never echoed into an error. The renderer
//! only sees [`ElasticHttp::display_base`].

use std::net::{IpAddr, SocketAddr};
use std::time::Duration;

use base64::Engine as _;
use reqwest::header::{HeaderValue, AUTHORIZATION, CONTENT_TYPE};
use serde_json::Value;

use crate::shared::engine::ElasticAuth;
use crate::shared::error::AppError;

use super::error::{map_connect_error, map_status};

/// Per-request timeout. A search over a large data stream is the slowest thing
/// the workspace asks for.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);

/// A raw response: the status, the body, and whether the server named itself
/// Elasticsearch (7.14 and later do).
pub(super) struct RawResponse {
    pub status: u16,
    pub body: String,
    pub is_elastic: bool,
}

impl RawResponse {
    pub fn is_success(&self) -> bool {
        (200..300).contains(&self.status)
    }
}

pub(super) struct ElasticHttp {
    client: reqwest::Client,
    /// Base URL with no trailing slash. Its host is the real one also when
    /// tunnelled, so the certificate is still checked against it.
    base: String,
    scheme: &'static str,
    host: String,
    port: u16,
    display_base: String,
    authorization: Option<HeaderValue>,
}

impl ElasticHttp {
    /// `tunnel_port` is the local end of an SSH tunnel, when there is one.
    pub fn new(
        scheme: &'static str,
        host: &str,
        port: u16,
        auth: &ElasticAuth,
        secret: Option<&str>,
        tunnel_port: Option<u16>,
        ca_pem: Option<&[u8]>,
    ) -> Result<Self, AppError> {
        let mut builder = reqwest::Client::builder().timeout(REQUEST_TIMEOUT);
        if let Some(pem) = ca_pem {
            let bad = |e: &dyn std::fmt::Display| {
                AppError::Invalid(format!("the CA certificate is not a valid PEM file ({e})"))
            };
            let certs = reqwest::Certificate::from_pem_bundle(pem).map_err(|e| bad(&e))?;
            if certs.is_empty() {
                return Err(bad(&"it holds no certificate"));
            }
            for cert in certs {
                builder = builder.add_root_certificate(cert);
            }
        }
        let base = match tunnel_port {
            None => format!("{scheme}://{}:{port}", bracketed(host)),
            // An address needs no name to resolve: talk to the local end.
            Some(local) if host.parse::<IpAddr>().is_ok() => {
                format!("{scheme}://127.0.0.1:{local}")
            }
            Some(local) => {
                builder = builder.resolve(host, SocketAddr::from(([127, 0, 0, 1], local)));
                format!("{scheme}://{host}:{local}")
            }
        };
        let client = builder
            .build()
            .map_err(|e| AppError::Database(format!("Could not build the HTTP client ({e}).")))?;
        Ok(Self {
            client,
            base,
            scheme,
            host: host.to_string(),
            port,
            display_base: format!("{scheme}://{}:{port}", bracketed(host)),
            authorization: authorization(auth, secret)?,
        })
    }

    /// The user-facing base URL. Carries no secret.
    pub fn display_base(&self) -> &str {
        &self.display_base
    }

    pub async fn get(&self, path: &str) -> Result<Value, AppError> {
        self.call("GET", path, None).await
    }

    /// GET a path; `None` when it does not exist or may not be read.
    pub async fn get_optional(&self, path: &str) -> Result<Option<Value>, AppError> {
        match self.get(path).await {
            Ok(v) => Ok(Some(v)),
            Err(AppError::NotFound(_) | AppError::Unsupported(_)) => Ok(None),
            Err(e) => Err(e),
        }
    }

    /// Send a JSON request and read the JSON answer, or map the failure.
    pub async fn call(
        &self,
        method: &str,
        path: &str,
        body: Option<&Value>,
    ) -> Result<Value, AppError> {
        let response = self.send(method, path, body.map(Value::to_string)).await?;
        if !response.is_success() {
            return Err(map_status(response.status, path, &response.body));
        }
        serde_json::from_str(&response.body).map_err(|e| {
            AppError::Serialization(format!(
                "Could not read the Elasticsearch response from '{path}' ({e})."
            ))
        })
    }

    /// The one place the secret is attached to a request.
    pub async fn send(
        &self,
        method: &str,
        path: &str,
        body: Option<String>,
    ) -> Result<RawResponse, AppError> {
        let verb = reqwest::Method::from_bytes(method.as_bytes())
            .map_err(|_| AppError::Invalid(format!("'{method}' is not an HTTP method.")))?;
        let mut request = self.client.request(verb, format!("{}{path}", self.base));
        if let Some(value) = &self.authorization {
            request = request.header(AUTHORIZATION, value.clone());
        }
        if let Some(body) = body {
            request = request.header(CONTENT_TYPE, "application/json").body(body);
        }
        let failed = |e: reqwest::Error| map_connect_error(self.scheme, &self.host, self.port, &e);
        let response = request.send().await.map_err(failed)?;
        let status = response.status().as_u16();
        let is_elastic = response.headers().contains_key("x-elastic-product");
        let body = response.text().await.map_err(failed)?;
        Ok(RawResponse {
            status,
            body,
            is_elastic,
        })
    }
}

fn bracketed(host: &str) -> String {
    if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]")
    } else {
        host.to_string()
    }
}

fn authorization(
    auth: &ElasticAuth,
    secret: Option<&str>,
) -> Result<Option<HeaderValue>, AppError> {
    let encode = |text: String| base64::engine::general_purpose::STANDARD.encode(text);
    let secret = secret.unwrap_or_default();
    let value = match auth {
        ElasticAuth::None => return Ok(None),
        ElasticAuth::ApiKey => {
            let key = secret.trim();
            // Pasted as `id:api_key` rather than in the encoded form.
            if key.contains(':') {
                format!("ApiKey {}", encode(key.to_string()))
            } else {
                format!("ApiKey {key}")
            }
        }
        ElasticAuth::Basic { user } => format!("Basic {}", encode(format!("{user}:{secret}"))),
    };
    let mut header = HeaderValue::from_str(&value).map_err(|_| {
        AppError::Invalid("the API key holds characters that cannot be sent".to_string())
    })?;
    header.set_sensitive(true);
    Ok(Some(header))
}

/// Percent-encode one path segment or query value.
pub(super) fn encode(part: &str) -> String {
    let mut out = String::with_capacity(part.len());
    for b in part.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn http(auth: ElasticAuth, secret: Option<&str>, tunnel: Option<u16>) -> ElasticHttp {
        ElasticHttp::new("https", "es.internal", 9200, &auth, secret, tunnel, None).expect("build")
    }

    #[test]
    fn an_api_key_is_sent_encoded_whichever_way_it_was_pasted() {
        let sent = |key: &str| {
            let h = authorization(&ElasticAuth::ApiKey, Some(key))
                .unwrap()
                .unwrap();
            assert!(h.is_sensitive());
            h.to_str().unwrap().to_string()
        };
        assert_eq!(sent(" VnVhQ2ZHY0I= "), "ApiKey VnVhQ2ZHY0I=");
        assert_eq!(sent("id:key"), "ApiKey aWQ6a2V5");
    }

    #[test]
    fn a_password_is_sent_as_basic_and_none_sends_nothing() {
        let auth = ElasticAuth::Basic {
            user: "elastic".into(),
        };
        let h = authorization(&auth, Some("pw")).unwrap().unwrap();
        assert_eq!(h.to_str().unwrap(), "Basic ZWxhc3RpYzpwdw==");
        assert!(authorization(&ElasticAuth::None, Some("pw"))
            .unwrap()
            .is_none());
    }

    #[test]
    fn a_tunnel_keeps_the_real_host_for_the_certificate() {
        let direct = http(ElasticAuth::ApiKey, Some("k"), None);
        assert_eq!(direct.base, "https://es.internal:9200");
        let tunnelled = http(ElasticAuth::ApiKey, Some("k"), Some(45123));
        assert_eq!(tunnelled.base, "https://es.internal:45123");
        assert_eq!(tunnelled.display_base(), "https://es.internal:9200");
    }

    #[test]
    fn a_file_that_is_no_certificate_is_refused() {
        let result = ElasticHttp::new(
            "https",
            "h",
            9200,
            &ElasticAuth::None,
            None,
            None,
            Some(b"not a pem"),
        );
        assert!(matches!(result.err(), Some(AppError::Invalid(_))));
    }

    #[test]
    fn a_segment_is_encoded_whole() {
        assert_eq!(encode("a/b c?"), "a%2Fb%20c%3F");
        assert_eq!(
            encode(".ds-logs-2026.09.25-000001"),
            ".ds-logs-2026.09.25-000001"
        );
    }
}
