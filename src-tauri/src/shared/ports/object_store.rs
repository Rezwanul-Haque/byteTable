//! The **object-storage port family**: buckets of files, each under a key,
//! reached over the S3 API. MinIO, Amazon S3 and Cloudflare R2 are the engines; any
//! S3-compatible store fits. What a store can do is its [`StoreProfile`].
//!
//! Two facts about the shape decide what is here:
//!
//! - **A bucket is flat.** A folder is only the part of a key before a slash, so
//!   there is no folder type: a listing returns the common prefixes it found.
//! - **What a delete does depends on the bucket.** With versioning on it adds a
//!   delete marker and the data stays; without, the data is gone. The port says
//!   nothing about undo; [`Versioning`] is what the slice and the renderer read.
//!
//! Times are milliseconds since the epoch. Nothing here carries a credential.

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::atomic::AtomicU64;
use std::sync::Arc;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use tokio::io::AsyncRead;

use crate::shared::engine::EngineInfo;
use crate::shared::error::AppError;

/// Who decides whether a bucket is public.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AccessModel {
    /// A bucket policy, which ByteTable reads and writes.
    Policy,
    /// A bucket policy, behind a switch that overrules it: S3's Block public
    /// access.
    Guarded,
    /// The provider's own settings, which the S3 API can neither read nor
    /// change. ByteTable knows only the addresses the connection was given.
    External,
}

/// What a store can do. The screens read this and never test for a provider by
/// name; the adapter reads it too, and never sends a request it rules out.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoreProfile {
    /// The provider's own name.
    pub name: String,
    /// The same, where there is room for one word.
    pub short_name: String,
    /// It can keep earlier versions. Without this every overwrite and delete is
    /// final.
    pub versioning: bool,
    pub lock: bool,
    /// Tags on objects.
    pub tags: bool,
    pub bucket_tags: bool,
    /// A size limit per bucket.
    pub quota: bool,
    pub access: AccessModel,
    /// Storage classes an object can be in, the ordinary one first.
    pub classes: Vec<String>,
    /// The classes an object cannot be read in until it has been restored.
    pub archived: Vec<String>,
    /// Cheaper classes bill for a least number of days.
    pub minimum_storage: bool,
    /// Where a new bucket can be put. Empty when there is no choice.
    pub places: Vec<String>,
    /// The place a new bucket goes unless another is picked. With one, a bucket
    /// always is in a place (S3's regions); without, a place is only a hint.
    pub home_place: Option<String>,
    /// A bucket's name is taken for every customer, not only for this one.
    pub global_names: bool,
    /// It accepts a lifecycle rule that clears unfinished uploads.
    pub abort_rule: bool,
    /// The server measures its buckets by itself. Without this every size comes
    /// from listing, which some providers charge for.
    pub scans_usage: bool,
    /// Each request is billed, listing included.
    pub paid_requests: bool,
    pub path_style: bool,
    /// Address of the provider's page about its buckets: a bucket's own page is
    /// this, its name and `/settings`.
    pub dashboard: Option<String>,
}

/// Who can read a bucket without a key.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum BucketAccess {
    Private,
    /// Anyone may download any object: the policy ByteTable writes, or MinIO's
    /// "download" preset, which also lets them list the bucket.
    PublicRead,
    /// Anyone may upload and delete: MinIO's "public" and "upload" presets.
    PublicWrite,
    /// Any other policy. Shown read-only.
    Custom,
    /// The key may not read the policy.
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Versioning {
    Off,
    On,
    /// Was on. Versions made then are kept; writes made since replace.
    Paused,
    Unknown,
}

/// S3's Block public access, whose four settings ByteTable keeps as one switch.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PublicBlock {
    On,
    /// Some of the four settings.
    Partly,
    Off,
    /// On for the whole account, whatever the bucket says.
    Account,
    /// The key may not read it.
    Unknown,
}

/// Where an archived object's restore stands.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Restore {
    /// It has been asked for and is not finished. S3 tells no more than that.
    pub ongoing: bool,
    /// Until when the finished copy can be read.
    pub until: Option<i64>,
}

/// How fast an archived object is brought back.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RestoreSpeed {
    Expedited,
    Standard,
    Bulk,
}

/// Object lock's default retention.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LockRule {
    /// `governance` or `compliance`; empty when the bucket has no default rule.
    pub mode: String,
    pub days: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BucketInfo {
    pub name: String,
    pub created: Option<i64>,
}

/// What a bucket is set to, each read tolerant of a denied permission.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BucketFlags {
    pub access: BucketAccess,
    /// Public, and anyone may list the names in it too.
    pub listable: bool,
    pub versioning: Versioning,
    /// `Some` when object lock is on.
    pub lock: Option<LockRule>,
    /// Which of [`StoreProfile::places`] it is in, when the store says.
    pub place: Option<String>,
    /// The host its objects can be downloaded from without a key, when the
    /// connection was given one.
    pub public_address: Option<String>,
    /// Anyone can read something in it now.
    pub open: bool,
    /// `None` where the store has no such switch.
    pub block: Option<PublicBlock>,
    /// It has a public policy that only the block holds back.
    pub open_behind_block: bool,
    /// Why the bucket cannot be used at all, when that is known.
    pub problem: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObjectEntry {
    pub key: String,
    pub size: u64,
    pub modified: i64,
    pub etag: String,
    pub storage_class: String,
    /// Only for an archived object whose restore was asked for.
    pub restore: Option<Restore>,
}

/// One page of a listing.
#[derive(Debug, Clone, Default)]
pub struct ListPage {
    /// Full prefixes, each ending in a slash. Empty for a flat listing.
    pub folders: Vec<String>,
    pub objects: Vec<ObjectEntry>,
    pub next: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObjectVersion {
    pub key: String,
    /// `null` for data written before versioning, or while it is paused.
    pub id: String,
    pub size: u64,
    pub modified: i64,
    pub latest: bool,
    /// A delete marker: it holds no data and hides the versions under it.
    pub marker: bool,
    pub storage_class: String,
    pub restore: Option<Restore>,
}

#[derive(Debug, Clone, Default)]
pub struct VersionPage {
    pub folders: Vec<String>,
    pub versions: Vec<ObjectVersion>,
    pub next: Option<String>,
}

/// Everything a `HeadObject` says, plus the tags.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObjectHead {
    pub key: String,
    pub size: u64,
    pub modified: i64,
    pub etag: String,
    pub content_type: String,
    pub storage_class: String,
    /// Headers sent with every download: `cache-control` and its kind by their
    /// own names, everything else as the user typed it.
    pub metadata: BTreeMap<String, String>,
    pub tags: BTreeMap<String, String>,
    /// `false` when the key may not read tags.
    pub tags_known: bool,
    pub lock_mode: Option<String>,
    pub lock_until: Option<i64>,
    pub legal_hold: bool,
    pub version_id: Option<String>,
    pub restore: Option<Restore>,
}

/// Bytes of one range of an object.
#[derive(Debug, Clone)]
pub struct ObjectBytes {
    pub bytes: Vec<u8>,
    /// The whole object's size.
    pub total: u64,
    pub content_type: String,
}

/// A download in progress.
pub struct ObjectStream {
    pub body: Pin<Box<dyn AsyncRead + Send>>,
    pub etag: String,
}

/// One lifecycle rule. S3 lets a rule do several things at once.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LifecycleRule {
    pub id: String,
    pub prefix: String,
    pub enabled: bool,
    pub expire_days: Option<u32>,
    pub noncurrent_days: Option<u32>,
    pub abort_days: Option<u32>,
    /// Moves objects to this storage class, `move_days` after they were made.
    pub move_to: Option<String>,
    pub move_days: Option<u32>,
    /// It also does something ByteTable does not show (a tag filter, a move to
    /// another storage class, a fixed date).
    pub other: bool,
}

/// An upload that was started in parts and never finished.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnfinishedUpload {
    pub key: String,
    pub id: String,
    pub started: i64,
    pub parts: u32,
    pub size: u64,
}

/// What MinIO's own admin API says about the server.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerUsage {
    pub drives: u32,
    pub capacity: u64,
    pub used: u64,
    /// From the server's background scan, so it can lag a fresh write. Empty
    /// until the first scan has run.
    pub buckets: HashMap<String, ScannedBucket>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScannedBucket {
    pub size: u64,
    pub objects: u64,
}

/// A bucket's size limit, or that this store has none to offer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum Quota {
    /// Not MinIO, or a key without admin rights.
    Unavailable,
    Known {
        limit: Option<u64>,
    },
}

/// One object a batch delete could not remove.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteFailure {
    pub key: String,
    pub message: String,
}

/// An object, or one version of it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ObjectRef {
    pub key: String,
    pub version: Option<String>,
}

/// A slice of a local file, counted as it is read so progress can move inside
/// a part. `sent` is set back to zero when an attempt is retried.
#[derive(Debug, Clone)]
pub struct FileSlice {
    pub path: PathBuf,
    pub offset: u64,
    pub len: u64,
    pub sent: Arc<AtomicU64>,
}

#[derive(Debug, Clone)]
pub struct NewBucket {
    pub name: String,
    pub versioning: bool,
    pub lock: bool,
    /// One of [`StoreProfile::places`]; `None` leaves it to the store.
    pub place: Option<String>,
}

/// Where an object listing starts and how it is folded.
#[derive(Debug, Clone, Default)]
pub struct ListQuery {
    pub bucket: String,
    pub prefix: String,
    /// Fold deeper keys into folders. Off lists every key under the prefix.
    pub folded: bool,
    pub token: Option<String>,
}

#[async_trait]
pub trait ObjectReader: Send + Sync {
    async fn list_buckets(&self) -> Result<Vec<BucketInfo>, AppError>;
    async fn bucket_flags(&self, bucket: &str) -> BucketFlags;
    async fn list(&self, query: &ListQuery) -> Result<ListPage, AppError>;
    async fn versions(&self, query: &ListQuery) -> Result<VersionPage, AppError>;
    async fn head(
        &self,
        bucket: &str,
        key: &str,
        version: Option<&str>,
    ) -> Result<ObjectHead, AppError>;
    /// Whether a key exists, without reading its tags.
    async fn exists(&self, bucket: &str, key: &str) -> Result<bool, AppError>;
    /// Up to `len` bytes from `start`. `version` reads an earlier one.
    async fn read(
        &self,
        bucket: &str,
        key: &str,
        version: Option<&str>,
        start: u64,
        len: u64,
    ) -> Result<ObjectBytes, AppError>;
    /// Stream an object from `offset`. With `etag`, refuse when it has changed.
    async fn open(
        &self,
        bucket: &str,
        key: &str,
        offset: u64,
        etag: Option<&str>,
    ) -> Result<ObjectStream, AppError>;
    async fn policy(&self, bucket: &str) -> Result<Option<String>, AppError>;
    async fn lifecycle(&self, bucket: &str) -> Result<Vec<LifecycleRule>, AppError>;
    async fn unfinished_uploads(&self, bucket: &str) -> Result<Vec<UnfinishedUpload>, AppError>;
    async fn bucket_tags(&self, bucket: &str) -> Result<BTreeMap<String, String>, AppError>;
    /// A link that downloads one object until it expires. Made locally, for the
    /// address the user typed (never a tunnel's).
    async fn presign(&self, bucket: &str, key: &str, seconds: u64) -> Result<String, AppError>;
    /// `None` when the admin API is not there or not allowed.
    async fn server_usage(&self) -> Option<ServerUsage>;
    async fn quota(&self, bucket: &str) -> Quota;
}

#[async_trait]
pub trait ObjectWriter: Send + Sync {
    /// Upload a whole file in one request.
    async fn put_file(
        &self,
        bucket: &str,
        key: &str,
        content_type: &str,
        file: &FileSlice,
    ) -> Result<(), AppError>;
    /// Write the empty object that keeps an empty folder visible.
    async fn put_folder(&self, bucket: &str, prefix: &str) -> Result<(), AppError>;
    async fn start_upload(
        &self,
        bucket: &str,
        key: &str,
        content_type: &str,
    ) -> Result<String, AppError>;
    /// Returns the part's ETag.
    async fn upload_part(
        &self,
        bucket: &str,
        key: &str,
        upload: &str,
        number: i32,
        part: &FileSlice,
    ) -> Result<String, AppError>;
    async fn complete_upload(
        &self,
        bucket: &str,
        key: &str,
        upload: &str,
        parts: &BTreeMap<i32, String>,
    ) -> Result<(), AppError>;
    async fn abort_upload(&self, bucket: &str, key: &str, upload: &str) -> Result<(), AppError>;
    /// Copy on the server, keeping type, metadata and tags.
    async fn copy(&self, bucket: &str, from: &ObjectRef, to: &str) -> Result<(), AppError>;
    /// Delete one object (or one version). Without a version, a versioned bucket
    /// gets a delete marker.
    async fn delete(&self, bucket: &str, object: &ObjectRef) -> Result<(), AppError>;
    /// Delete up to 1,000 at once.
    async fn delete_many(
        &self,
        bucket: &str,
        objects: &[ObjectRef],
    ) -> Result<Vec<DeleteFailure>, AppError>;
    async fn set_metadata(
        &self,
        bucket: &str,
        key: &str,
        metadata: &BTreeMap<String, String>,
    ) -> Result<(), AppError>;
    /// Move an object to another storage class. S3 does it by copying the object
    /// onto itself, so everything else about it is carried over.
    async fn set_class(&self, bucket: &str, key: &str, class: &str) -> Result<(), AppError>;
    /// Ask for a readable copy of an archived object, kept for some days.
    async fn restore(
        &self,
        bucket: &str,
        key: &str,
        days: u32,
        speed: RestoreSpeed,
    ) -> Result<(), AppError>;
    /// All four settings of Block public access together.
    async fn set_public_block(&self, bucket: &str, on: bool) -> Result<(), AppError>;
    async fn set_tags(
        &self,
        bucket: &str,
        key: &str,
        tags: &BTreeMap<String, String>,
    ) -> Result<(), AppError>;
    async fn create_bucket(&self, bucket: &NewBucket) -> Result<(), AppError>;
    async fn delete_bucket(&self, bucket: &str) -> Result<(), AppError>;
    /// `None` removes the policy.
    async fn set_policy(&self, bucket: &str, policy: Option<&str>) -> Result<(), AppError>;
    async fn set_versioning(&self, bucket: &str, on: bool) -> Result<(), AppError>;
    /// Add one rule and keep every other one as it is.
    async fn add_rule(&self, bucket: &str, rule: &LifecycleRule) -> Result<(), AppError>;
    async fn remove_rule(&self, bucket: &str, id: &str) -> Result<(), AppError>;
    async fn set_bucket_tags(
        &self,
        bucket: &str,
        tags: &BTreeMap<String, String>,
    ) -> Result<(), AppError>;
    /// `None` removes the limit.
    async fn set_quota(&self, bucket: &str, limit: Option<u64>) -> Result<(), AppError>;
}

#[async_trait]
pub trait ObjectStoreConnection: ObjectReader + ObjectWriter {
    fn engine_info(&self) -> EngineInfo;
    fn profile(&self) -> &StoreProfile;
    async fn close(&self) -> Result<(), AppError>;
}

/// The policy "Public read" stands for: anyone may download any object, and
/// nobody may list, upload or delete.
pub fn public_read_policy(bucket: &str) -> String {
    serde_json::json!({
        "Version": "2012-10-17",
        "Statement": [{
            "Effect": "Allow",
            "Principal": { "AWS": ["*"] },
            "Action": ["s3:GetObject"],
            "Resource": [format!("arn:aws:s3:::{bucket}/*")],
        }],
    })
    .to_string()
}

/// What a bucket's policy amounts to, and whether anyone may list it. Only plain
/// policies about the whole bucket get a name: the ones ByteTable and MinIO's
/// presets write. Anything finer (a folder, a condition, one user, a deny) is
/// custom, so it is never replaced without being shown first.
pub fn classify_policy(bucket: &str, policy: Option<&str>) -> (BucketAccess, bool) {
    use serde_json::Value;
    const CUSTOM: (BucketAccess, bool) = (BucketAccess::Custom, false);
    let Some(policy) = policy.filter(|p| !p.trim().is_empty()) else {
        return (BucketAccess::Private, false);
    };
    let Ok(doc) = serde_json::from_str::<Value>(policy) else {
        return CUSTOM;
    };
    // S3 accepts, and returns, a lone string wherever a list of one is meant.
    let list = |v: Option<&Value>| -> Vec<String> {
        match v {
            Some(Value::String(s)) => vec![s.clone()],
            Some(Value::Array(a)) => a
                .iter()
                .map(|x| x.as_str().unwrap_or("?").to_string())
                .collect(),
            _ => Vec::new(),
        }
    };
    let statements = match doc.get("Statement") {
        Some(Value::Array(a)) => a.as_slice(),
        Some(one @ Value::Object(_)) => std::slice::from_ref(one),
        _ => &[],
    };
    if statements.is_empty() {
        return (BucketAccess::Private, false);
    }
    let whole = format!("arn:aws:s3:::{bucket}");
    let inside = format!("{whole}/*");
    let (mut read, mut write, mut names) = (false, false, false);
    for s in statements {
        let principal = s.get("Principal");
        let everyone = principal.is_some_and(|p| p == "*")
            || list(principal.and_then(|p| p.get("AWS"))) == ["*"];
        let plain = s.as_object().is_some_and(|o| {
            o.keys().all(|k| {
                matches!(
                    k.as_str(),
                    "Sid" | "Effect" | "Principal" | "Action" | "Resource"
                )
            })
        });
        let resources = list(s.get("Resource"));
        let on_all = resources.contains(&inside);
        let on_bucket = resources.contains(&whole);
        let known = resources.iter().all(|r| *r == inside || *r == whole);
        if !everyone || !plain || !known || s.get("Effect").is_none_or(|e| e != "Allow") {
            return CUSTOM;
        }
        for action in list(s.get("Action")) {
            match action.as_str() {
                "s3:GetObject" => read |= on_all,
                "s3:PutObject" | "s3:DeleteObject" => write |= on_all,
                "s3:ListBucket" => names |= on_bucket,
                "s3:GetBucketLocation"
                | "s3:ListBucketMultipartUploads"
                | "s3:ListMultipartUploadParts"
                | "s3:AbortMultipartUpload" => {}
                _ => return CUSTOM,
            }
        }
    }
    match (read, write) {
        (_, true) => (BucketAccess::PublicWrite, names),
        (true, false) => (BucketAccess::PublicRead, names),
        (false, false) => CUSTOM,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn policies_get_a_name_only_when_they_are_plain() {
        let kind = |p: &str| classify_policy("media", Some(p));
        let ours = public_read_policy("media");
        assert_eq!(kind(&ours), (BucketAccess::PublicRead, false));
        assert_eq!(
            classify_policy("media", None),
            (BucketAccess::Private, false)
        );
        let as_strings = r#"{"Statement":{"Effect":"Allow","Principal":"*","Action":"s3:GetObject","Resource":"arn:aws:s3:::media/*"}}"#;
        assert_eq!(kind(as_strings), (BucketAccess::PublicRead, false));

        // What `mc anonymous set download | upload | public` write.
        let preset = |bucket: &str, object: &str| {
            format!(
                r#"{{"Statement":[
                {{"Action":[{bucket}],"Effect":"Allow","Principal":{{"AWS":["*"]}},"Resource":["arn:aws:s3:::media"]}},
                {{"Action":[{object}],"Effect":"Allow","Principal":{{"AWS":["*"]}},"Resource":["arn:aws:s3:::media/*"]}}]}}"#
            )
        };
        let writes = r#""s3:AbortMultipartUpload","s3:DeleteObject","s3:ListMultipartUploadParts","s3:PutObject""#;
        let download = preset(
            r#""s3:GetBucketLocation","s3:ListBucket""#,
            r#""s3:GetObject""#,
        );
        assert_eq!(kind(&download), (BucketAccess::PublicRead, true));
        let upload = preset(
            r#""s3:GetBucketLocation","s3:ListBucketMultipartUploads""#,
            writes,
        );
        assert_eq!(kind(&upload), (BucketAccess::PublicWrite, false));
        let public = preset(
            r#""s3:GetBucketLocation","s3:ListBucket""#,
            &format!(r#"{writes},"s3:GetObject""#),
        );
        assert_eq!(kind(&public), (BucketAccess::PublicWrite, true));

        // Another bucket, a wildcard, a condition, a deny, one folder.
        for finer in [
            ours.replace("media", "other"),
            ours.replace("s3:GetObject", "s3:*"),
            ours.replace("\"Effect\"", "\"Condition\":{},\"Effect\""),
            ours.replace("Allow", "Deny"),
            ours.replace("media/*", "media/open/*"),
        ] {
            assert_eq!(kind(&finer), (BucketAccess::Custom, false), "{finer}");
        }
    }

    #[test]
    fn enums_use_the_tokens_the_renderer_reads() {
        let json = |v| serde_json::to_value(v).unwrap();
        assert_eq!(json(BucketAccess::PublicRead), "public-read");
        assert_eq!(serde_json::to_value(Versioning::Paused).unwrap(), "paused");
        assert_eq!(
            serde_json::to_value(Quota::Known { limit: Some(5) }).unwrap(),
            serde_json::json!({ "kind": "known", "limit": 5 })
        );
    }
}
