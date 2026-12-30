//! The S3 API: the [`ObjectStoreConnection`] port over `aws-sdk-s3`, shared by
//! every object store that speaks it, and the Amazon S3 connector (`aws`).
//!
//! `engines::minio` and `engines::r2` are connectors on top of this module. Each
//! builds an [`S3Connection`] and gives it a [`StoreProfile`]. This module knows
//! neither of them: what a store has beyond the S3 API comes in through
//! [`AdminApi`].
//!
//! # Secret key
//!
//! It is held inside the SDK client's credentials. It is never returned, logged
//! or put on a DTO.
//!
//! # What a store leaves out
//!
//! Every call the profile rules out is answered here without a request, so no
//! caller can send a provider an operation it does not implement.

mod aws;
mod body;
pub(in crate::engines) mod client;
pub(in crate::engines) mod error;
mod reader;
mod regions;
mod writer;

use std::collections::HashMap;
use std::sync::Mutex;

use async_trait::async_trait;
use aws_sdk_s3::error::ProvideErrorMetadata;
use aws_sdk_s3::types::LifecycleRule as S3Rule;
use aws_sdk_s3::Client;

use crate::engines::ssh::SshTunnel;
use crate::shared::engine::{EngineInfo, PublicAddress};
use crate::shared::error::AppError;
use crate::shared::object_store::{ObjectStoreConnection, Quota, ServerUsage, StoreProfile};

pub use aws::S3Connector;
use regions::Regional;

/// What a store's own admin API adds to S3.
#[async_trait]
pub(in crate::engines) trait AdminApi: Send + Sync {
    /// `None` when this key may not ask.
    async fn usage(&self) -> Option<ServerUsage>;
    async fn quota(&self, bucket: &str) -> Quota;
    async fn set_quota(&self, bucket: &str, limit: Option<u64>) -> Result<(), AppError>;
}

/// An open connection to a store that speaks S3.
pub struct S3Connection {
    /// Talks to the server; for S3, to the home region.
    client: Client,
    /// Signs share links; never sends a request.
    presigner: Client,
    /// One client per region, for a store that has them.
    pub(in crate::engines) regional: Option<Regional>,
    /// `None` for a store with no admin API of its own.
    pub(in crate::engines) admin: Option<Box<dyn AdminApi>>,
    region: String,
    info: EngineInfo,
    profile: StoreProfile,
    /// The buckets of a key that may not list them, as the user named them.
    pub(in crate::engines) named: Vec<String>,
    pub(in crate::engines) public_addresses: Vec<PublicAddress>,
    /// Public access is blocked for the whole account.
    pub(in crate::engines) account_blocked: bool,
    /// `UploadPartCopy` takes a condition on its source.
    pub(in crate::engines) part_conditions: bool,
    /// Uploads carry a checksum, which S3 asks for in a bucket with object lock.
    pub(in crate::engines) checksums: bool,
    /// Where each bucket is. It never moves, so it is asked once.
    places: Mutex<HashMap<String, Option<String>>>,
    /// Kept open as long as the connection.
    pub(in crate::engines) _tunnel: Option<SshTunnel>,
}

impl S3Connection {
    /// A connection with nothing beyond the S3 API. A connector sets the rest.
    pub(in crate::engines) fn new(
        client: Client,
        presigner: Client,
        region: String,
        info: EngineInfo,
        profile: StoreProfile,
    ) -> Self {
        Self {
            client,
            presigner,
            regional: None,
            admin: None,
            region,
            info,
            profile,
            named: Vec::new(),
            public_addresses: Vec::new(),
            account_blocked: false,
            part_conditions: true,
            checksums: false,
            places: Mutex::default(),
            _tunnel: None,
        }
    }

    /// The client a connection starts with.
    pub(in crate::engines) fn home(&self) -> Client {
        self.client.clone()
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

/// The first request of a connection: list the buckets, or open each one the
/// user named. Returns how many there are. `unreachable` words a request that got
/// no answer, and `refused` may word an S3 error code its own way.
pub(in crate::engines) async fn first_look(
    client: &Client,
    named: &[String],
    unreachable: &(dyn Fn(&str) -> AppError + Send + Sync),
    refused: &(dyn Fn(&str) -> Option<AppError> + Send + Sync),
) -> Result<usize, AppError> {
    if named.is_empty() {
        let e = match client.list_buckets().send().await {
            Ok(out) => return Ok(out.buckets().len()),
            Err(e) => e,
        };
        let status = e.raw_response().map(|r| r.status().as_u16());
        let code = e.code().unwrap_or_default().to_string();
        return Err(match status {
            None => unreachable(&error::chain(&e)),
            Some(_) => refused(&code).unwrap_or_else(|| {
                if error::is_denied(&code, status) {
                    AppError::Database(
                        "This key may not list buckets, which is normal for one limited to some \
                         of them. Enter a bucket name in the connection and try again."
                            .into(),
                    )
                } else {
                    error::map("list buckets", e)
                }
            }),
        });
    }
    for name in named {
        let Err(e) = client
            .list_objects_v2()
            .bucket(name)
            .max_keys(1)
            .send()
            .await
        else {
            continue;
        };
        let code = e.code().unwrap_or_default().to_string();
        return Err(match e.raw_response().map(|r| r.status().as_u16()) {
            None => unreachable(&error::chain(&e)),
            // It is in another region, which is found when it is opened.
            Some(301 | 307 | 400) if code != "InvalidBucketName" && is_elsewhere(&code) => continue,
            Some(_) if code == "NoSuchBucket" => AppError::NotFound(format!(
                "There is no bucket {name} here. Check its name, and where it was made."
            )),
            Some(_) => {
                refused(&code).unwrap_or_else(|| error::map(&format!("open the bucket {name}"), e))
            }
        });
    }
    Ok(named.len())
}

/// Codes S3 answers with when a bucket is in another region.
fn is_elsewhere(code: &str) -> bool {
    matches!(
        code,
        "PermanentRedirect" | "TemporaryRedirect" | "AuthorizationHeaderMalformed"
    )
}

/// A rule's id, or its place in the list for a store that gives none.
fn rule_id(rule: &S3Rule, index: usize) -> String {
    rule.id()
        .filter(|i| !i.is_empty())
        .map_or_else(|| format!("#{index}"), str::to_string)
}

#[async_trait]
impl ObjectStoreConnection for S3Connection {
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
