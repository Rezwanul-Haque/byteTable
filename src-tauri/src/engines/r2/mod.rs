//! Cloudflare R2: a [`Connector`] that opens the MinIO adapter
//! ([`crate::engines::minio`]) on Cloudflare's endpoint, with R2's own
//! [`StoreProfile`].
//!
//! Checked against Cloudflare's S3 compatibility page in December 2026. R2 has
//! no versions, object lock, tags or bucket policies, and `UploadPartCopy` takes
//! no conditions there; the profile keeps those requests from being sent.
//!
//! - **The endpoint is built** from the account ID and the jurisdiction. The
//!   account ID is checked first, because it becomes part of a host name that is
//!   then sent signed requests.
//! - **An unknown account fails in the TLS handshake**, not with an S3 error:
//!   Cloudflare has no certificate for its host name.
//! - **A token limited to some buckets may not list them**, so the connection can
//!   name them instead.
//! - **Another jurisdiction's buckets are not listed**, which looks like an empty
//!   account. A test that finds none says so.

use async_trait::async_trait;
use aws_sdk_s3::error::ProvideErrorMetadata;

use crate::engines::minio::client::{self, Built, Target};
use crate::engines::minio::{error, MinioConnection};
use crate::engines::ssh::db_password;
use crate::shared::engine::{
    ConnectSecret, ConnectionParams, Connector, Engine, EngineInfo, Jurisdiction, OpenConnection,
};
use crate::shared::error::AppError;
use crate::shared::object_store::{AccessModel, StoreProfile};

/// Opens Cloudflare R2 connections. Stateless; registered once in `lib.rs`.
pub struct R2Connector;

/// Location hints, as `CreateBucket` takes them. Without one R2 chooses.
const PLACES: [&str; 6] = ["WNAM", "ENAM", "WEUR", "EEUR", "APAC", "OC"];

fn profile(account_id: &str, jurisdiction: Jurisdiction) -> StoreProfile {
    let own = |list: &[&str]| list.iter().map(|s| s.to_string()).collect();
    StoreProfile {
        name: Engine::R2.display_name().to_string(),
        short_name: "R2".to_string(),
        versioning: false,
        lock: false,
        tags: false,
        bucket_tags: false,
        quota: false,
        access: AccessModel::External,
        classes: own(&["STANDARD", "STANDARD_IA"]),
        // A jurisdiction already says where the data stays.
        places: match jurisdiction {
            Jurisdiction::Default => own(&PLACES),
            _ => Vec::new(),
        },
        abort_rule: true,
        scans_usage: false,
        path_style: true,
        dashboard: Some(format!(
            "https://dash.cloudflare.com/{account_id}/r2/{}/buckets/",
            jurisdiction.token()
        )),
    }
}

/// A sentence for a request that got no answer.
fn unreachable(chain: &str) -> AppError {
    let low = chain.to_lowercase();
    let says = |words: &[&str]| words.iter().any(|w| low.contains(w));
    AppError::Database(if says(&["timed out", "timeout"]) {
        "Cloudflare took too long to answer. Try again.".into()
    } else if says(&["dns", "lookup", "handshake", "certificate", "tls"]) {
        "Cloudflare has no R2 endpoint for this account ID. Check the account ID and the \
         jurisdiction, and that this computer is online."
            .into()
    } else {
        "Cloudflare did not answer. Check that this computer is online.".into()
    })
}

/// What a listing said: how many buckets there are.
async fn first_look(built: &Built, named: &[String]) -> Result<usize, AppError> {
    if named.is_empty() {
        return match built.client.list_buckets().send().await {
            Ok(out) => Ok(out.buckets().len()),
            Err(e) => {
                let status = e.raw_response().map(|r| r.status().as_u16());
                let code = e.code().unwrap_or_default();
                Err(match status {
                    None => unreachable(&error::chain(&e)),
                    Some(_) if error::is_denied(code, status) => AppError::Database(
                        "This token may not list buckets, which is normal for one limited to some \
                         of them. Enter a bucket name in the connection and try again."
                            .into(),
                    ),
                    Some(_) => error::map("list buckets", e),
                })
            }
        };
    }
    for name in named {
        let sent = built.client.list_objects_v2().bucket(name).max_keys(1);
        if let Err(e) = sent.send().await {
            return Err(match (e.raw_response().is_some(), e.code()) {
                (false, _) => unreachable(&error::chain(&e)),
                (true, Some("NoSuchBucket")) => AppError::NotFound(format!(
                    "There is no bucket {name} here. Check its name and the jurisdiction."
                )),
                _ => error::map(&format!("open the bucket {name}"), e),
            });
        }
    }
    Ok(named.len())
}

/// Connect, and say how many buckets were found.
async fn connect(
    params: &ConnectionParams,
    secret: Option<&ConnectSecret>,
) -> Result<(MinioConnection, usize), AppError> {
    let ConnectionParams::R2 {
        account_id,
        jurisdiction,
        access_key,
        buckets,
        public_addresses,
    } = params
    else {
        return Err(AppError::Invalid(format!(
            "the Cloudflare R2 connector received {} parameters",
            params.engine().display_name()
        )));
    };
    if account_id.len() != 32 || !account_id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(AppError::Invalid(
            "the account ID is 32 letters and digits. Copy it from the R2 overview page".into(),
        ));
    }
    let target = Target {
        scheme: "https",
        host: jurisdiction.r2_host(account_id),
        port: 443,
        region: "auto".into(),
        access_key: access_key.clone(),
        path_style: true,
        ca_cert: None,
    };
    let built = client::build(&target, db_password(secret).unwrap_or(""), None)?;
    let found = first_look(&built, buckets).await?;
    let info = EngineInfo {
        engine: Engine::R2,
        server_version: "S3 API".into(),
    };
    let connection = MinioConnection::provider(
        built,
        info,
        profile(account_id, *jurisdiction),
        buckets.clone(),
        public_addresses.clone(),
    );
    Ok((connection, found))
}

#[async_trait]
impl Connector for R2Connector {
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
        let (_, found) = connect(params, secret).await?;
        Ok(EngineInfo {
            engine: Engine::R2,
            server_version: match found {
                0 => "no buckets here. If you have some, they may be in another jurisdiction, \
                      which lists only its own"
                    .into(),
                _ => "S3 API".into(),
            },
        })
    }

    async fn open_with_secret(
        &self,
        params: &ConnectionParams,
        secret: Option<&ConnectSecret>,
    ) -> Result<OpenConnection, AppError> {
        Ok(OpenConnection::object_store(
            connect(params, secret).await?.0,
        ))
    }
}

#[cfg(test)]
mod tests;
