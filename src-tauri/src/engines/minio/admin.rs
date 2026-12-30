//! The few MinIO admin calls the S3 API has no word for: a bucket's size limit,
//! the usage scan and the drives. Signed with SigV4 like any S3 request.
//!
//! Endpoints and payloads were checked against MinIO RELEASE.2026-08-04:
//! `GET info`, `GET datausageinfo`, `GET get-bucket-quota?bucket=` and
//! `PUT set-bucket-quota?bucket=` under `/minio/admin/v3/`, all plain JSON. Any
//! refusal, or an answer that is not that JSON, means "no admin API here".

use std::time::SystemTime;

use async_trait::async_trait;
use aws_credential_types::Credentials;
use aws_sigv4::http_request::{
    sign, PayloadChecksumKind, SignableBody, SignableRequest, SigningSettings,
};
use aws_sigv4::sign::v4;
use aws_smithy_runtime_api::client::identity::Identity;
use serde_json::Value;

use crate::engines::s3::AdminApi;
use crate::shared::error::AppError;
use crate::shared::object_store::{Quota, ScannedBucket, ServerUsage};

pub(super) struct Admin {
    pub http: reqwest::Client,
    pub base: String,
    pub region: String,
    pub credentials: Credentials,
}

impl Admin {
    async fn call(
        &self,
        method: &str,
        path: &str,
        body: Vec<u8>,
    ) -> Result<(u16, String), AppError> {
        let failed = |_| AppError::Database("The server's admin API did not answer.".into());
        let url = format!("{}/minio/admin/v3/{path}", self.base);
        let mut settings = SigningSettings::default();
        settings.payload_checksum_kind = PayloadChecksumKind::XAmzSha256;
        let identity: Identity = self.credentials.clone().into();
        let sign_error =
            || AppError::Database("The request to the admin API could not be signed.".to_string());
        let params = v4::SigningParams::builder()
            .identity(&identity)
            .region(&self.region)
            .name("s3")
            .time(SystemTime::now())
            .settings(settings)
            .build()
            .map_err(|_| sign_error())?
            .into();
        let request =
            SignableRequest::new(method, &url, std::iter::empty(), SignableBody::Bytes(&body))
                .map_err(|_| sign_error())?;
        let (signed, _) = sign(request, &params)
            .map_err(|_| sign_error())?
            .into_parts();
        let method = reqwest::Method::from_bytes(method.as_bytes()).map_err(|_| sign_error())?;
        let mut out = self.http.request(method, &url).body(body);
        for (name, value) in signed.headers() {
            out = out.header(name, value);
        }
        let response = out.send().await.map_err(failed)?;
        let status = response.status().as_u16();
        Ok((status, response.text().await.map_err(failed)?))
    }

    async fn get(&self, path: &str) -> Option<Value> {
        match self.call("GET", path, Vec::new()).await {
            Ok((200, body)) => serde_json::from_str(&body).ok(),
            _ => None,
        }
    }

    /// The server's version (`2026-08-04T00:00:00Z`), when it tells this key.
    pub async fn version(&self) -> Option<String> {
        let info = self.get("info").await?;
        Some(info.pointer("/servers/0/version")?.as_str()?.to_string())
    }
}

#[async_trait]
impl AdminApi for Admin {
    async fn usage(&self) -> Option<ServerUsage> {
        let info = self.get("info").await?;
        let scan = self.get("datausageinfo").await.unwrap_or(Value::Null);
        Some(parse_usage(&info, &scan))
    }

    async fn quota(&self, bucket: &str) -> Quota {
        match self.get(&format!("get-bucket-quota?bucket={bucket}")).await {
            // Older servers say `quota`, newer ones fill `size` as well.
            Some(v) if v.is_object() => Quota::Known {
                limit: ["quota", "size"]
                    .iter()
                    .find_map(|k| v.get(k).and_then(Value::as_u64).filter(|n| *n > 0)),
            },
            _ => Quota::Unavailable,
        }
    }

    async fn set_quota(&self, bucket: &str, limit: Option<u64>) -> Result<(), AppError> {
        let body = match limit {
            Some(n) => serde_json::json!({ "quota": n, "quotatype": "hard" }),
            None => serde_json::json!({ "quota": 0 }),
        };
        let (status, answer) = self
            .call(
                "PUT",
                &format!("set-bucket-quota?bucket={bucket}"),
                body.to_string().into_bytes(),
            )
            .await?;
        match status {
            200 | 204 => Ok(()),
            401 | 403 => Err(AppError::Unsupported(
                "This access key is not allowed to change size limits.".into(),
            )),
            _ => {
                let said = serde_json::from_str::<Value>(&answer)
                    .ok()
                    .and_then(|v| v.get("Message")?.as_str().map(str::to_string));
                Err(AppError::Database(format!(
                    "The size limit could not be changed. {}",
                    said.unwrap_or_else(|| format!("The server answered HTTP {status}."))
                )))
            }
        }
    }
}

fn parse_usage(info: &Value, scan: &Value) -> ServerUsage {
    let drives: Vec<&Value> = info
        .get("servers")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|s| s.get("drives").and_then(Value::as_array))
        .flatten()
        .collect();
    let sum = |field: &str| {
        drives
            .iter()
            .filter_map(|d| d.get(field).and_then(Value::as_u64))
            .sum()
    };
    let buckets = scan
        .get("bucketsUsageInfo")
        .and_then(Value::as_object)
        .map(|m| {
            m.iter()
                .map(|(name, b)| {
                    let n = |k: &str| b.get(k).and_then(Value::as_u64).unwrap_or(0);
                    (
                        name.clone(),
                        ScannedBucket {
                            size: n("size"),
                            objects: n("objectsCount"),
                        },
                    )
                })
                .collect()
        })
        .unwrap_or_default();
    ServerUsage {
        drives: drives.len() as u32,
        capacity: sum("totalspace"),
        used: sum("usedspace"),
        buckets,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn usage_adds_up_drives_and_reads_the_scan() {
        let info = json!({ "servers": [
            { "drives": [{ "totalspace": 100, "usedspace": 40 }] },
            { "drives": [{ "totalspace": 100, "usedspace": 10 }] },
        ]});
        let scan = json!({ "bucketsUsageInfo": { "a": { "size": 7, "objectsCount": 2 } } });
        let u = parse_usage(&info, &scan);
        assert_eq!((u.drives, u.capacity, u.used), (2, 200, 50));
        assert_eq!((u.buckets["a"].size, u.buckets["a"].objects), (7, 2));
        // A server that has not scanned yet says null.
        let fresh = parse_usage(&info, &json!({ "bucketsUsageInfo": null }));
        assert!(fresh.buckets.is_empty());
    }
}
