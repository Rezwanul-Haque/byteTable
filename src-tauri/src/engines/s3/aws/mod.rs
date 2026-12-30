//! Amazon S3: a [`Connector`] that opens the adapter in
//! [`crate::engines::s3`] on AWS, with S3's own [`StoreProfile`].
//!
//! - **No endpoint is typed.** The SDK works it out from a region, and the adapter
//!   finds each bucket's region (`s3/regions.rs`). A custom endpoint (a VPC
//!   endpoint, or a stand-in) puts buckets in the path; requests to it are still
//!   signed for the bucket's region.
//! - **A shared profile is read as the AWS CLI reads it**: static keys, SSO,
//!   assumed roles and `credential_process`. Environment variables are not
//!   looked at, because the user named a profile. Nothing of it is stored.
//! - **A session token shares the secret key's keychain entry**, on a second
//!   line: the pair is only valid together, and neither can hold a line break.
//! - **Credentials are resolved before the first request**, so a missing profile
//!   or an expired SSO session is told as that and not as a failed listing.

mod account;

use std::time::Duration;

use async_trait::async_trait;
use aws_config::profile::ProfileFileCredentialsProvider;
use aws_config::provider_config::ProviderConfig;
use aws_config::Region;
use aws_credential_types::provider::{ProvideCredentials, SharedCredentialsProvider};
use aws_credential_types::Credentials;
use aws_sdk_s3::Client;
use aws_smithy_runtime_api::client::http::SharedHttpClient;

use crate::engines::s3::regions::Regional;
use crate::engines::s3::{client, error, first_look, S3Connection};
use crate::engines::ssh::db_password;
use crate::shared::engine::{
    ConnectSecret, ConnectionParams, Connector, DynamoAuth, Engine, EngineInfo, OpenConnection,
};
use crate::shared::error::AppError;
use crate::shared::object_store::{AccessModel, StoreProfile};

/// Opens Amazon S3 connections. Stateless; registered once in `lib.rs`.
pub struct S3Connector;

/// Regions a bucket can be made in. The ones an account has to turn on first are
/// here too: AWS says so when one is not.
const REGIONS: [&str; 33] = [
    "us-east-1",
    "us-east-2",
    "us-west-1",
    "us-west-2",
    "af-south-1",
    "ap-east-1",
    "ap-east-2",
    "ap-northeast-1",
    "ap-northeast-2",
    "ap-northeast-3",
    "ap-south-1",
    "ap-south-2",
    "ap-southeast-1",
    "ap-southeast-2",
    "ap-southeast-3",
    "ap-southeast-4",
    "ap-southeast-5",
    "ap-southeast-7",
    "ca-central-1",
    "ca-west-1",
    "eu-central-1",
    "eu-central-2",
    "eu-north-1",
    "eu-south-1",
    "eu-south-2",
    "eu-west-1",
    "eu-west-2",
    "eu-west-3",
    "il-central-1",
    "me-central-1",
    "me-south-1",
    "mx-central-1",
    "sa-east-1",
];

const CLASSES: [&str; 6] = [
    "STANDARD",
    "INTELLIGENT_TIERING",
    "STANDARD_IA",
    "GLACIER_IR",
    "GLACIER",
    "DEEP_ARCHIVE",
];

fn profile(region: &str, path_style: bool) -> StoreProfile {
    let own = |list: &[&str]| list.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    let mut places = own(&REGIONS);
    if !REGIONS.contains(&region) {
        places.insert(0, region.to_string());
    }
    StoreProfile {
        name: Engine::S3.display_name().to_string(),
        short_name: "S3".to_string(),
        versioning: true,
        lock: true,
        tags: true,
        bucket_tags: true,
        quota: false,
        access: AccessModel::Guarded,
        classes: own(&CLASSES),
        archived: own(&["GLACIER", "DEEP_ARCHIVE"]),
        minimum_storage: true,
        places,
        home_place: Some(region.to_string()),
        global_names: true,
        abort_rule: true,
        scans_usage: false,
        paid_requests: true,
        path_style,
        dashboard: None,
    }
}

/// The secret key, and the session token of temporary credentials.
fn split_secret(stored: &str) -> (&str, Option<&str>) {
    match stored.split_once('\n') {
        Some((key, token)) => (
            key.trim(),
            Some(token.trim()).filter(|token| !token.is_empty()),
        ),
        None => (stored.trim(), None),
    }
}

/// Why a profile gave no credentials.
fn no_credentials(profile: &str, chain: &str) -> AppError {
    let low = chain.to_lowercase();
    let says = |words: &[&str]| words.iter().any(|w| low.contains(w));
    AppError::Database(
        if says(&[
            "was not defined",
            "could not find",
            "no profile",
            "not found in",
        ]) && !low.contains("sso")
        {
            format!(
                "There is no profile {profile} in ~/.aws/config or ~/.aws/credentials. Check its \
                 name."
            )
        } else if says(&["sso", "token", "expired"]) {
            expired(Some(profile))
        } else {
            format!("The profile {profile} gave no credentials. AWS said: {chain}")
        },
    )
}

fn expired(profile: Option<&str>) -> String {
    match profile {
        Some(p) => {
            format!("Your sign-in has expired. Run `aws sso login --profile {p}` and try again.")
        }
        None => "Your sign-in has expired. Temporary credentials last some hours: paste new ones, \
                 with their session token."
            .into(),
    }
}

/// A sentence for a request that got no answer.
fn unreachable(chain: &str, endpoint: Option<&str>) -> AppError {
    let low = chain.to_lowercase();
    AppError::Database(match endpoint {
        Some(url) => format!("Nothing answered at {url}. Check the custom endpoint."),
        None if low.contains("timed out") || low.contains("timeout") => {
            "AWS took too long to answer. Try again.".into()
        }
        None => "AWS did not answer. Check that this computer is online, and the region.".into(),
    })
}

/// Everything a connection is made of, before the first request.
struct Setup {
    region: String,
    endpoint: Option<String>,
    named: Vec<String>,
    provider: SharedCredentialsProvider,
    /// The shared profile's name, when that is what signs.
    from_profile: Option<String>,
    http: SharedHttpClient,
}

impl Setup {
    fn new(params: &ConnectionParams, secret: Option<&ConnectSecret>) -> Result<Self, AppError> {
        let ConnectionParams::S3 {
            region,
            auth,
            endpoint,
            buckets,
        } = params
        else {
            return Err(AppError::Invalid(format!(
                "the Amazon S3 connector received {} parameters",
                params.engine().display_name()
            )));
        };
        if let Some(url) = endpoint {
            if !(url.starts_with("https://") || url.starts_with("http://")) {
                return Err(AppError::Invalid(
                    "the custom endpoint starts with https:// or http://".into(),
                ));
            }
        }
        let http = client::connector(None, false)?;
        let (provider, from_profile) = match auth {
            DynamoAuth::Profile { profile } => {
                let config = ProviderConfig::default()
                    .with_region(Some(Region::new(region.clone())))
                    .with_http_client(http.clone());
                let provider = ProfileFileCredentialsProvider::builder()
                    .configure(&config)
                    .profile_name(profile)
                    .build();
                (
                    SharedCredentialsProvider::new(provider),
                    Some(profile.clone()),
                )
            }
            DynamoAuth::Keys { access_key_id } => {
                let (key, token) = split_secret(db_password(secret).unwrap_or(""));
                let keys = Credentials::new(
                    access_key_id,
                    key,
                    token.map(str::to_string),
                    None,
                    "bytetable",
                );
                (SharedCredentialsProvider::new(keys), None)
            }
        };
        Ok(Self {
            region: region.clone(),
            endpoint: endpoint.clone(),
            named: buckets.clone(),
            provider,
            from_profile,
            http,
        })
    }

    async fn credentials(&self) -> Result<Credentials, AppError> {
        self.provider.provide_credentials().await.map_err(|e| {
            let profile = self.from_profile.as_deref().unwrap_or("default");
            no_credentials(profile, &error::chain(&e))
        })
    }

    fn connection(&self) -> S3Connection {
        let mut config = client::config(&self.region, self.http.clone())
            .credentials_provider(self.provider.clone());
        if let Some(url) = &self.endpoint {
            config = config.endpoint_url(url).force_path_style(true);
        }
        let config = config.build();
        let home = Client::from_conf(config.clone());
        let info = EngineInfo {
            engine: Engine::S3,
            server_version: "S3 API".into(),
        };
        let mut connection = S3Connection::new(
            home.clone(),
            home,
            self.region.clone(),
            info,
            profile(&self.region, self.endpoint.is_some()),
        );
        connection.regional = Some(Regional::new(config));
        connection.named = self.named.clone();
        connection.checksums = true;
        connection
    }
}

async fn connect(
    params: &ConnectionParams,
    secret: Option<&ConnectSecret>,
) -> Result<S3Connection, AppError> {
    let setup = Setup::new(params, secret)?;
    let credentials = setup.credentials().await?;
    let mut connection = setup.connection();
    let from_profile = setup.from_profile.clone();
    let refused = move |code: &str| {
        matches!(
            code,
            "ExpiredToken" | "ExpiredTokenException" | "TokenRefreshRequired" | "InvalidToken"
        )
        .then(|| AppError::Database(expired(from_profile.as_deref())))
    };
    first_look(
        &connection.home(),
        &setup.named,
        &|chain| unreachable(chain, setup.endpoint.as_deref()),
        &refused,
    )
    .await?;
    if setup.endpoint.is_none() {
        let asked = account::public_access_blocked(&credentials, &setup.region);
        connection.account_blocked = tokio::time::timeout(Duration::from_secs(5), asked)
            .await
            .ok()
            .flatten()
            .unwrap_or(false);
    }
    Ok(connection)
}

#[async_trait]
impl Connector for S3Connector {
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
        use crate::shared::object_store::ObjectStoreConnection;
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
mod tests;
