//! Reads: buckets, listings, versions, heads, ranges and bucket settings.

use std::collections::BTreeMap;
use std::time::Duration;

use async_trait::async_trait;
use aws_sdk_s3::error::ProvideErrorMetadata;
use aws_sdk_s3::presigning::PresigningConfig;
use aws_sdk_s3::primitives::{DateTime, DateTimeFormat};
use aws_sdk_s3::types::{
    BucketVersioningStatus, ExpirationStatus, OptionalObjectAttributes, RestoreStatus,
};
use futures_util::{stream, StreamExt};
use serde::{Deserialize, Serialize};

use super::error::map;
use super::S3Connection;
use crate::shared::error::AppError;
use crate::shared::object_store::{
    classify_policy, AccessModel, BucketAccess, BucketFlags, BucketInfo, LifecycleRule, ListPage,
    ListQuery, LockRule, ObjectBytes, ObjectEntry, ObjectHead, ObjectReader, ObjectStream,
    ObjectVersion, PublicBlock, Quota, Restore, ServerUsage, UnfinishedUpload, VersionPage,
    Versioning,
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

fn restore_of(status: Option<&RestoreStatus>) -> Option<Restore> {
    status.map(|s| Restore {
        ongoing: s.is_restore_in_progress().unwrap_or(false),
        until: s.restore_expiry_date().map(|d| millis(Some(d))),
    })
}

/// `ongoing-request="false", expiry-date="Fri, 21 Dec 2012 00:00:00 GMT"`.
fn parse_restore(header: &str) -> Restore {
    Restore {
        ongoing: header.contains("ongoing-request=\"true\""),
        until: header
            .split_once("expiry-date=\"")
            .and_then(|(_, rest)| rest.split('"').next())
            .and_then(|d| DateTime::from_str(d, DateTimeFormat::HttpDate).ok())
            .map(|d| millis(Some(&d))),
    }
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

impl S3Connection {
    /// Which of the profile's places a bucket is in. `None` when the store does
    /// not say, or says only that it chose by itself.
    async fn place(&self, bucket: &str) -> Option<String> {
        if self.profile.places.is_empty() {
            return None;
        }
        if self.regional.is_some() {
            return Some(self.region_of(bucket).await);
        }
        let known = self.places.lock().unwrap().get(bucket).cloned();
        if let Some(place) = known {
            return place;
        }
        let out = self
            .at(bucket)
            .await
            .get_bucket_location()
            .bucket(bucket)
            .send()
            .await
            .ok()?;
        let said = out.location_constraint().map_or("", |l| l.as_str());
        let place = Some(said.to_uppercase()).filter(|l| self.profile.places.contains(l));
        self.places
            .lock()
            .unwrap()
            .insert(bucket.to_string(), place.clone());
        place
    }

    /// Asked for with a listing where objects can be archived: without it a listing
    /// cannot tell a restored object from one that is not.
    fn restore_status(&self) -> Option<Vec<OptionalObjectAttributes>> {
        (!self.profile.archived.is_empty()).then(|| vec![OptionalObjectAttributes::RestoreStatus])
    }

    /// A key that works at home and is unknown in another region means the
    /// account has not turned that region on.
    async fn region_problem(&self, bucket: &str, code: Option<&str>) -> Option<String> {
        if !matches!(
            code,
            Some("InvalidAccessKeyId" | "InvalidToken" | "AuthFailure" | "InvalidClientTokenId")
        ) {
            return None;
        }
        let region = self.region_of(bucket).await;
        (region != self.region)
            .then(|| format!("Your AWS account has not turned on the region {region}."))
    }

    /// Block public access, and whether it holds a public policy back.
    async fn public_block(&self, bucket: &str) -> (PublicBlock, bool) {
        if self.account_blocked {
            return (PublicBlock::Account, true);
        }
        let read = self
            .at(bucket)
            .await
            .get_public_access_block()
            .bucket(bucket)
            .send()
            .await;
        match read {
            Ok(out) => {
                let Some(c) = out.public_access_block_configuration() else {
                    return (PublicBlock::Off, false);
                };
                let set = [
                    c.block_public_acls(),
                    c.ignore_public_acls(),
                    c.block_public_policy(),
                    c.restrict_public_buckets(),
                ];
                let on = set.iter().filter(|s| **s == Some(true)).count();
                let state = match on {
                    4 => PublicBlock::On,
                    0 => PublicBlock::Off,
                    _ => PublicBlock::Partly,
                };
                (state, c.restrict_public_buckets() == Some(true))
            }
            Err(e) if e.code() == Some("NoSuchPublicAccessBlockConfiguration") => {
                (PublicBlock::Off, false)
            }
            Err(_) => (PublicBlock::Unknown, false),
        }
    }

    /// Whether a hand-written policy lets the public in, as S3 judges it.
    async fn policy_is_public(&self, bucket: &str) -> bool {
        self.at(bucket)
            .await
            .get_bucket_policy_status()
            .bucket(bucket)
            .send()
            .await
            .ok()
            .and_then(|o| o.policy_status()?.is_public())
            .unwrap_or(false)
    }

    async fn lock(&self, bucket: &str) -> Option<LockRule> {
        let out = self
            .at(bucket)
            .await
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
impl ObjectReader for S3Connection {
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
                // S3 names each bucket's region only in a listing by pages.
                .set_max_buckets(self.regional.is_some().then_some(PAGE))
                .set_continuation_token(token)
                .send()
                .await
                .map_err(|e| map("list buckets", e))?;
            if let Some(regional) = &self.regional {
                for b in out.buckets() {
                    if let (Some(name), Some(region)) = (b.name(), b.bucket_region()) {
                        regional.learn(name, region);
                    }
                }
            }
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
                return (Versioning::Off, None);
            }
            match self
                .at(bucket)
                .await
                .get_bucket_versioning()
                .bucket(bucket)
                .send()
                .await
            {
                Ok(v) => (
                    match v.status() {
                        Some(BucketVersioningStatus::Enabled) => Versioning::On,
                        Some(BucketVersioningStatus::Suspended) => Versioning::Paused,
                        _ => Versioning::Off,
                    },
                    None,
                ),
                Err(e) => (
                    Versioning::Unknown,
                    self.region_problem(bucket, e.code()).await,
                ),
            }
        };
        let lock = async {
            match self.profile.lock {
                true => self.lock(bucket).await,
                false => None,
            }
        };
        let guarded = self.profile.access == AccessModel::Guarded;
        let block = async {
            match guarded {
                true => Some(self.public_block(bucket).await),
                false => None,
            }
        };
        let (policy, (versioning, problem), lock, place, block) = tokio::join!(
            self.policy(bucket),
            versioning,
            lock,
            self.place(bucket),
            block
        );
        let (access, listable) = match (self.profile.access, policy) {
            (AccessModel::External, _) if public_address.is_some() => {
                (BucketAccess::PublicRead, false)
            }
            (AccessModel::External, _) => (BucketAccess::Private, false),
            (_, Ok(p)) => classify_policy(bucket, p.as_deref()),
            (_, Err(_)) => (BucketAccess::Unknown, false),
        };
        let public = match access {
            BucketAccess::PublicRead | BucketAccess::PublicWrite => true,
            BucketAccess::Custom if guarded => self.policy_is_public(bucket).await,
            _ => false,
        };
        let held = block.is_some_and(|(_, held)| held);
        // What the policy says does not count while the block holds it back. A
        // hand-written one is still named, so it is never replaced unseen.
        let (access, listable) = match access {
            BucketAccess::Custom => (access, listable),
            _ if held => (BucketAccess::Private, false),
            _ => (access, listable),
        };
        BucketFlags {
            access,
            listable,
            versioning,
            lock,
            place,
            public_address,
            open: public && !held,
            block: block.map(|(state, _)| state),
            open_behind_block: public && held,
            problem,
        }
    }

    async fn list(&self, q: &ListQuery) -> Result<ListPage, AppError> {
        let out = self
            .at(&q.bucket)
            .await
            .list_objects_v2()
            .bucket(&q.bucket)
            .prefix(&q.prefix)
            .set_delimiter(q.folded.then(|| "/".to_string()))
            .set_continuation_token(q.token.clone())
            .set_optional_object_attributes(self.restore_status())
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
                        restore: restore_of(o.restore_status()),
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
            .at(&q.bucket)
            .await
            .list_object_versions()
            .bucket(&q.bucket)
            .prefix(&q.prefix)
            .set_delimiter(q.folded.then(|| "/".to_string()))
            .set_key_marker(key)
            .set_version_id_marker(id)
            .set_optional_object_attributes(self.restore_status())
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
                    storage_class: v
                        .storage_class()
                        .map_or("STANDARD", |c| c.as_str())
                        .to_string(),
                    restore: restore_of(v.restore_status()),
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
                    storage_class: String::new(),
                    restore: None,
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
            .at(bucket)
            .await
            .head_object()
            .bucket(bucket)
            .key(key)
            .set_version_id(version.map(str::to_string));
        let tags = async {
            if !self.profile.tags {
                return Some(BTreeMap::new());
            }
            let out = self
                .at(bucket)
                .await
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
            restore: h.restore().map(parse_restore),
        })
    }

    async fn exists(&self, bucket: &str, key: &str) -> Result<bool, AppError> {
        match self
            .at(bucket)
            .await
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
            .at(bucket)
            .await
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
            .at(bucket)
            .await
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
        if self.profile.access == AccessModel::External {
            return Ok(None);
        }
        Ok(or_unset(
            "read this bucket's policy",
            &["NoSuchBucketPolicy", "NotImplemented"],
            self.at(bucket)
                .await
                .get_bucket_policy()
                .bucket(bucket)
                .send()
                .await,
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
                .at(bucket)
                .await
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
                    .at(bucket)
                    .await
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
            self.at(bucket)
                .await
                .get_bucket_tagging()
                .bucket(bucket)
                .send()
                .await,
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
        let presigner = match &self.regional {
            // Without a tunnel the client that sends also knows the address.
            Some(_) => self.at(bucket).await,
            None => self.presigner.clone(),
        };
        let signed = presigner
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_restore_header_says_whether_and_until_when() {
        let going = parse_restore("ongoing-request=\"true\"");
        assert!(going.ongoing && going.until.is_none());
        let done = parse_restore(
            "ongoing-request=\"false\", expiry-date=\"Fri, 21 Dec 2012 00:00:00 GMT\"",
        );
        assert_eq!((done.ongoing, done.until), (false, Some(1_356_048_000_000)));
    }
}
