//! MinIO: a [`Connector`] that opens the S3 adapter ([`crate::engines::s3`]) on
//! the server the user typed. MinIO speaks S3, so this form also serves any other
//! S3-compatible store; the MinIO-only calls (`admin.rs`) may be missing.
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
//! as the session; `s3/client.rs` explains why the URL keeps the real host name.

mod admin;

use async_trait::async_trait;

use crate::engines::s3::client::{self, Target};
use crate::engines::s3::{error, S3Connection};
use crate::engines::ssh::{db_password, open_tunnel_if_needed, tunnel_override};
use crate::shared::engine::{
    ConnectSecret, ConnectionParams, Connector, Engine, EngineInfo, OpenConnection,
};
use crate::shared::error::AppError;
use crate::shared::object_store::{AccessModel, ObjectStoreConnection, StoreProfile};

use admin::Admin;

/// Opens MinIO connections. Stateless; registered once in `lib.rs`.
pub struct MinioConnector;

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
        archived: Vec::new(),
        minimum_storage: false,
        places: Vec::new(),
        home_place: None,
        global_names: false,
        paid_requests: false,
        // MinIO refuses such a rule: it clears them by itself.
        abort_rule: !mine,
        scans_usage: true,
        path_style,
        dashboard: None,
    }
}

/// Where the form points.
fn target(params: &ConnectionParams) -> Result<Target, AppError> {
    let ConnectionParams::Minio {
        protocol,
        host,
        port,
        region,
        access_key,
        path_style,
        ca_cert,
        ..
    } = params
    else {
        return Err(AppError::Invalid(format!(
            "the MinIO connector received {} parameters",
            params.engine().display_name()
        )));
    };
    Ok(Target {
        scheme: protocol.as_scheme(),
        host: host.clone(),
        port: *port,
        region: region.clone().unwrap_or_else(|| "us-east-1".to_string()),
        access_key: access_key.clone(),
        path_style: *path_style,
        ca_cert: ca_cert.clone(),
    })
}

/// The console port answers S3 calls with this sentence, or with its web page.
fn is_console_answer(body: &str) -> bool {
    body.contains("must be made to API port")
        || body.contains("MinIO Console")
        || body
            .trim_start()
            .to_lowercase()
            .starts_with("<!doctype html")
}

fn console_port(port: u16) -> AppError {
    AppError::Database(format!(
        "Port {port} is the web console, not the S3 API. Use the API port, which is 9000 unless \
         the server was set up with another."
    ))
}

async fn connect(
    params: &ConnectionParams,
    secret: Option<&ConnectSecret>,
) -> Result<S3Connection, AppError> {
    let tunnel = open_tunnel_if_needed(params, secret).await?;
    let (_, tunnel_port) = tunnel_override(&tunnel);
    let target = target(params)?;
    let path_style = target.path_style;
    let built = client::build(&target, db_password(secret).unwrap_or(""), tunnel_port)?;

    // The one call every key can make, and the one the workspace opens on.
    if let Err(e) = built.client.list_buckets().send().await {
        let answer = e
            .raw_response()
            .and_then(|r| r.body().bytes())
            .map(|b| String::from_utf8_lossy(b).into_owned())
            .unwrap_or_default();
        return Err(if is_console_answer(&answer) {
            console_port(built.port)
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
    let info = EngineInfo {
        engine: Engine::Minio,
        server_version: version,
    };
    let mut connection =
        S3Connection::new(built.client, built.presigner, built.region, info, profile);
    connection.admin = Some(Box::new(admin));
    connection._tunnel = tunnel;
    Ok(connection)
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
        Ok(connect(params, secret).await?.engine_info())
    }

    async fn open_with_secret(
        &self,
        params: &ConnectionParams,
        secret: Option<&ConnectSecret>,
    ) -> Result<OpenConnection, AppError> {
        Ok(OpenConnection::object_store(connect(params, secret).await?))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_console_is_recognised_by_what_it_answers() {
        assert!(is_console_answer(
            "<Message>S3 API Requests must be made to API port.</Message>"
        ));
        assert!(is_console_answer("<!DOCTYPE html><html>"));
        assert!(!is_console_answer("<ListAllMyBucketsResult/>"));
        assert!(console_port(9001).to_string().contains("web console"));
    }
}
