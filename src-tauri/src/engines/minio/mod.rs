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
//!
//! # What a store leaves out
//!
//! `engines::r2` opens this adapter too, with its own [`StoreProfile`]. Every
//! call the profile rules out is answered here without a request, so no caller
//! can send a provider an operation it does not implement.

mod admin;
mod body;
pub(in crate::engines) mod client;
pub(in crate::engines) mod error;
mod reader;
mod writer;

use std::collections::HashMap;
use std::sync::Mutex;

use async_trait::async_trait;
use aws_sdk_s3::types::LifecycleRule as S3Rule;
use aws_sdk_s3::Client;

use crate::engines::ssh::{db_password, open_tunnel_if_needed, tunnel_override, SshTunnel};
use crate::shared::engine::{
    ConnectSecret, ConnectionParams, Connector, Engine, EngineInfo, OpenConnection, PublicAddress,
};
use crate::shared::error::AppError;
use crate::shared::object_store::{AccessModel, ObjectStoreConnection, StoreProfile};

use admin::Admin;

/// Opens MinIO connections. Stateless; registered once in `lib.rs`.
pub struct MinioConnector;

pub struct MinioConnection {
    client: Client,
    /// Signs share links; never sends a request.
    presigner: Client,
    /// `None` for a store that is known to have no admin API.
    admin: Option<Admin>,
    region: String,
    info: EngineInfo,
    profile: StoreProfile,
    /// The buckets of a key that may not list them, as the user named them.
    named: Vec<String>,
    public_addresses: Vec<PublicAddress>,
    /// Where each bucket is. It never moves, so it is asked once.
    places: Mutex<HashMap<String, Option<String>>>,
    _tunnel: Option<SshTunnel>,
}

impl MinioConnection {
    /// A connection to a store that is not MinIO.
    pub(in crate::engines) fn provider(
        built: client::Built,
        info: EngineInfo,
        profile: StoreProfile,
        named: Vec<String>,
        public_addresses: Vec<PublicAddress>,
    ) -> Self {
        Self {
            client: built.client,
            presigner: built.presigner,
            admin: None,
            region: built.region,
            info,
            profile,
            named,
            public_addresses,
            places: Mutex::default(),
            _tunnel: None,
        }
    }

    /// Refuse a call this store has no word for, before it is sent.
    fn needs(&self, has: bool, what: &str) -> Result<(), AppError> {
        if has {
            return Ok(());
        }
        Err(AppError::Unsupported(format!(
            "{} has no {what}.",
            self.profile.name
        )))
    }
}

/// `mine`: it is MinIO, and not another store reached with the MinIO form.
fn profile(mine: bool, path_style: bool) -> StoreProfile {
    let name = if mine { "MinIO" } else { "S3" };
    StoreProfile {
        name: name.to_string(),
        short_name: name.to_string(),
        versioning: true,
        lock: true,
        tags: true,
        bucket_tags: true,
        quota: true,
        access: AccessModel::Policy,
        classes: vec!["STANDARD".to_string()],
        places: Vec::new(),
        // MinIO refuses such a rule: it clears them by itself.
        abort_rule: !mine,
        scans_usage: true,
        path_style,
        dashboard: None,
    }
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
    let target = client::Target::minio(params)?;
    let path_style = target.path_style;
    let built = client::build(&target, db_password(secret).unwrap_or(""), tunnel_port)?;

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
    let version = admin.version().await;
    let profile = profile(version.is_some(), path_style);
    let version = match version {
        // `2026-08-04T00:00:00Z` → the date is the version people quote.
        Some(v) => format!("MinIO {}", v.split('T').next().unwrap_or(&v)),
        None => "S3 API".to_string(),
    };
    Ok(MinioConnection {
        client: built.client,
        presigner: built.presigner,
        admin: Some(admin),
        region: built.region,
        info: EngineInfo {
            engine: Engine::Minio,
            server_version: version,
        },
        profile,
        named: Vec::new(),
        public_addresses: Vec::new(),
        places: Mutex::default(),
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

    fn profile(&self) -> &StoreProfile {
        &self.profile
    }

    async fn close(&self) -> Result<(), AppError> {
        Ok(())
    }
}
