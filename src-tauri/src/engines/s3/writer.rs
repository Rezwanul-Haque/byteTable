//! Writes. S3 has no rename and no "edit": both are a copy, so [`copy`] and
//! [`set_metadata`] carry over everything they are not asked to change.
//!
//! [`copy`]: ObjectWriter::copy
//! [`set_metadata`]: ObjectWriter::set_metadata

use std::collections::BTreeMap;

use async_trait::async_trait;
use aws_sdk_s3::types::{
    AbortIncompleteMultipartUpload, BucketLifecycleConfiguration, BucketLocationConstraint,
    BucketVersioningStatus, CompletedMultipartUpload, CompletedPart, CreateBucketConfiguration,
    Delete, ExpirationStatus, GlacierJobParameters, LifecycleExpiration, LifecycleRule as S3Rule,
    LifecycleRuleFilter, MetadataDirective, NoncurrentVersionExpiration, ObjectIdentifier,
    PublicAccessBlockConfiguration, RestoreRequest, StorageClass, Tag, Tagging, Tier, Transition,
    TransitionStorageClass, VersioningConfiguration,
};
use futures_util::{stream, StreamExt, TryStreamExt};

use super::error::{from_code, map};
use super::{body, rule_id, S3Connection};
use crate::shared::error::AppError;
use crate::shared::object_store::{
    AccessModel, DeleteFailure, FileSlice, LifecycleRule, NewBucket, ObjectHead, ObjectReader,
    ObjectRef, ObjectWriter, RestoreSpeed,
};

/// The most one `CopyObject` may copy.
const COPY_LIMIT: u64 = 5 * 1024 * 1024 * 1024;
/// Part size for a larger server-side copy.
const COPY_PART: u64 = 512 * 1024 * 1024;
const MAX_PARTS: u64 = 10_000;

/// Percent-encode everything a URL path segment or query value cannot hold,
/// keeping `/` when asked.
fn encode(text: &str, keep_slash: bool) -> String {
    let mut out = String::with_capacity(text.len());
    for b in text.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            b'/' if keep_slash => out.push('/'),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

fn copy_source(bucket: &str, from: &ObjectRef) -> String {
    let source = format!("{bucket}/{}", encode(&from.key, true));
    match &from.version {
        Some(v) => format!("{source}?versionId={}", encode(v, false)),
        None => source,
    }
}

/// Tags in the header form the multipart calls take.
fn tag_header(tags: &BTreeMap<String, String>) -> Option<String> {
    (!tags.is_empty()).then(|| {
        tags.iter()
            .map(|(k, v)| format!("{}={}", encode(k, false), encode(v, false)))
            .collect::<Vec<_>>()
            .join("&")
    })
}

/// Split what the user sees as metadata into S3's own headers and the rest.
struct Headers {
    cache_control: Option<String>,
    content_disposition: Option<String>,
    content_encoding: Option<String>,
    content_language: Option<String>,
    user: std::collections::HashMap<String, String>,
}

impl Headers {
    fn of(metadata: &BTreeMap<String, String>) -> Self {
        let mut user: std::collections::HashMap<String, String> =
            metadata.clone().into_iter().collect();
        Self {
            cache_control: user.remove("cache-control"),
            content_disposition: user.remove("content-disposition"),
            content_encoding: user.remove("content-encoding"),
            content_language: user.remove("content-language"),
            user,
        }
    }
}

fn tagging(what: &str, tags: &BTreeMap<String, String>) -> Result<Tagging, AppError> {
    let set = tags
        .iter()
        .map(|(k, v)| Tag::builder().key(k).value(v).build())
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| AppError::Invalid(format!("could not {what} ({e})")))?;
    Tagging::builder()
        .set_tag_set(Some(set))
        .build()
        .map_err(|e| AppError::Invalid(format!("could not {what} ({e})")))
}

impl S3Connection {
    /// The bucket's lifecycle rules as S3 has them, so changing one never
    /// rewrites a part of another that ByteTable does not show.
    pub(super) async fn rules(&self, bucket: &str) -> Result<Vec<S3Rule>, AppError> {
        use aws_sdk_s3::error::ProvideErrorMetadata;
        match self
            .at(bucket)
            .await
            .get_bucket_lifecycle_configuration()
            .bucket(bucket)
            .send()
            .await
        {
            Ok(out) => Ok(out.rules().to_vec()),
            Err(e)
                if matches!(
                    e.code(),
                    Some("NoSuchLifecycleConfiguration" | "NotImplemented")
                ) =>
            {
                Ok(Vec::new())
            }
            Err(e) => Err(map("read this bucket's clean-up rules", e)),
        }
    }

    async fn put_rules(&self, bucket: &str, rules: Vec<S3Rule>) -> Result<(), AppError> {
        let what = "change this bucket's clean-up rules";
        if rules.is_empty() {
            return self
                .at(bucket)
                .await
                .delete_bucket_lifecycle()
                .bucket(bucket)
                .send()
                .await
                .map(|_| ())
                .map_err(|e| map(what, e));
        }
        let config = BucketLifecycleConfiguration::builder()
            .set_rules(Some(rules))
            .build()
            .map_err(|e| AppError::Invalid(format!("could not {what} ({e})")))?;
        self.at(bucket)
            .await
            .put_bucket_lifecycle_configuration()
            .bucket(bucket)
            .lifecycle_configuration(config)
            .send()
            .await
            .map(|_| ())
            .map_err(|e| map(what, e))
    }

    /// Copy an object too large for one `CopyObject`, part by part, on the
    /// server. A failure clears the parts already copied.
    async fn copy_in_parts(
        &self,
        bucket: &str,
        from: &ObjectRef,
        to: &str,
        head: &ObjectHead,
        metadata: &BTreeMap<String, String>,
    ) -> Result<(), AppError> {
        let what = "copy this object";
        let h = Headers::of(metadata);
        let upload = self
            .at(bucket)
            .await
            .create_multipart_upload()
            .bucket(bucket)
            .key(to)
            .content_type(&head.content_type)
            .set_cache_control(h.cache_control)
            .set_content_disposition(h.content_disposition)
            .set_content_encoding(h.content_encoding)
            .set_content_language(h.content_language)
            .set_metadata(Some(h.user))
            .set_tagging(tag_header(&head.tags))
            .storage_class(StorageClass::from(head.storage_class.as_str()))
            .send()
            .await
            .map_err(|e| map(what, e))?
            .upload_id()
            .unwrap_or_default()
            .to_string();
        let size = COPY_PART.max(head.size.div_ceil(MAX_PARTS));
        let source = copy_source(bucket, from);
        let (upload_id, source) = (&upload, &source);
        // A provider may refuse the condition on a part (R2 does), so there the
        // source is checked at the end.
        let guarded = self.part_conditions;
        let copied: Result<BTreeMap<i32, String>, AppError> =
            stream::iter(0..head.size.div_ceil(size))
                .map(|i| async move {
                    let (start, end) = (i * size, ((i + 1) * size).min(head.size) - 1);
                    let number = i as i32 + 1;
                    let out = self
                        .at(bucket)
                        .await
                        .upload_part_copy()
                        .bucket(bucket)
                        .key(to)
                        .upload_id(upload_id)
                        .part_number(number)
                        .copy_source(source)
                        .set_copy_source_if_match(guarded.then(|| format!("\"{}\"", head.etag)))
                        .copy_source_range(format!("bytes={start}-{end}"))
                        .send()
                        .await
                        .map_err(|e| map(what, e))?;
                    let etag = out.copy_part_result().and_then(|r| r.e_tag());
                    Ok((number, etag.unwrap_or_default().to_string()))
                })
                .buffer_unordered(4)
                .try_collect()
                .await;
        let unchanged = async {
            if guarded {
                return Ok(());
            }
            let now = self
                .head(bucket, &from.key, from.version.as_deref())
                .await?;
            if now.etag == head.etag {
                return Ok(());
            }
            Err(AppError::Database(
                "The object changed on the server in the meantime.".into(),
            ))
        };
        let copied = match copied {
            Ok(parts) => unchanged.await.map(|()| parts),
            Err(e) => Err(e),
        };
        let done = match copied {
            Ok(parts) => self.complete_upload(bucket, to, &upload, &parts).await,
            Err(e) => Err(e),
        };
        if done.is_err() {
            let _ = self.abort_upload(bucket, to, &upload).await;
        }
        done
    }

    async fn checksum(&self, part: &FileSlice) -> Result<Option<String>, AppError> {
        match self.checksums {
            true => body::md5(part).await.map(Some),
            false => Ok(None),
        }
    }

    /// Copy an object onto itself with something about it changed. S3 keeps only
    /// what the request repeats, so everything else is read first and sent again.
    async fn rewrite(
        &self,
        what: &str,
        bucket: &str,
        key: &str,
        metadata: Option<&BTreeMap<String, String>>,
        class: Option<&str>,
    ) -> Result<(), AppError> {
        let mut head = self.head(bucket, key, None).await?;
        if let Some(class) = class {
            head.storage_class = class.to_string();
        }
        let metadata = metadata.unwrap_or(&head.metadata).clone();
        let from = ObjectRef {
            key: key.to_string(),
            version: None,
        };
        if head.size > COPY_LIMIT {
            return self
                .copy_in_parts(bucket, &from, key, &head, &metadata)
                .await;
        }
        let h = Headers::of(&metadata);
        self.at(bucket)
            .await
            .copy_object()
            .bucket(bucket)
            .key(key)
            .copy_source(copy_source(bucket, &from))
            // Someone else's newer data must not be replaced by a copy of the old.
            .copy_source_if_match(format!("\"{}\"", head.etag))
            .metadata_directive(MetadataDirective::Replace)
            .content_type(&head.content_type)
            .set_cache_control(h.cache_control)
            .set_content_disposition(h.content_disposition)
            .set_content_encoding(h.content_encoding)
            .set_content_language(h.content_language)
            .set_metadata(Some(h.user))
            .storage_class(StorageClass::from(head.storage_class.as_str()))
            .send()
            .await
            .map(|_| ())
            .map_err(|e| map(what, e))
    }
}

#[async_trait]
impl ObjectWriter for S3Connection {
    async fn put_file(
        &self,
        bucket: &str,
        key: &str,
        content_type: &str,
        file: &FileSlice,
    ) -> Result<(), AppError> {
        self.at(bucket)
            .await
            .put_object()
            .bucket(bucket)
            .key(key)
            .content_type(content_type)
            .content_length(file.len as i64)
            .set_content_md5(self.checksum(file).await?)
            .body(body::stream(file))
            .send()
            .await
            .map(|_| ())
            .map_err(|e| map("upload here", e))
    }

    async fn put_folder(&self, bucket: &str, prefix: &str) -> Result<(), AppError> {
        self.at(bucket)
            .await
            .put_object()
            .bucket(bucket)
            .key(prefix)
            .content_type("application/x-directory")
            .content_length(0)
            .set_content_md5(self.checksums.then(|| body::EMPTY_MD5.to_string()))
            .send()
            .await
            .map(|_| ())
            .map_err(|e| map("create a folder here", e))
    }

    async fn start_upload(
        &self,
        bucket: &str,
        key: &str,
        content_type: &str,
    ) -> Result<String, AppError> {
        self.at(bucket)
            .await
            .create_multipart_upload()
            .bucket(bucket)
            .key(key)
            .content_type(content_type)
            .send()
            .await
            .map_err(|e| map("upload here", e))?
            .upload_id()
            .map(str::to_string)
            .ok_or_else(|| AppError::Database("The server did not start the upload.".into()))
    }

    async fn upload_part(
        &self,
        bucket: &str,
        key: &str,
        upload: &str,
        number: i32,
        part: &FileSlice,
    ) -> Result<String, AppError> {
        self.at(bucket)
            .await
            .upload_part()
            .bucket(bucket)
            .key(key)
            .upload_id(upload)
            .part_number(number)
            .content_length(part.len as i64)
            .set_content_md5(self.checksum(part).await?)
            .body(body::stream(part))
            .send()
            .await
            .map(|o| o.e_tag().unwrap_or_default().to_string())
            .map_err(|e| map("upload here", e))
    }

    async fn complete_upload(
        &self,
        bucket: &str,
        key: &str,
        upload: &str,
        parts: &BTreeMap<i32, String>,
    ) -> Result<(), AppError> {
        let parts = parts
            .iter()
            .map(|(n, etag)| CompletedPart::builder().part_number(*n).e_tag(etag).build())
            .collect();
        self.at(bucket)
            .await
            .complete_multipart_upload()
            .bucket(bucket)
            .key(key)
            .upload_id(upload)
            .multipart_upload(
                CompletedMultipartUpload::builder()
                    .set_parts(Some(parts))
                    .build(),
            )
            .send()
            .await
            .map(|_| ())
            .map_err(|e| map("finish this upload", e))
    }

    async fn abort_upload(&self, bucket: &str, key: &str, upload: &str) -> Result<(), AppError> {
        self.at(bucket)
            .await
            .abort_multipart_upload()
            .bucket(bucket)
            .key(key)
            .upload_id(upload)
            .send()
            .await
            .map(|_| ())
            .map_err(|e| map("clear this upload", e))
    }

    async fn copy(&self, bucket: &str, from: &ObjectRef, to: &str) -> Result<(), AppError> {
        let head = self
            .head(bucket, &from.key, from.version.as_deref())
            .await?;
        if head.size > COPY_LIMIT {
            let metadata = head.metadata.clone();
            return self.copy_in_parts(bucket, from, to, &head, &metadata).await;
        }
        self.at(bucket)
            .await
            .copy_object()
            .bucket(bucket)
            .key(to)
            .copy_source(copy_source(bucket, from))
            .storage_class(StorageClass::from(head.storage_class.as_str()))
            .send()
            .await
            .map(|_| ())
            .map_err(|e| map("copy this object", e))
    }

    async fn delete(&self, bucket: &str, object: &ObjectRef) -> Result<(), AppError> {
        self.at(bucket)
            .await
            .delete_object()
            .bucket(bucket)
            .key(&object.key)
            .set_version_id(object.version.clone())
            .send()
            .await
            .map(|_| ())
            .map_err(|e| map("delete this", e))
    }

    async fn delete_many(
        &self,
        bucket: &str,
        objects: &[ObjectRef],
    ) -> Result<Vec<DeleteFailure>, AppError> {
        if objects.is_empty() {
            return Ok(Vec::new());
        }
        let bad = |e| AppError::Invalid(format!("could not delete these ({e})"));
        let ids = objects
            .iter()
            .map(|o| {
                ObjectIdentifier::builder()
                    .key(&o.key)
                    .set_version_id(o.version.clone())
                    .build()
            })
            .collect::<Result<Vec<_>, _>>()
            .map_err(bad)?;
        let out = self
            .at(bucket)
            .await
            .delete_objects()
            .bucket(bucket)
            .delete(
                Delete::builder()
                    .set_objects(Some(ids))
                    .quiet(true)
                    .build()
                    .map_err(bad)?,
            )
            .send()
            .await
            .map_err(|e| map("delete these", e))?;
        Ok(out
            .errors()
            .iter()
            .map(|e| DeleteFailure {
                key: e.key().unwrap_or_default().to_string(),
                message: from_code(
                    "delete this",
                    e.code().unwrap_or_default(),
                    e.message().unwrap_or_default(),
                    None,
                )
                .to_string(),
            })
            .collect())
    }

    async fn set_metadata(
        &self,
        bucket: &str,
        key: &str,
        metadata: &BTreeMap<String, String>,
    ) -> Result<(), AppError> {
        let what = "change this object's metadata";
        self.rewrite(what, bucket, key, Some(metadata), None).await
    }

    async fn set_class(&self, bucket: &str, key: &str, class: &str) -> Result<(), AppError> {
        let what = "change this object's storage class";
        self.rewrite(what, bucket, key, None, Some(class)).await
    }

    async fn restore(
        &self,
        bucket: &str,
        key: &str,
        days: u32,
        speed: RestoreSpeed,
    ) -> Result<(), AppError> {
        self.needs(!self.profile.archived.is_empty(), "archive")?;
        let what = "restore this object";
        let job = GlacierJobParameters::builder()
            .tier(match speed {
                RestoreSpeed::Expedited => Tier::Expedited,
                RestoreSpeed::Standard => Tier::Standard,
                RestoreSpeed::Bulk => Tier::Bulk,
            })
            .build()
            .map_err(|e| AppError::Invalid(format!("could not {what} ({e})")))?;
        self.at(bucket)
            .await
            .restore_object()
            .bucket(bucket)
            .key(key)
            .restore_request(
                RestoreRequest::builder()
                    .days(days as i32)
                    .glacier_job_parameters(job)
                    .build(),
            )
            .send()
            .await
            .map(|_| ())
            .map_err(|e| map(what, e))
    }

    async fn set_public_block(&self, bucket: &str, on: bool) -> Result<(), AppError> {
        self.needs(
            self.profile.access == AccessModel::Guarded,
            "Block public access",
        )?;
        self.at(bucket)
            .await
            .put_public_access_block()
            .bucket(bucket)
            .public_access_block_configuration(
                PublicAccessBlockConfiguration::builder()
                    .block_public_acls(on)
                    .ignore_public_acls(on)
                    .block_public_policy(on)
                    .restrict_public_buckets(on)
                    .build(),
            )
            .send()
            .await
            .map(|_| ())
            .map_err(|e| map("change this bucket's Block public access", e))
    }

    async fn set_tags(
        &self,
        bucket: &str,
        key: &str,
        tags: &BTreeMap<String, String>,
    ) -> Result<(), AppError> {
        self.needs(self.profile.tags, "object tags")?;
        let what = "change this object's tags";
        self.at(bucket)
            .await
            .put_object_tagging()
            .bucket(bucket)
            .key(key)
            .tagging(tagging(what, tags)?)
            .send()
            .await
            .map(|_| ())
            .map_err(|e| map(what, e))
    }

    async fn create_bucket(&self, bucket: &NewBucket) -> Result<(), AppError> {
        self.needs(
            self.profile.versioning || !bucket.versioning,
            "earlier versions",
        )?;
        self.needs(self.profile.lock || !bucket.lock, "object lock")?;
        // A store with places is told only the one the user picked. Elsewhere the
        // signing region has to be repeated.
        let region = bucket.place.as_deref().unwrap_or(&self.region);
        let place = match (&self.profile.home_place, self.profile.places.is_empty()) {
            (None, false) => bucket.place.as_deref(),
            _ => Some(region).filter(|r| *r != "us-east-1"),
        };
        let place = place.map(|p| {
            CreateBucketConfiguration::builder()
                .location_constraint(BucketLocationConstraint::from(p))
                .build()
        });
        let client = match &self.regional {
            Some(r) => r.client(region),
            None => self.client.clone(),
        };
        client
            .create_bucket()
            .bucket(&bucket.name)
            .set_create_bucket_configuration(place)
            .set_object_lock_enabled_for_bucket(bucket.lock.then_some(true))
            .send()
            .await
            .map_err(|e| map("create a bucket", e))?;
        if let Some(r) = &self.regional {
            r.learn(&bucket.name, region);
        }
        if let Some(p) = &bucket.place {
            self.places
                .lock()
                .unwrap()
                .insert(bucket.name.clone(), Some(p.clone()));
        }
        // Object lock turns versioning on by itself.
        if bucket.versioning && !bucket.lock {
            self.set_versioning(&bucket.name, true).await?;
        }
        Ok(())
    }

    async fn delete_bucket(&self, bucket: &str) -> Result<(), AppError> {
        self.at(bucket)
            .await
            .delete_bucket()
            .bucket(bucket)
            .send()
            .await
            .map(|_| ())
            .map_err(|e| map("delete this bucket", e))
    }

    async fn set_policy(&self, bucket: &str, policy: Option<&str>) -> Result<(), AppError> {
        self.needs(
            self.profile.access != AccessModel::External,
            "bucket policies",
        )?;
        let what = "change who can read this bucket";
        match policy {
            Some(p) => self
                .at(bucket)
                .await
                .put_bucket_policy()
                .bucket(bucket)
                .policy(p)
                .send()
                .await
                .map(|_| ())
                .map_err(|e| map(what, e)),
            None => self
                .at(bucket)
                .await
                .delete_bucket_policy()
                .bucket(bucket)
                .send()
                .await
                .map(|_| ())
                .map_err(|e| map(what, e)),
        }
    }

    async fn set_versioning(&self, bucket: &str, on: bool) -> Result<(), AppError> {
        self.needs(self.profile.versioning, "earlier versions")?;
        self.at(bucket)
            .await
            .put_bucket_versioning()
            .bucket(bucket)
            .versioning_configuration(
                VersioningConfiguration::builder()
                    .status(if on {
                        BucketVersioningStatus::Enabled
                    } else {
                        BucketVersioningStatus::Suspended
                    })
                    .build(),
            )
            .send()
            .await
            .map(|_| ())
            .map_err(|e| map("change this bucket's versioning", e))
    }

    async fn add_rule(&self, bucket: &str, rule: &LifecycleRule) -> Result<(), AppError> {
        let mut rules = self.rules(bucket).await?;
        let days = |n: u32| n as i32;
        rules.push(
            S3Rule::builder()
                .id(&rule.id)
                .status(ExpirationStatus::Enabled)
                .filter(LifecycleRuleFilter::builder().prefix(&rule.prefix).build())
                .set_expiration(
                    rule.expire_days
                        .map(|d| LifecycleExpiration::builder().days(days(d)).build()),
                )
                .set_transitions(
                    rule.move_to
                        .as_deref()
                        .zip(rule.move_days)
                        .map(|(class, d)| {
                            vec![Transition::builder()
                                .days(days(d))
                                .storage_class(TransitionStorageClass::from(class))
                                .build()]
                        }),
                )
                .set_noncurrent_version_expiration(rule.noncurrent_days.map(|d| {
                    NoncurrentVersionExpiration::builder()
                        .noncurrent_days(days(d))
                        .build()
                }))
                .set_abort_incomplete_multipart_upload(rule.abort_days.map(|d| {
                    AbortIncompleteMultipartUpload::builder()
                        .days_after_initiation(days(d))
                        .build()
                }))
                .build()
                .map_err(|e| AppError::Invalid(format!("this rule is not complete ({e})")))?,
        );
        self.put_rules(bucket, rules).await
    }

    async fn remove_rule(&self, bucket: &str, id: &str) -> Result<(), AppError> {
        let rules = self.rules(bucket).await?;
        let kept: Vec<S3Rule> = rules
            .iter()
            .enumerate()
            .filter(|(i, r)| rule_id(r, *i) != id)
            .map(|(_, r)| r.clone())
            .collect();
        if kept.len() == rules.len() {
            return Err(AppError::NotFound("This rule was already removed.".into()));
        }
        self.put_rules(bucket, kept).await
    }

    async fn set_bucket_tags(
        &self,
        bucket: &str,
        tags: &BTreeMap<String, String>,
    ) -> Result<(), AppError> {
        self.needs(self.profile.bucket_tags, "bucket tags")?;
        let what = "change this bucket's tags";
        if tags.is_empty() {
            return self
                .at(bucket)
                .await
                .delete_bucket_tagging()
                .bucket(bucket)
                .send()
                .await
                .map(|_| ())
                .map_err(|e| map(what, e));
        }
        self.at(bucket)
            .await
            .put_bucket_tagging()
            .bucket(bucket)
            .tagging(tagging(what, tags)?)
            .send()
            .await
            .map(|_| ())
            .map_err(|e| map(what, e))
    }

    async fn set_quota(&self, bucket: &str, limit: Option<u64>) -> Result<(), AppError> {
        match &self.admin {
            Some(admin) => admin.set_quota(bucket, limit).await,
            None => self.needs(false, "size limits"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_copy_source_survives_spaces_plus_signs_and_unicode() {
        let from = ObjectRef {
            key: "a b/c+d é.txt".into(),
            version: Some("v/1".into()),
        };
        assert_eq!(
            copy_source("media", &from),
            "media/a%20b/c%2Bd%20%C3%A9.txt?versionId=v%2F1"
        );
    }

    #[test]
    fn metadata_splits_into_http_headers_and_the_rest() {
        let m = BTreeMap::from([
            ("cache-control".to_string(), "no-store".to_string()),
            ("rows".to_string(), "12".to_string()),
        ]);
        let h = Headers::of(&m);
        assert_eq!(h.cache_control.as_deref(), Some("no-store"));
        assert_eq!(h.user.len(), 1);
        assert_eq!(h.user["rows"], "12");
    }
}
