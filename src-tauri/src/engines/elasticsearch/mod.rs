//! Elasticsearch engine adapter: implements the shared `Connector` /
//! [`IndexStoreConnection`](crate::shared::index_store::IndexStoreConnection)
//! ports over the REST API with `reqwest`, the transport the Typesense and
//! Consul adapters use too.
//!
//! # Threading model
//!
//! The transport is a `reqwest::Client` (internally an `Arc` pool), so it is
//! `Send + Sync` and needs no mutex. The connection holds no mutable state.
//!
//! # Signing in
//!
//! An API key, a user and password, or nothing. The secret arrives as a
//! transient [`ConnectSecret`](crate::shared::engine::ConnectSecret) and is held
//! only inside [`http::ElasticHttp`], which attaches it to every request.
//!
//! # What the sign-in may do
//!
//! `GET /` needs the `monitor` cluster privilege; without it the connect fails
//! and says so. Past that, each thing the overview reads may be refused on its
//! own: a key that can search an index but not read its statistics still gets
//! the list of names.

mod error;
mod http;
mod reader;
mod writer;

use async_trait::async_trait;
use serde_json::Value;

use crate::engines::ssh::{db_password, open_tunnel_if_needed, SshTunnel};
use crate::shared::engine::{
    ConnectSecret, ConnectionParams, Connector, Engine, EngineInfo, OpenConnection,
};
use crate::shared::error::AppError;
use crate::shared::index_store::{ClusterInfo, IndexStoreConnection};

use error::map_status;
use http::{ElasticHttp, RawResponse};

/// Opens Elasticsearch connections. Stateless; registered once in `lib.rs`.
pub struct ElasticsearchConnector;

#[async_trait]
impl Connector for ElasticsearchConnector {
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
        let connection = connect(params, secret).await?;
        let info = connection.engine_info();
        // The connect footer shows the version line, so the cluster's name
        // rides in it ("Connection OK · 8.15.1 · byteshop-search").
        Ok(EngineInfo {
            server_version: format!("{} · {}", info.server_version, connection.cluster.name),
            ..info
        })
    }

    async fn open_with_secret(
        &self,
        params: &ConnectionParams,
        secret: Option<&ConnectSecret>,
    ) -> Result<OpenConnection, AppError> {
        Ok(OpenConnection::index_store(connect(params, secret).await?))
    }
}

async fn connect(
    params: &ConnectionParams,
    secret: Option<&ConnectSecret>,
) -> Result<ElasticConnection, AppError> {
    // The tunnel handle lives on the connection, so the tunnel lasts exactly as
    // long as the session.
    let tunnel = open_tunnel_if_needed(params, secret).await?;
    let http = connect_http(
        params,
        db_password(secret),
        tunnel.as_ref().map(SshTunnel::local_port),
    )?;
    let cluster = cluster_of(http.send("GET", "/", None).await?, http.display_base())?;
    Ok(ElasticConnection {
        http,
        cluster,
        _tunnel: tunnel,
    })
}

/// Build the transport from [`ConnectionParams::Elasticsearch`].
fn connect_http(
    params: &ConnectionParams,
    secret: Option<&str>,
    tunnel_port: Option<u16>,
) -> Result<ElasticHttp, AppError> {
    let ConnectionParams::Elasticsearch {
        protocol,
        host,
        port,
        auth,
        ca_cert,
        ..
    } = params
    else {
        return Err(AppError::Invalid(format!(
            "the Elasticsearch connector received {} parameters",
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
    ElasticHttp::new(
        protocol.as_scheme(),
        host,
        *port,
        auth,
        secret,
        tunnel_port,
        ca_pem.as_deref(),
    )
}

/// Read `GET /`, and say plainly what is wrong when it is not a cluster this
/// sign-in can use.
fn cluster_of(response: RawResponse, base_url: &str) -> Result<ClusterInfo, AppError> {
    match response.status {
        401 => {
            return Err(AppError::Database(
                "Elasticsearch did not accept the sign-in. Check the API key, or the user and \
                 password. A key may also have expired or been revoked."
                    .into(),
            ))
        }
        403 if response.is_elastic || response.body.contains("security_exception") => {
            return Err(AppError::Unsupported(format!(
                "The sign-in is right, but it may not read this cluster. Give it the monitor \
                 cluster privilege. {}",
                map_status(403, "/", &response.body)
            )))
        }
        _ => {}
    }
    let v: Value = serde_json::from_str(&response.body).unwrap_or(Value::Null);
    let at = |path: &str| {
        v.pointer(path)
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string()
    };
    if at("/version/distribution") == "opensearch" {
        return Err(AppError::Unsupported(
            "This server is OpenSearch, not Elasticsearch. ByteTable does not support it yet."
                .into(),
        ));
    }
    let version = at("/version/number");
    if !response.is_success() || version.is_empty() {
        return Err(AppError::Database(format!(
            "The server at {base_url} answered, but it is not Elasticsearch. Check the host and \
             the port: 9200 is the usual one."
        )));
    }
    Ok(ClusterInfo {
        name: at("/cluster_name"),
        lucene: at("/version/lucene_version"),
        version,
        base_url: base_url.to_string(),
    })
}

/// One open Elasticsearch connection.
///
/// Fields are module-private: `reader` and `writer` are descendants of this
/// module, so they reach the transport (which holds the secret) without it being
/// visible beyond this adapter.
pub struct ElasticConnection {
    http: ElasticHttp,
    cluster: ClusterInfo,
    _tunnel: Option<SshTunnel>,
}

#[async_trait]
impl IndexStoreConnection for ElasticConnection {
    fn engine_info(&self) -> EngineInfo {
        EngineInfo {
            engine: Engine::Elasticsearch,
            server_version: self.cluster.version.clone(),
        }
    }

    fn cluster(&self) -> ClusterInfo {
        self.cluster.clone()
    }

    async fn close(&self) -> Result<(), AppError> {
        // `reqwest::Client` is Drop-managed; nothing to release explicitly.
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shared::engine::{ElasticAuth, Protocol};

    fn answer(status: u16, body: &str, is_elastic: bool) -> Result<ClusterInfo, AppError> {
        cluster_of(
            RawResponse {
                status,
                body: body.into(),
                is_elastic,
            },
            "https://h:9200",
        )
    }

    #[test]
    fn the_root_answer_names_the_cluster() {
        let c = answer(
            200,
            r#"{"cluster_name":"byteshop-search","version":{"number":"8.15.1","lucene_version":"9.11.1"}}"#,
            true,
        )
        .unwrap();
        assert_eq!(
            (c.name.as_str(), c.version.as_str(), c.lucene.as_str()),
            ("byteshop-search", "8.15.1", "9.11.1")
        );
    }

    #[test]
    fn each_refusal_says_its_own_thing() {
        let said = |status, body, elastic| answer(status, body, elastic).unwrap_err().to_string();
        assert!(said(401, "{}", true).contains("did not accept the sign-in"));
        assert!(said(403, "{}", true).contains("monitor cluster privilege"));
        assert!(said(200, "<html>nginx</html>", false).contains("not Elasticsearch"));
        assert!(said(
            200,
            r#"{"version":{"number":"2.1","distribution":"opensearch"}}"#,
            false
        )
        .contains("OpenSearch"));
    }

    #[test]
    fn the_connector_rejects_another_engines_parameters() {
        let wrong = ConnectionParams::Sqlite {
            path: "/tmp/x.db".into(),
        };
        let Err(err) = connect_http(&wrong, None, None) else {
            panic!("the Elasticsearch connector accepted SQLite parameters");
        };
        assert!(err.to_string().contains("SQLite"));
    }

    #[test]
    fn a_missing_ca_certificate_file_is_named() {
        let params = ConnectionParams::Elasticsearch {
            protocol: Protocol::Https,
            host: "h".into(),
            port: 9200,
            auth: ElasticAuth::ApiKey,
            ca_cert: Some("/definitely/not/here.crt".into()),
            ssh: None,
        };
        let Err(err) = connect_http(&params, None, None) else {
            panic!("a missing CA file was accepted");
        };
        assert!(err.to_string().contains("/definitely/not/here.crt"));
    }
}
