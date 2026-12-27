//! MinIO engine adapter: the [`Connector`] and
//! [`ObjectStoreConnection`](crate::shared::object_store::ObjectStoreConnection)
//! ports over the S3 API with `aws-sdk-s3`. MinIO speaks S3, so the same adapter
//! serves any S3-compatible store; the MinIO-only calls (`admin.rs`) are allowed
//! to be missing.
//!
//! # Secret key
//!
//! It arrives as a transient [`ConnectSecret`] and is held inside the SDK
//! client's credentials and [`admin::Admin`]. It is never returned, logged or
//! put on a DTO.
//!
//! # Tunnel
//!
//! A tunnelled connection opens the SSH local-forward first and keeps it as long
//! as the session; `client.rs` explains why the URL keeps the real host name.

mod admin;
mod body;
mod client;
mod error;
mod reader;
mod writer;

use async_trait::async_trait;
use aws_sdk_s3::types::LifecycleRule as S3Rule;
use aws_sdk_s3::Client;

use crate::engines::ssh::{db_password, open_tunnel_if_needed, tunnel_override, SshTunnel};
use crate::shared::engine::{
    ConnectSecret, ConnectionParams, Connector, Engine, EngineInfo, OpenConnection,
};
use crate::shared::error::AppError;
use crate::shared::object_store::ObjectStoreConnection;

use admin::Admin;

/// Opens MinIO connections. Stateless; registered once in `lib.rs`.
pub struct MinioConnector;

pub struct MinioConnection {
    client: Client,
    /// Signs share links; never sends a request.
    presigner: Client,
    admin: Admin,
    region: String,
    info: EngineInfo,
    _tunnel: Option<SshTunnel>,
}

/// A rule's id, or its place in the list for a store that gives none.
fn rule_id(rule: &S3Rule, index: usize) -> String {
    rule.id()
        .filter(|i| !i.is_empty())
        .map_or_else(|| format!("#{index}"), str::to_string)
}

async fn connect(
    params: &ConnectionParams,
    secret: Option<&ConnectSecret>,
) -> Result<MinioConnection, AppError> {
    let tunnel = open_tunnel_if_needed(params, secret).await?;
    let (_, tunnel_port) = tunnel_override(&tunnel);
    let built = client::build(params, db_password(secret).unwrap_or(""), tunnel_port)?;

    // The one call every key can make, and the one the workspace opens on.
    if let Err(e) = built.client.list_buckets().send().await {
        let answer = e
            .raw_response()
            .and_then(|r| r.body().bytes())
            .map(|b| String::from_utf8_lossy(b).into_owned())
            .unwrap_or_default();
        return Err(if error::is_console_answer(&answer) {
            error::console_port(built.port)
        } else {
            error::map("list buckets", e)
        });
    }

    let admin = Admin {
        http: built.http,
        base: built.dial,
        region: built.region.clone(),
        credentials: built.credentials,
    };
    let version = match admin.version().await {
        // `2026-08-04T00:00:00Z` → the date is the version people quote.
        Some(v) => format!("MinIO {}", v.split('T').next().unwrap_or(&v)),
        None => "S3 API".to_string(),
    };
    Ok(MinioConnection {
        client: built.client,
        presigner: built.presigner,
        admin,
        region: built.region,
        info: EngineInfo {
            engine: Engine::Minio,
            server_version: version,
        },
        _tunnel: tunnel,
    })
}

#[async_trait]
impl Connector for MinioConnector {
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
        Ok(connect(params, secret).await?.info)
    }

    async fn open_with_secret(
        &self,
        params: &ConnectionParams,
        secret: Option<&ConnectSecret>,
    ) -> Result<OpenConnection, AppError> {
        Ok(OpenConnection::object_store(connect(params, secret).await?))
    }
}

#[async_trait]
impl ObjectStoreConnection for MinioConnection {
    fn engine_info(&self) -> EngineInfo {
        self.info.clone()
    }

    async fn close(&self) -> Result<(), AppError> {
        Ok(())
    }
}
