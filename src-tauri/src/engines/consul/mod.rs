//! Consul engine adapter: implements the shared `Connector` /
//! [`RegistryConnection`](crate::shared::registry::RegistryConnection) ports
//! over the Consul HTTP API with `reqwest` — the same pure-Rust transport the
//! ClickHouse and Typesense adapters use, so no new dependency enters the tree.
//!
//! Consul is a **key-value store beside a service catalog**. That is why it
//! implements [`crate::shared::registry`] rather than being bent into the
//! key-value family Redis lives in: datacenters, check-and-set indexes and
//! transactions have no Redis counterpart, and Redis's typed values and TTLs
//! have no Consul one.
//!
//! # Threading model
//!
//! The transport is a `reqwest::Client` (internally an `Arc` pool), so it is
//! `Send + Sync` and needs no mutex. The connection holds no mutable state.
//!
//! # ACL token / protocol / SSH
//!
//! The token arrives as a transient
//! [`ConnectSecret`](crate::shared::engine::ConnectSecret) (from the OS keychain
//! or the connect form) and is held only inside [`http::ConsulHttp`], which
//! attaches it as `X-Consul-Token` per request. It is never returned, never
//! logged, and never placed on a DTO. It is optional: a dev agent runs with
//! ACLs off. The [`Protocol`](crate::shared::engine::Protocol) scheme is the
//! whole transport choice, and a tunnelled connection opens an SSH
//! local-forward first, exactly like the other server adapters.
//!
//! # What the token may do
//!
//! Consul scopes a token by resource, so one that reads keys may be refused
//! the agent, sessions or ACL. [`probe_agent`] therefore treats a refused
//! `GET /v1/agent/self` as "version unknown", not as a failed connect, and
//! every catalog read maps a refusal to `AppError::Unsupported` so its view
//! can say so in place.

mod error;
mod http;
mod reader;
mod writer;

use std::time::Duration;

use async_trait::async_trait;
use serde_json::Value;

use crate::engines::ssh::{db_password, open_tunnel_if_needed, tunnel_override, SshTunnel};
use crate::shared::engine::{
    ConnectSecret, ConnectionParams, Connector, Engine, EngineInfo, OpenConnection,
};
use crate::shared::error::AppError;
use crate::shared::registry::{AgentInfo, RegistryConnection};

use http::{with_query, ConsulHttp};

/// Per-request timeout. A recursive read of a large store is the slowest thing
/// the workspace asks for; everything else answers in milliseconds.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

/// Opens Consul connections. Stateless; registered once in `lib.rs`.
pub struct ConsulConnector;

#[async_trait]
impl Connector for ConsulConnector {
    async fn test(&self, params: &ConnectionParams) -> Result<EngineInfo, AppError> {
        self.test_with_secret(params, None).await
    }

    async fn open(&self, params: &ConnectionParams) -> Result<OpenConnection, AppError> {
        self.open_with_secret(params, None).await
    }

    async fn test_with_secret(
        &self,
        params: &ConnectionParams,
        secret: Option<&ConnectSecret>,
    ) -> Result<EngineInfo, AppError> {
        let tunnel = open_tunnel_if_needed(params, secret).await?;
        let (host_over, port_over) = tunnel_override(&tunnel);
        let http = connect_http(params, db_password(secret), host_over, port_over)?;
        let agent = probe_agent(&http, configured_datacenter(params)).await?;
        // A token can connect and still be refused the key-value store, which
        // is what the workspace opens on. Read the top folder's names (cheap:
        // names only, one level) so that is reported here, not after opening.
        let dc = configured_datacenter(params);
        let path = with_query(
            "/v1/kv/",
            &[
                ("keys", Some(String::new())),
                ("separator", Some("/".to_string())),
                ("dc", dc),
            ],
        );
        http.get_if_found(&path, "read keys").await.map_err(|e| {
            AppError::Unsupported(format!(
                "Connected to Consul, but the key-value store could not be read. {e}"
            ))
        })?;
        // `EngineInfo` has no datacenter field, so it rides in the version line
        // the connect footer already shows ("Connection OK · 1.20.6 · dc1").
        Ok(EngineInfo {
            server_version: format!(
                "{} · {}",
                engine_info(&agent).server_version,
                agent.datacenter
            ),
            ..engine_info(&agent)
        })
    }

    async fn open_with_secret(
        &self,
        params: &ConnectionParams,
        secret: Option<&ConnectSecret>,
    ) -> Result<OpenConnection, AppError> {
        // Open the SSH tunnel (if any) before the client, and keep its handle on
        // the connection so the tunnel lives exactly as long as the session.
        let tunnel = open_tunnel_if_needed(params, secret).await?;
        let (host_over, port_over) = tunnel_override(&tunnel);
        let http = connect_http(params, db_password(secret), host_over, port_over)?;
        let agent = probe_agent(&http, configured_datacenter(params)).await?;

        Ok(OpenConnection::registry(ConsulConnection {
            info: engine_info(&agent),
            http,
            agent,
            _tunnel: tunnel,
        }))
    }
}

/// The datacenter named on the connection, if any.
fn configured_datacenter(params: &ConnectionParams) -> Option<String> {
    match params {
        ConnectionParams::Consul { datacenter, .. } => datacenter.clone(),
        _ => None,
    }
}

/// Build the transport from [`ConnectionParams::Consul`].
fn connect_http(
    params: &ConnectionParams,
    token: Option<&str>,
    host_override: Option<&str>,
    port_override: Option<u16>,
) -> Result<ConsulHttp, AppError> {
    let ConnectionParams::Consul {
        protocol,
        host,
        port,
        ca_cert,
        ..
    } = params
    else {
        return Err(AppError::Invalid(format!(
            "the Consul connector received {} parameters",
            params.engine().display_name()
        )));
    };

    let ca_pem = match ca_cert.as_deref().filter(|p| !p.trim().is_empty()) {
        Some(path) => Some(std::fs::read(path).map_err(|e| {
            AppError::Invalid(format!(
                "the CA certificate '{path}' could not be read ({e})"
            ))
        })?),
        None => None,
    };

    // Both tunnel overrides are Some together (or both None); pair them.
    let socket_override = host_override.zip(port_override);
    ConsulHttp::new(
        protocol.as_scheme(),
        host,
        *port,
        token.unwrap_or(""),
        socket_override,
        ca_pem.as_deref(),
        REQUEST_TIMEOUT,
    )
}

/// One connect-time probe: is there a Consul agent here, and what is it.
///
/// `GET /v1/status/leader` first — it needs no ACL permission, so an
/// unreachable host or a wrong protocol fails with a transport sentence rather
/// than a confusing permission one. Then `GET /v1/agent/self` for the version
/// and datacenter; a token without `agent:read` is refused there, which is
/// normal for a key-only token and must not fail the connect.
async fn probe_agent(
    http: &ConsulHttp,
    configured_dc: Option<String>,
) -> Result<AgentInfo, AppError> {
    http.get_json("/v1/status/leader", "reach this agent")
        .await?;

    let me = http.get_optional("/v1/agent/self").await?;
    let config = me.as_ref().and_then(|v| v.get("Config"));
    let field = |name: &str| {
        config
            .and_then(|c| c.get(name))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string()
    };

    let mut datacenter = field("Datacenter");
    if datacenter.is_empty() {
        // The catalog lists the agent's own datacenter first.
        datacenter = http
            .get_optional("/v1/catalog/datacenters")
            .await?
            .and_then(|v| v.get(0).and_then(Value::as_str).map(str::to_string))
            .or(configured_dc)
            .unwrap_or_default();
    }

    Ok(AgentInfo {
        datacenter,
        node_name: field("NodeName"),
        version: field("Version"),
        server: config
            .and_then(|c| c.get("Server"))
            .and_then(Value::as_bool)
            .unwrap_or(false),
        base_url: http.display_base().to_string(),
    })
}

fn engine_info(agent: &AgentInfo) -> EngineInfo {
    EngineInfo {
        engine: Engine::Consul,
        server_version: if agent.version.is_empty() {
            "unknown".to_string()
        } else {
            agent.version.clone()
        },
    }
}

/// One open Consul connection: the HTTP transport and the connect-time agent
/// facts. When reached through an SSH bastion, the live tunnel is held here so
/// it lives exactly as long as the session.
///
/// Fields are module-private: `reader` and `writer` are descendants of this
/// module, so they reach them without widening the visibility of the transport
/// (which holds the token) beyond this adapter.
pub struct ConsulConnection {
    http: ConsulHttp,
    info: EngineInfo,
    agent: AgentInfo,
    _tunnel: Option<SshTunnel>,
}

#[async_trait]
impl RegistryConnection for ConsulConnection {
    fn engine_info(&self) -> EngineInfo {
        self.info.clone()
    }

    fn agent(&self) -> AgentInfo {
        self.agent.clone()
    }

    async fn close(&self) -> Result<(), AppError> {
        // `reqwest::Client` is Drop-managed; nothing to release explicitly.
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shared::engine::Protocol;

    #[test]
    fn the_connector_rejects_another_engines_parameters() {
        let wrong = ConnectionParams::Sqlite {
            path: "/tmp/x.db".into(),
        };
        // `expect_err` would need Debug on the transport (which deliberately has
        // none — it holds the token), so destructure instead.
        let Err(err) = connect_http(&wrong, None, None, None) else {
            panic!("the Consul connector accepted SQLite parameters");
        };
        assert!(matches!(err, AppError::Invalid(_)));
        assert!(err.to_string().contains("SQLite"));
    }

    #[test]
    fn the_transport_keeps_the_real_host_when_tunnelled() {
        let params = ConnectionParams::Consul {
            protocol: Protocol::Https,
            host: "consul.internal".into(),
            port: 8501,
            datacenter: Some("dc2".into()),
            ca_cert: None,
            ssh: None,
        };
        let http =
            connect_http(&params, Some("token"), Some("127.0.0.1"), Some(45123)).expect("build");
        assert_eq!(http.display_base(), "https://consul.internal:8501");
        assert_eq!(configured_datacenter(&params).as_deref(), Some("dc2"));
    }

    #[test]
    fn a_missing_ca_certificate_file_is_named() {
        let params = ConnectionParams::Consul {
            protocol: Protocol::Https,
            host: "h".into(),
            port: 8501,
            datacenter: None,
            ca_cert: Some("/definitely/not/here.pem".into()),
            ssh: None,
        };
        let Err(err) = connect_http(&params, None, None, None) else {
            panic!("a missing CA file was accepted");
        };
        assert!(err.to_string().contains("/definitely/not/here.pem"));
    }

    #[test]
    fn an_unknown_version_reads_as_unknown() {
        let agent = AgentInfo {
            datacenter: "dc1".into(),
            node_name: String::new(),
            version: String::new(),
            server: false,
            base_url: "http://h:8500".into(),
        };
        assert_eq!(engine_info(&agent).server_version, "unknown");
    }
}
