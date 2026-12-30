//! Building the S3 client: endpoint, credentials, trust and the SSH tunnel.
//!
//! Two clients come out of it. `client` talks to the server, through the tunnel
//! when there is one. `presigner` never sends anything: it signs share links for
//! the address the user typed, because a link to a tunnel's local port would
//! open nowhere else.
//!
//! A tunnelled client keeps the real host name in its URL and resolves it to the
//! tunnel, so the certificate is still checked against the real name and
//! host-style bucket addresses still work.

use std::net::{IpAddr, Ipv4Addr};
use std::time::Duration;

use aws_credential_types::Credentials;
use aws_sdk_s3::config::retry::RetryConfig;
use aws_sdk_s3::config::timeout::TimeoutConfig;
use aws_sdk_s3::config::{
    BehaviorVersion, Region, RequestChecksumCalculation, ResponseChecksumValidation,
};
use aws_sdk_s3::Client;
use aws_smithy_http_client::tls::{rustls_provider::CryptoMode, Provider, TlsContext, TrustStore};
use aws_smithy_http_client::Builder;
use aws_smithy_runtime_api::client::dns::{DnsFuture, ResolveDns};

use crate::shared::engine::ConnectionParams;
use crate::shared::error::AppError;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// Attempts per request. A part of a large upload has to survive a dropped
/// connection.
const ATTEMPTS: u32 = 4;

pub(in crate::engines) struct Built {
    pub client: Client,
    pub presigner: Client,
    /// For the calls the S3 SDK has no word for, through the tunnel too.
    pub http: reqwest::Client,
    /// What `http` dials.
    pub dial: String,
    pub region: String,
    pub credentials: Credentials,
    pub port: u16,
}

/// Where a client goes and whom it signs as.
pub(in crate::engines) struct Target {
    pub scheme: &'static str,
    pub host: String,
    pub port: u16,
    pub region: String,
    pub access_key: String,
    pub path_style: bool,
    /// A PEM file.
    pub ca_cert: Option<String>,
}

impl Target {
    pub fn minio(params: &ConnectionParams) -> Result<Self, AppError> {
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
        Ok(Self {
            scheme: protocol.as_scheme(),
            host: host.clone(),
            port: *port,
            region: region.clone().unwrap_or_else(|| "us-east-1".to_string()),
            access_key: access_key.clone(),
            path_style: *path_style,
            ca_cert: ca_cert.clone(),
        })
    }
}

/// Every name resolves to the tunnel's local end.
#[derive(Debug, Clone)]
struct ToTunnel;

impl ResolveDns for ToTunnel {
    fn resolve_dns<'a>(&'a self, _name: &'a str) -> DnsFuture<'a> {
        DnsFuture::ready(Ok(vec![IpAddr::V4(Ipv4Addr::LOCALHOST)]))
    }
}

pub(in crate::engines) fn build(
    target: &Target,
    secret_key: &str,
    tunnel_port: Option<u16>,
) -> Result<Built, AppError> {
    let Target {
        scheme,
        host,
        port,
        region,
        access_key,
        path_style,
        ca_cert,
    } = target;
    // A link others open does not carry the port every browser assumes.
    let endpoint = match (*scheme, *port) {
        ("https", 443) | ("http", 80) => format!("{scheme}://{host}"),
        _ => format!("{scheme}://{host}:{port}"),
    };
    let dial = format!("{scheme}://{host}:{}", tunnel_port.unwrap_or(*port));
    let region = region.clone();
    let credentials = Credentials::new(access_key, secret_key, None, None, "bytetable");

    let ca = match ca_cert.as_deref().filter(|p| !p.trim().is_empty()) {
        Some(path) => Some(read_ca(path)?),
        None => None,
    };

    let mut http = reqwest::Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .timeout(Duration::from_secs(30));
    if tunnel_port.is_some() {
        http = http.resolve(host, (Ipv4Addr::LOCALHOST, 0).into());
    }
    for cert in ca.iter().flat_map(|c| c.certs.iter().cloned()) {
        http = http.add_root_certificate(cert);
    }
    // This also proves the CA can be used: the SDK's own TLS setup panics on
    // one that cannot, so it must be refused here first.
    let http = http.build().map_err(|_| {
        AppError::Invalid("the CA certificate is not one this computer can use".into())
    })?;

    let mut trust = TrustStore::empty().with_native_roots(true);
    if let Some(ca) = &ca {
        trust = trust.with_pem_certificate(ca.pem.clone());
    }
    let tls = TlsContext::builder()
        .with_trust_store(trust)
        .build()
        .map_err(|e| AppError::Database(format!("TLS could not be set up ({e}).")))?;
    let connector = Builder::new()
        .tls_provider(Provider::Rustls(CryptoMode::AwsLc))
        .tls_context(tls);
    let connector = if tunnel_port.is_some() {
        connector.build_with_resolver(ToTunnel)
    } else {
        connector.build_https()
    };

    let config = |url: &str| {
        aws_sdk_s3::Config::builder()
            .behavior_version(BehaviorVersion::latest())
            .region(Region::new(region.clone()))
            .credentials_provider(credentials.clone())
            .endpoint_url(url)
            .force_path_style(*path_style)
            // The newer checksum trailers are refused by many S3-compatible
            // stores, so send one only where the call requires it.
            .request_checksum_calculation(RequestChecksumCalculation::WhenRequired)
            .response_checksum_validation(ResponseChecksumValidation::WhenRequired)
            .retry_config(RetryConfig::standard().with_max_attempts(ATTEMPTS))
            .timeout_config(
                TimeoutConfig::builder()
                    .connect_timeout(CONNECT_TIMEOUT)
                    .build(),
            )
            .http_client(connector.clone())
            .build()
    };
    Ok(Built {
        client: Client::from_conf(config(&dial)),
        presigner: Client::from_conf(config(&endpoint)),
        http,
        dial,
        region,
        credentials,
        port: *port,
    })
}

struct Ca {
    pem: Vec<u8>,
    certs: Vec<reqwest::Certificate>,
}

fn read_ca(path: &str) -> Result<Ca, AppError> {
    let pem = std::fs::read(path).map_err(|e| {
        AppError::Invalid(format!(
            "the CA certificate '{path}' could not be read ({e})"
        ))
    })?;
    let certs = reqwest::Certificate::from_pem_bundle(&pem)
        .ok()
        .filter(|c| !c.is_empty())
        .ok_or_else(|| AppError::Invalid(format!("'{path}' is not a certificate in PEM format")))?;
    Ok(Ca { pem, certs })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn target(ca_cert: Option<String>) -> Target {
        Target {
            scheme: "https",
            host: "files.example.test".into(),
            port: 9000,
            region: "us-east-1".into(),
            access_key: "key".into(),
            path_style: true,
            ca_cert,
        }
    }

    #[test]
    fn a_bad_ca_file_is_refused_and_never_panics() {
        let dir = tempfile::tempdir().unwrap();
        for (name, body) in [
            ("empty.pem", ""),
            ("text.pem", "not a certificate"),
            (
                "junk.pem",
                "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n",
            ),
        ] {
            let path = dir.path().join(name);
            std::fs::write(&path, body).unwrap();
            let r = build(&target(Some(path.display().to_string())), "s", None);
            assert!(matches!(r, Err(AppError::Invalid(_))), "{name}");
        }
        assert!(build(&target(Some("/no/such/file".into())), "s", None).is_err());
    }

    #[tokio::test]
    async fn a_tunnel_changes_what_is_dialled_and_not_the_links() {
        use aws_sdk_s3::presigning::PresigningConfig;
        let b = build(&target(None), "s", Some(40123)).unwrap();
        assert_eq!(b.dial, "https://files.example.test:40123");
        let link = b
            .presigner
            .get_object()
            .bucket("media")
            .key("a b.txt")
            .presigned(PresigningConfig::expires_in(Duration::from_secs(60)).unwrap())
            .await
            .unwrap();
        assert!(link
            .uri()
            .starts_with("https://files.example.test:9000/media/a%20b.txt?"));
    }
}
