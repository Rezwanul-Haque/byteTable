//! Reads: buckets, listings, versions, heads, ranges and bucket settings.

use std::collections::BTreeMap;
use std::time::Duration;

use async_trait::async_trait;
use aws_sdk_s3::error::ProvideErrorMetadata;
use aws_sdk_s3::presigning::PresigningConfig;
use aws_sdk_s3::primitives::DateTime;
use aws_sdk_s3::types::{BucketVersioningStatus, ExpirationStatus};
use futures_util::{stream, StreamExt};
use serde::{Deserialize, Serialize};

use super::error::map;
use super::MinioConnection;
use crate::shared::error::AppError;
use crate::shared::object_store::{
    classify_policy, AccessModel, BucketAccess, BucketFlags, BucketInfo, LifecycleRule, ListPage,
    ListQuery, LockRule, ObjectBytes, ObjectEntry, ObjectHead, ObjectReader, ObjectStream,
    ObjectVersion, Quota, ServerUsage, UnfinishedUpload, VersionPage, Versioning,
};

/// Names per listing request: the most S3 gives.
const PAGE: i32 = 1000;
/// Unfinished uploads whose parts are counted. A bucket with more still lists
/// them, without a size.
const COUNTED_UPLOADS: usize = 200;

pub(super) fn millis(t: Option<&DateTime>) -> i64 {
    t.and_then(|t| t.to_millis().ok()).unwrap_or(0)
}

fn bytes(n: Option<i64>) -> u64 {
    n.unwrap_or(0).max(0) as u64
}

fn etag(e: Option<&str>) -> String {
    e.unwrap_or_default().trim_matches('"').to_string()
}

/// Where a versions listing continues: S3 needs both halves.
#[derive(Serialize, Deserialize)]
struct VersionToken {
    key: String,
    id: Option<String>,
}

/// Only the codes that mean "nothing is set" count as empty.
fn or_unset<T, E>(
    what: &str,
    unset: &[&str],
    result: Result<T, aws_sdk_s3::error::SdkError<E>>,
) -> Result<Option<T>, AppError>
where
    E: ProvideErrorMetadata + std::error::Error + Send + Sync + 'static,
{
    match result {
        Ok(v) => Ok(Some(v)),
        Err(e) if e.code().is_some_and(|c| unset.contains(&c)) => Ok(None),
        Err(e) => Err(map(what, e)),
    }
}

impl MinioConnection {
    /// Which of the profile's places a bucket is in. `None` when the store does
    /// not say, or says only that it chose by itself.
    async fn place(&self, bucket: &str) -> Option<String> {
        if self.profile.places.is_empty() {
            return None;
        }
        let known = self.places.lock().unwrap().get(bucket).cloned();
        if let Some(place) = known {
            return place;
        }
        let out = self
            .client
            .get_bucket_location()
            .bucket(bucket)
            .send()
            .await
            .ok()?;
        let place = out
            .location_constraint()
            .map(|l| l.as_str().to_uppercase())
            .filter(|l| self.profile.places.contains(l));
        self.places
            .lock()
            .unwrap()
            .insert(bucket.to_string(), place.clone());
        place
    }

    async fn lock(&self, bucket: &str) -> Option<LockRule> {
        let out = self
            .client
            .get_object_lock_configuration()
            .bucket(bucket)
            .send()
            .await
            .ok()?;
        let config = out.object_lock_configuration()?;
        config.object_lock_enabled()?;
        let rule = config.rule().and_then(|r| r.default_retention());
        Some(LockRule {
            mode: rule
                .and_then(|r| r.mode())
                .map(|m| m.as_str().to_lowercase())
                .unwrap_or_default(),
            days: rule
                .map(|r| r.days().unwrap_or(0) + r.years().unwrap_or(0) * 365)
                .unwrap_or(0)
                .max(0) as u32,
        })
    }
}

#[async_trait]
impl ObjectReader for MinioConnection {
    async fn list_buckets(&self) -> Result<Vec<BucketInfo>, AppError> {
        if !self.named.is_empty() {
            return Ok(self
                .named
                .iter()
                .map(|name| BucketInfo {
                    name: name.clone(),
                    created: None,
                })
                .collect());
        }
        let mut found = Vec::new();
        let mut token = None;
        loop {
            let out = self
                .client
                .list_buckets()
                .set_continuation_token(token)
                .send()
                .await
                .map_err(|e| map("list buckets", e))?;
            found.extend(out.buckets().iter().filter_map(|b| {
                Some(BucketInfo {
                    name: b.name()?.to_string(),
                    created: b.creation_date().map(|d| millis(Some(d))),
                })
            }));
            token = out
                .continuation_token()
                .filter(|t| !t.is_empty())
                .map(str::to_string);
            if token.is_none() {
                return Ok(found);
            }
        }
    }

    async fn bucket_flags(&self, bucket: &str) -> BucketFlags {
        let public_address = self
            .public_addresses
            .iter()
            .find(|p| p.bucket == bucket)
            .map(|p| p.address.clone());
        let versioning = async {
            if !self.profile.versioning {
                return Versioning::Off;
            }
            match self
                .client
                .get_bucket_versioning()
                .bucket(bucket)
                .send()
                .await
            {
                Ok(v) => match v.status() {
                    Some(BucketVersioningStatus::Enabled) => Versioning::On,
                    Some(BucketVersioningStatus::Suspended) => Versioning::Paused,
                    _ => Versioning::Off,
                },
                Err(_) => Versioning::Unknown,
            }
        };
        let lock = async {
            match self.profile.lock {
                true => self.lock(bucket).await,
                false => None,
            }
        };
        let (policy, versioning, lock, place) =
            tokio::join!(self.policy(bucket), versioning, lock, self.place(bucket));
        let (access, listable) = match (self.profile.access, policy) {
            (AccessModel::External, _) if public_address.is_some() => {
                (BucketAccess::PublicRead, false)
            }
            (AccessModel::External, _) => (BucketAccess::Private, false),
            (AccessModel::Policy, Ok(p)) => classify_policy(bucket, p.as_deref()),
            (AccessModel::Policy, Err(_)) => (BucketAccess::Unknown, false),
        };
        BucketFlags {
            access,
            listable,
            versioning,
            lock,
            place,
            public_address,
        }
    }

    async fn list(&self, q: &ListQuery) -> Result<ListPage, AppError> {
        let out = self
            .client
            .list_objects_v2()
            .bucket(&q.bucket)
            .prefix(&q.prefix)
            .set_delimiter(q.folded.then(|| "/".to_string()))
            .set_continuation_token(q.token.clone())
            .max_keys(PAGE)
            .send()
            .await
            .map_err(|e| map("list this bucket", e))?;
        Ok(ListPage {
            folders: out
                .common_prefixes()
                .iter()
                .filter_map(|p| p.prefix().map(str::to_string))
                .collect(),
            objects: out
                .contents()
                .iter()
                .filter_map(|o| {
                    Some(ObjectEntry {
                        key: o.key()?.to_string(),
                        size: bytes(o.size()),
                        modified: millis(o.last_modified()),
                        etag: etag(o.e_tag()),
                        storage_class: o
                            .storage_class()
                            .map_or("STANDARD", |c| c.as_str())
                            .to_string(),
                    })
                })
                .collect(),
            next: out.next_continuation_token().map(str::to_string),
        })
    }

    async fn versions(&self, q: &ListQuery) -> Result<VersionPage, AppError> {
        self.needs(self.profile.versioning, "earlier versions")?;
        let from: Option<VersionToken> = q
            .token
            .as_deref()
            .and_then(|t| serde_json::from_str(t).ok());
        let (key, id) = from.map_or((None, None), |t| (Some(t.key), t.id));
        let out = self
            .client
            .list_object_versions()
            .bucket(&q.bucket)
            .prefix(&q.prefix)
            .set_delimiter(q.folded.then(|| "/".to_string()))
            .set_key_marker(key)
            .set_version_id_marker(id)
            .max_keys(PAGE)
            .send()
            .await
            .map_err(|e| map("list versions in this bucket", e))?;
        // S3 returns data and markers as two lists; put them back in order.
        let mut versions: Vec<ObjectVersion> = out
            .versions()
            .iter()
            .filter_map(|v| {
                Some(ObjectVersion {
                    key: v.key()?.to_string(),
                    id: v.version_id().unwrap_or("null").to_string(),
                    size: bytes(v.size()),
                    modified: millis(v.last_modified()),
                    latest: v.is_latest().unwrap_or(false),
                    marker: false,
                })
            })
            .chain(out.delete_markers().iter().filter_map(|m| {
                Some(ObjectVersion {
                    key: m.key()?.to_string(),
                    id: m.version_id().unwrap_or("null").to_string(),
                    size: 0,
                    modified: millis(m.last_modified()),
                    latest: m.is_latest().unwrap_or(false),
                    marker: true,
                })
            }))
            .collect();
        versions.sort_by(|a, b| {
            a.key
                .cmp(&b.key)
                .then(b.latest.cmp(&a.latest))
                .then(b.modified.cmp(&a.modified))
        });
        let next = out
            .is_truncated()
            .unwrap_or(false)
            .then(|| {
                serde_json::to_string(&VersionToken {
                    key: out.next_key_marker()?.to_string(),
                    id: out
                        .next_version_id_marker()
                        .filter(|i| !i.is_empty())
                        .map(str::to_string),
                })
                .ok()
            })
            .flatten();
        Ok(VersionPage {
            folders: out
                .common_prefixes()
                .iter()
                .filter_map(|p| p.prefix().map(str::to_string))
                .collect(),
            versions,
            next,
        })
    }

    async fn head(
        &self,
        bucket: &str,
        key: &str,
        version: Option<&str>,
    ) -> Result<ObjectHead, AppError> {
        let head = self
            .client
            .head_object()
            .bucket(bucket)
            .key(key)
            .set_version_id(version.map(str::to_string));
        let tags = async {
            if !self.profile.tags {
                return Some(BTreeMap::new());
            }
            let out = self
                .client
                .get_object_tagging()
                .bucket(bucket)
                .key(key)
                .set_version_id(version.map(str::to_string))
                .send()
                .await
                .ok()?;
            let pairs = out.tag_set().iter();
            Some(
                pairs
                    .map(|t| (t.key().to_string(), t.value().to_string()))
                    .collect(),
            )
        };
        let (h, tags) = tokio::join!(head.send(), tags);
        let h = h.map_err(|e| map("read this object", e))?;
        let tags_known = tags.is_some();
        let mut metadata: BTreeMap<String, String> = h
            .metadata()
            .into_iter()
            .flatten()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        for (name, value) in [
            ("cache-control", h.cache_control()),
            ("content-disposition", h.content_disposition()),
            ("content-encoding", h.content_encoding()),
            ("content-language", h.content_language()),
        ] {
            if let Some(v) = value.filter(|v| !v.is_empty()) {
                metadata.insert(name.to_string(), v.to_string());
            }
        }
        Ok(ObjectHead {
            key: key.to_string(),
            size: bytes(h.content_length()),
            modified: millis(h.last_modified()),
            etag: etag(h.e_tag()),
            content_type: h
                .content_type()
                .unwrap_or("application/octet-stream")
                .to_string(),
            storage_class: h
                .storage_class()
                .map_or("STANDARD", |c| c.as_str())
                .to_string(),
            metadata,
            tags: tags.unwrap_or_default(),
            tags_known,
            lock_mode: h.object_lock_mode().map(|m| m.as_str().to_lowercase()),
            lock_until: h.object_lock_retain_until_date().map(|d| millis(Some(d))),
            legal_hold: h
                .object_lock_legal_hold_status()
                .is_some_and(|s| s.as_str() == "ON"),
            version_id: h.version_id().map(str::to_string),
        })
    }

    async fn exists(&self, bucket: &str, key: &str) -> Result<bool, AppError> {
        match self
            .client
            .head_object()
            .bucket(bucket)
            .key(key)
            .send()
            .await
        {
            Ok(_) => Ok(true),
            Err(e) => match map("check for this object", e) {
                AppError::NotFound(_) => Ok(false),
                other => Err(other),
            },
        }
    }

    async fn read(
        &self,
        bucket: &str,
        key: &str,
        version: Option<&str>,
        start: u64,
        len: u64,
    ) -> Result<ObjectBytes, AppError> {
        let sent = self
            .client
            .get_object()
            .bucket(bucket)
            .key(key)
            .set_version_id(version.map(str::to_string))
            .range(format!("bytes={start}-{}", start + len.max(1) - 1))
            .send()
            .await;
        let out = match sent {
            Ok(out) => out,
            // An empty object has no range to give.
            Err(e) if e.code() == Some("InvalidRange") => {
                let head = self.head(bucket, key, version).await?;
                return Ok(ObjectBytes {
                    bytes: Vec::new(),
                    total: head.size,
                    content_type: head.content_type,
                });
            }
            Err(e) => return Err(map("read this object", e)),
        };
        let total = out
            .content_range()
            .and_then(|r| r.rsplit('/').next()?.parse().ok())
            .unwrap_or_else(|| bytes(out.content_length()));
        let content_type = out
            .content_type()
            .unwrap_or("application/octet-stream")
            .to_string();
        let body = out.body.collect().await.map_err(|_| {
            AppError::Database("The connection dropped while reading this object.".into())
        })?;
        Ok(ObjectBytes {
            bytes: body.to_vec(),
            total,
            content_type,
        })
    }

    async fn open(
        &self,
        bucket: &str,
        key: &str,
        offset: u64,
        if_etag: Option<&str>,
    ) -> Result<ObjectStream, AppError> {
        let out = self
            .client
            .get_object()
            .bucket(bucket)
            .key(key)
            .set_range((offset > 0).then(|| format!("bytes={offset}-")))
            .set_if_match(if_etag.map(|e| format!("\"{e}\"")))
            .send()
            .await
            .map_err(|e| map("download this object", e))?;
        Ok(ObjectStream {
            etag: etag(out.e_tag()),
            body: Box::pin(out.body.into_async_read()),
        })
    }

    async fn policy(&self, bucket: &str) -> Result<Option<String>, AppError> {
        if self.profile.access != AccessModel::Policy {
            return Ok(None);
        }
        Ok(or_unset(
            "read this bucket's policy",
            &["NoSuchBucketPolicy", "NotImplemented"],
            self.client.get_bucket_policy().bucket(bucket).send().await,
        )?
        .and_then(|o| o.policy().map(str::to_string)))
    }

    async fn lifecycle(&self, bucket: &str) -> Result<Vec<LifecycleRule>, AppError> {
        Ok(self
            .rules(bucket)
            .await?
            .iter()
            .enumerate()
            .map(|(i, r)| {
                let filter = r.filter();
                let days = |n: Option<i32>| n.filter(|n| *n > 0).map(|n| n as u32);
                let expiration = r.expiration();
                // One plain move to a class ByteTable knows can be shown.
                let moved = match r.transitions() {
                    [t] => t
                        .storage_class()
                        .map(|c| c.as_str().to_string())
                        .filter(|c| self.profile.classes.contains(c))
                        .zip(days(t.days())),
                    _ => None,
                };
                #[allow(deprecated)]
                let old_prefix = r.prefix();
                LifecycleRule {
                    id: super::rule_id(r, i),
                    prefix: filter
                        .and_then(|f| f.prefix().or_else(|| f.and().and_then(|a| a.prefix())))
                        .or(old_prefix)
                        .unwrap_or_default()
                        .to_string(),
                    enabled: *r.status() == ExpirationStatus::Enabled,
                    expire_days: days(expiration.and_then(|e| e.days())),
                    noncurrent_days: days(
                        r.noncurrent_version_expiration()
                            .and_then(|e| e.noncurrent_days()),
                    ),
                    abort_days: days(
                        r.abort_incomplete_multipart_upload()
                            .and_then(|a| a.days_after_initiation()),
                    ),
                    other: (moved.is_none() && !r.transitions().is_empty())
                        || !r.noncurrent_version_transitions().is_empty()
                        || expiration.is_some_and(|e| {
                            e.date().is_some() || e.expired_object_delete_marker() == Some(true)
                        })
                        || filter.is_some_and(|f| {
                            f.tag().is_some()
                                || f.object_size_greater_than().is_some()
                                || f.object_size_less_than().is_some()
                                || f.and().is_some()
                        }),
                    move_days: moved.as_ref().map(|(_, days)| *days),
                    move_to: moved.map(|(class, _)| class),
                }
            })
            .collect())
    }

    async fn unfinished_uploads(&self, bucket: &str) -> Result<Vec<UnfinishedUpload>, AppError> {
        // Always the whole bucket: MinIO answers a folder prefix with nothing.
        let mut found = Vec::new();
        let (mut key, mut id) = (None, None);
        loop {
            let out = self
                .client
                .list_multipart_uploads()
                .bucket(bucket)
                .set_key_marker(key)
                .set_upload_id_marker(id)
                .send()
                .await
                .map_err(|e| map("list unfinished uploads", e))?;
            found.extend(out.uploads().iter().filter_map(|u| {
                Some(UnfinishedUpload {
                    key: u.key()?.to_string(),
                    id: u.upload_id()?.to_string(),
                    started: millis(u.initiated()),
                    parts: 0,
                    size: 0,
                })
            }));
            key = out.next_key_marker().map(str::to_string);
            id = out.next_upload_id_marker().map(str::to_string);
            if !out.is_truncated().unwrap_or(false) || key.is_none() {
                break;
            }
        }
        let uncounted = found.split_off(found.len().min(COUNTED_UPLOADS));
        let mut counted: Vec<UnfinishedUpload> = stream::iter(found)
            .map(|mut u| async move {
                let mut marker = None;
                while let Ok(out) = self
                    .client
                    .list_parts()
                    .bucket(bucket)
                    .key(&u.key)
                    .upload_id(&u.id)
                    .set_part_number_marker(marker)
                    .send()
                    .await
                {
                    u.parts += out.parts().len() as u32;
                    u.size += out.parts().iter().map(|p| bytes(p.size())).sum::<u64>();
                    marker = out.next_part_number_marker().map(str::to_string);
                    if !out.is_truncated().unwrap_or(false) || marker.is_none() {
                        break;
                    }
                }
                u
            })
            .buffered(8)
            .collect()
            .await;
        counted.extend(uncounted);
        Ok(counted)
    }

    async fn bucket_tags(&self, bucket: &str) -> Result<BTreeMap<String, String>, AppError> {
        if !self.profile.bucket_tags {
            return Ok(BTreeMap::new());
        }
        Ok(or_unset(
            "read this bucket's tags",
            &["NoSuchTagSet", "NoSuchTagSetError", "NotImplemented"],
            self.client.get_bucket_tagging().bucket(bucket).send().await,
        )?
        .map(|o| {
            o.tag_set()
                .iter()
                .map(|t| (t.key().to_string(), t.value().to_string()))
                .collect()
        })
        .unwrap_or_default())
    }

    async fn presign(&self, bucket: &str, key: &str, seconds: u64) -> Result<String, AppError> {
        let config = PresigningConfig::expires_in(Duration::from_secs(seconds))
            .map_err(|_| AppError::Invalid("a link can last at most seven days".into()))?;
        let signed = self
            .presigner
            .get_object()
            .bucket(bucket)
            .key(key)
            .presigned(config)
            .await
            .map_err(|e| map("sign this link", e))?;
        Ok(signed.uri().to_string())
    }

    async fn server_usage(&self) -> Option<ServerUsage> {
        self.admin.as_ref()?.usage().await
    }

    async fn quota(&self, bucket: &str) -> Quota {
        match &self.admin {
            Some(admin) => admin.quota(bucket).await,
            None => Quota::Unavailable,
        }
    }
}
