//! Use-cases over the object-store port.

use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use futures_util::{stream, StreamExt, TryStreamExt};
use serde::{Deserialize, Serialize};

use super::domain::{group_of, Group};
use crate::shared::error::AppError;
use crate::shared::object_store::{
    public_read_policy, BucketAccess, BucketFlags, BucketInfo, DeleteFailure, LifecycleRule,
    ListQuery, NewBucket, ObjectEntry, ObjectRef, ObjectStoreConnection, ObjectVersion,
    PublicBlock, Quota, RestoreSpeed, UnfinishedUpload, Versioning,
};

pub type Conn = Arc<dyn ObjectStoreConnection>;

/// How often a running count reports.
const TICK: Duration = Duration::from_millis(250);
const DAY_MS: i64 = 86_400_000;

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

// ---------------------------------------------------------------- buckets

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BucketRow {
    #[serde(flatten)]
    pub info: BucketInfo,
    #[serde(flatten)]
    pub flags: BucketFlags,
}

pub async fn buckets(conn: &Conn) -> Result<Vec<BucketRow>, AppError> {
    let mut rows: Vec<BucketRow> = stream::iter(conn.list_buckets().await?)
        .map(|info| async move {
            let flags = conn.bucket_flags(&info.name).await;
            BucketRow { info, flags }
        })
        .buffer_unordered(8)
        .collect()
        .await;
    rows.sort_by(|a, b| a.info.name.cmp(&b.info.name));
    Ok(rows)
}

// ---------------------------------------------------------------- listing

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Listed {
    #[serde(flatten)]
    pub entry: ObjectEntry,
    /// Its latest version is a delete marker. `modified` is then when.
    pub deleted: bool,
    /// Versions counted on this page; 0 when the listing did not look.
    pub versions: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Folder {
    pub folders: Vec<String>,
    pub objects: Vec<Listed>,
    pub next: Option<String>,
}

/// One page of one folder. `starts_with` narrows by the start of a name, which
/// is the only search a listing has.
pub async fn list(
    conn: &Conn,
    bucket: &str,
    folder: &str,
    starts_with: &str,
    token: Option<String>,
    with_deleted: bool,
) -> Result<Folder, AppError> {
    let query = ListQuery {
        bucket: bucket.to_string(),
        prefix: format!("{folder}{starts_with}"),
        folded: true,
        token,
    };
    // An object named exactly like the folder is what keeps an empty folder
    // visible; it is not something in the folder.
    if !with_deleted {
        let page = conn.list(&query).await?;
        return Ok(Folder {
            folders: page.folders,
            objects: page
                .objects
                .into_iter()
                .filter(|o| o.key != folder)
                .map(|entry| Listed {
                    entry,
                    deleted: false,
                    versions: 0,
                })
                .collect(),
            next: page.next,
        });
    }
    let page = conn.versions(&query).await?;
    let mut objects: Vec<Listed> = Vec::new();
    for v in page.versions.into_iter().filter(|v| v.key != folder) {
        match objects.last_mut() {
            Some(o) if o.entry.key == v.key => {
                // A deleted object has no size of its own; show the data's.
                if o.deleted && o.entry.size == 0 {
                    o.entry.size = v.size;
                }
                o.versions += 1;
            }
            // Older versions of a key the previous page already showed.
            _ if !v.latest => {}
            _ => objects.push(Listed {
                deleted: v.marker,
                versions: 1,
                entry: ObjectEntry {
                    key: v.key,
                    size: v.size,
                    modified: v.modified,
                    etag: String::new(),
                    storage_class: v.storage_class,
                    restore: v.restore,
                },
            }),
        }
    }
    Ok(Folder {
        folders: page.folders,
        objects,
        next: page.next,
    })
}

/// Every version of one object, newest first.
pub async fn versions_of(
    conn: &Conn,
    bucket: &str,
    key: &str,
) -> Result<Vec<crate::shared::object_store::ObjectVersion>, AppError> {
    let mut query = ListQuery {
        bucket: bucket.to_string(),
        prefix: key.to_string(),
        folded: false,
        token: None,
    };
    let mut found = Vec::new();
    loop {
        let page = conn.versions(&query).await?;
        // Keys come in order and the exact key sorts first.
        let past = page.versions.iter().any(|v| v.key != key);
        found.extend(page.versions.into_iter().filter(|v| v.key == key));
        query.token = page.next;
        if past || query.token.is_none() {
            return Ok(found);
        }
    }
}

// ---------------------------------------------------------------- totals

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupTotal {
    pub group: Group,
    pub size: u64,
    pub count: u64,
}

/// What is under a prefix, all levels down.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub count: u64,
    pub size: u64,
    pub newest: i64,
    /// Largest first.
    pub groups: Vec<GroupTotal>,
}

impl Summary {
    fn add(&mut self, o: &ObjectEntry) {
        // A folder marker is not an object the user put there.
        if o.key.ends_with('/') && o.size == 0 {
            return;
        }
        self.count += 1;
        self.size += o.size;
        self.newest = self.newest.max(o.modified);
        let group = group_of(&o.key);
        match self.groups.iter_mut().find(|g| g.group == group) {
            Some(g) => {
                g.size += o.size;
                g.count += 1;
            }
            None => self.groups.push(GroupTotal {
                group,
                size: o.size,
                count: 1,
            }),
        }
    }

    fn sorted(mut self) -> Self {
        self.groups
            .sort_by(|a, b| b.size.cmp(&a.size).then(a.group.cmp(&b.group)));
        self
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderSummary {
    pub prefix: String,
    #[serde(flatten)]
    pub summary: Summary,
}

/// A running count of a folder. `folders` holds only those finished since the
/// last report: keys come in order, so a sub-folder is done when the next one
/// starts.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SummaryProgress {
    pub total: Summary,
    pub folders: Vec<FolderSummary>,
    pub done: bool,
}

/// A bucket's real size, including what a listing never shows.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BucketStat {
    pub objects: u64,
    pub size: u64,
    /// Bytes held by earlier versions.
    pub hidden: u64,
    pub versions: u64,
    pub markers: u64,
    pub uploads: Vec<UnfinishedUpload>,
    /// With object lock: when the last protected version may be removed.
    pub locked_until: Option<i64>,
    pub done: bool,
}

#[derive(Clone)]
struct Counted {
    total: Summary,
    folders: Vec<FolderSummary>,
}

/// A connection handle, a bucket and a folder.
type FolderKey = (String, String, String);

/// Finished counts, dropped when ByteTable writes to their bucket.
#[derive(Default)]
pub struct Totals {
    folders: Mutex<HashMap<FolderKey, Counted>>,
    /// Bumped by every write, so a count that was running then is not kept.
    writes: Mutex<HashMap<(String, String), u64>>,
    /// One count of a folder at a time: a second asker waits for its answer.
    counting: Mutex<HashMap<FolderKey, Arc<tokio::sync::Mutex<()>>>>,
}

/// Counts kept at once; past this the cache starts over.
const KEPT: usize = 400;

impl Totals {
    fn generation(&self, handle: &str, bucket: &str) -> u64 {
        *self
            .writes
            .lock()
            .unwrap()
            .get(&(handle.to_string(), bucket.to_string()))
            .unwrap_or(&0)
    }

    pub fn wrote(&self, handle: &str, bucket: &str) {
        *self
            .writes
            .lock()
            .unwrap()
            .entry((handle.to_string(), bucket.to_string()))
            .or_default() += 1;
        self.folders
            .lock()
            .unwrap()
            .retain(|(h, b, _), _| h != handle || b != bucket);
    }

    pub fn forget(&self, handle: &str) {
        self.folders
            .lock()
            .unwrap()
            .retain(|(h, ..), _| h != handle);
        self.writes.lock().unwrap().retain(|(h, _), _| h != handle);
        self.counting
            .lock()
            .unwrap()
            .retain(|(h, ..), _| h != handle);
    }
}

pub struct Run<'a, T> {
    pub cancel: &'a AtomicBool,
    pub report: &'a (dyn Fn(T) + Send + Sync),
}

impl<T> Run<'_, T> {
    fn stopped(&self) -> bool {
        self.cancel.load(Ordering::Relaxed)
    }
}

/// Count everything under a folder, and each of its sub-folders, in one pass.
pub async fn summarize(
    conn: &Conn,
    totals: &Totals,
    handle: &str,
    bucket: &str,
    folder: &str,
    fresh: bool,
    run: Run<'_, SummaryProgress>,
) -> Result<Summary, AppError> {
    let cache_key = (handle.to_string(), bucket.to_string(), folder.to_string());
    let turn = Arc::clone(
        totals
            .counting
            .lock()
            .unwrap()
            .entry(cache_key.clone())
            .or_default(),
    );
    let _turn = turn.lock().await;
    if !fresh {
        let kept = totals.folders.lock().unwrap().get(&cache_key).cloned();
        if let Some(c) = kept {
            (run.report)(SummaryProgress {
                total: c.total.clone(),
                folders: c.folders,
                done: true,
            });
            return Ok(c.total);
        }
    }
    let generation = totals.generation(handle, bucket);
    let mut query = ListQuery {
        bucket: bucket.to_string(),
        prefix: folder.to_string(),
        folded: false,
        token: None,
    };
    let mut total = Summary::default();
    let mut finished: Vec<FolderSummary> = Vec::new();
    let mut reported = 0;
    let mut open: Option<FolderSummary> = None;
    let mut last = Instant::now();
    loop {
        if run.stopped() {
            return Ok(total);
        }
        let page = conn.list(&query).await?;
        for o in &page.objects {
            total.add(o);
            let Some(i) = o.key[folder.len()..].find('/') else {
                continue;
            };
            let prefix = &o.key[..folder.len() + i + 1];
            if open.as_ref().is_none_or(|f| f.prefix != prefix) {
                finished.extend(open.take().map(done_folder));
                open = Some(FolderSummary {
                    prefix: prefix.to_string(),
                    summary: Summary::default(),
                });
            }
            if let Some(f) = &mut open {
                f.summary.add(o);
            }
        }
        query.token = page.next;
        if query.token.is_none() {
            break;
        }
        if last.elapsed() >= TICK {
            last = Instant::now();
            (run.report)(SummaryProgress {
                total: total.clone().sorted(),
                folders: finished[reported..].to_vec(),
                done: false,
            });
            reported = finished.len();
        }
    }
    finished.extend(open.take().map(done_folder));
    let total = total.sorted();
    (run.report)(SummaryProgress {
        total: total.clone(),
        folders: finished[reported..].to_vec(),
        done: true,
    });
    if totals.generation(handle, bucket) == generation {
        let mut kept = totals.folders.lock().unwrap();
        if kept.len() >= KEPT {
            kept.clear();
        }
        kept.insert(
            cache_key,
            Counted {
                total: total.clone(),
                folders: finished,
            },
        );
    }
    Ok(total)
}

fn done_folder(f: FolderSummary) -> FolderSummary {
    FolderSummary {
        prefix: f.prefix,
        summary: f.summary.sorted(),
    }
}

/// Measure a bucket. A versioned one is listed version by version; `running`
/// names the uploads this app is making now, which are not abandoned.
pub async fn bucket_stat(
    conn: &Conn,
    totals: &Totals,
    handle: &str,
    bucket: &str,
    running: &[String],
    run: Run<'_, BucketStat>,
) -> Result<BucketStat, AppError> {
    let flags = conn.bucket_flags(bucket).await;
    let mut stat = BucketStat {
        uploads: abandoned(conn, bucket, running).await.unwrap_or_default(),
        ..BucketStat::default()
    };
    if matches!(flags.versioning, Versioning::Off | Versioning::Unknown) {
        let base = stat.clone();
        let with = |s: &Summary, done| BucketStat {
            objects: s.count,
            size: s.size,
            done,
            ..base.clone()
        };
        let report = |p: SummaryProgress| (run.report)(with(&p.total, p.done));
        let inner = Run {
            cancel: run.cancel,
            report: &report,
        };
        let total = summarize(conn, totals, handle, bucket, "", false, inner).await?;
        return Ok(with(&total, true));
    }
    let mut query = ListQuery {
        bucket: bucket.to_string(),
        ..ListQuery::default()
    };
    let mut last = Instant::now();
    let days = flags.lock.map_or(0, |l| i64::from(l.days));
    loop {
        if run.stopped() {
            return Ok(stat);
        }
        let page = conn.versions(&query).await?;
        for v in &page.versions {
            let folder_marker = v.key.ends_with('/') && v.size == 0;
            if v.marker {
                stat.markers += 1;
                continue;
            }
            if days > 0 {
                stat.locked_until = stat.locked_until.max(Some(v.modified + days * DAY_MS));
            }
            stat.versions += 1;
            if !v.latest {
                stat.hidden += v.size;
            } else if !folder_marker {
                stat.objects += 1;
                stat.size += v.size;
            }
        }
        query.token = page.next;
        if query.token.is_none() {
            break;
        }
        if last.elapsed() >= TICK {
            last = Instant::now();
            (run.report)(stat.clone());
        }
    }
    stat.locked_until = stat.locked_until.filter(|t| *t > now_ms());
    stat.done = true;
    (run.report)(stat.clone());
    Ok(stat)
}

async fn abandoned(
    conn: &Conn,
    bucket: &str,
    running: &[String],
) -> Result<Vec<UnfinishedUpload>, AppError> {
    let mut all = conn.unfinished_uploads(bucket).await?;
    all.retain(|u| !running.contains(&u.id));
    Ok(all)
}

/// How many objects a "delete after N days" rule would remove at once.
pub async fn count_older(
    conn: &Conn,
    bucket: &str,
    prefix: &str,
    days: u32,
    cancel: &AtomicBool,
) -> Result<u64, AppError> {
    let before = now_ms() - i64::from(days) * DAY_MS;
    let mut query = ListQuery {
        bucket: bucket.to_string(),
        prefix: prefix.to_string(),
        ..ListQuery::default()
    };
    let mut n = 0;
    loop {
        let page = conn.list(&query).await?;
        n += page.objects.iter().filter(|o| o.modified < before).count() as u64;
        query.token = page.next;
        if query.token.is_none() || cancel.load(Ordering::Relaxed) {
            return Ok(n);
        }
    }
}

// ---------------------------------------------------------------- find

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FindSort {
    /// The order the server lists in.
    #[default]
    Name,
    /// Largest first.
    Size,
    /// Newest first.
    Age,
}

/// What a listing cannot ask the server: checked here, name by name.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FindQuery {
    /// `*` and `?`, matched against the file's own name.
    pub name: Option<String>,
    /// Anywhere in the key, folders included, whatever the capitals.
    pub contains: Option<String>,
    pub larger: Option<u64>,
    pub smaller: Option<u64>,
    /// Changed before / after this moment.
    pub before: Option<i64>,
    pub after: Option<i64>,
    pub sort: FindSort,
    pub limit: usize,
}

impl FindQuery {
    fn takes(&self, o: &ObjectEntry) -> bool {
        // A folder marker is not a file.
        !(o.key.ends_with('/') && o.size == 0)
            && self.larger.is_none_or(|n| o.size > n)
            && self.smaller.is_none_or(|n| o.size < n)
            && self.before.is_none_or(|t| o.modified < t)
            && self.after.is_none_or(|t| o.modified > t)
            && self
                .name
                .as_deref()
                .is_none_or(|g| glob(g, super::domain::leaf(&o.key)))
            && self
                .contains
                .as_deref()
                .is_none_or(|c| o.key.to_lowercase().contains(c))
    }

    fn keep_best(&self, found: &mut Vec<ObjectEntry>) {
        match self.sort {
            FindSort::Name => {}
            FindSort::Size => found.sort_by_key(|o| std::cmp::Reverse(o.size)),
            FindSort::Age => found.sort_by_key(|o| std::cmp::Reverse(o.modified)),
        }
        found.truncate(self.limit);
    }
}

fn glob(pattern: &str, text: &str) -> bool {
    let (p, t): (Vec<char>, Vec<char>) = (pattern.chars().collect(), text.chars().collect());
    let (mut i, mut j) = (0, 0);
    // Where to go back to: the last star, and how much it has swallowed.
    let mut star: Option<(usize, usize)> = None;
    while j < t.len() {
        if i < p.len() && p[i] == '*' {
            star = Some((i, j));
            i += 1;
        } else if i < p.len() && (p[i] == '?' || p[i] == t[j]) {
            i += 1;
            j += 1;
        } else if let Some((s, from)) = star {
            star = Some((s, from + 1));
            i = s + 1;
            j = from + 1;
        } else {
            return false;
        }
    }
    p[i..].iter().all(|c| *c == '*')
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Found {
    pub objects: Vec<ObjectEntry>,
    /// Every match, also those past the limit.
    pub count: u64,
    pub size: u64,
    pub scanned: u64,
    pub stopped: bool,
}

/// Look at every object under a prefix. Reports how many it has looked at.
pub async fn find(
    conn: &Conn,
    bucket: &str,
    prefix: &str,
    query: &FindQuery,
    run: Run<'_, u64>,
) -> Result<Found, AppError> {
    let mut list = ListQuery {
        bucket: bucket.to_string(),
        prefix: prefix.to_string(),
        ..ListQuery::default()
    };
    // Compared in lowercase, so lower it once.
    let query = &FindQuery {
        contains: query.contains.as_ref().map(|c| c.to_lowercase()),
        ..query.clone()
    };
    let mut out = Found::default();
    let mut last = Instant::now();
    loop {
        let page = conn.list(&list).await?;
        out.scanned += page.objects.len() as u64;
        for o in page.objects.into_iter().filter(|o| query.takes(o)) {
            out.count += 1;
            out.size += o.size;
            out.objects.push(o);
        }
        // Never holds more than a page past the limit.
        query.keep_best(&mut out.objects);
        list.token = page.next;
        out.stopped = run.stopped() && list.token.is_some();
        if list.token.is_none() || out.stopped {
            return Ok(out);
        }
        if last.elapsed() >= TICK {
            last = Instant::now();
            (run.report)(out.scanned);
        }
    }
}

// ---------------------------------------------------------------- objects

/// Which of these keys already exist, so an upload can warn first.
pub async fn existing(
    conn: &Conn,
    bucket: &str,
    keys: Vec<String>,
) -> Result<Vec<String>, AppError> {
    stream::iter(keys)
        .map(|key| async move { Ok(conn.exists(bucket, &key).await?.then_some(key)) })
        .buffered(8)
        .try_filter_map(|k| async move { Ok(k) })
        .try_collect()
        .await
}

/// Rename (copy, then delete the old name) or duplicate (copy only). The old
/// object is deleted only after the copy succeeded.
pub async fn relocate(
    conn: &Conn,
    bucket: &str,
    from: &str,
    to: &str,
    keep: bool,
) -> Result<(), AppError> {
    if from == to {
        return Err(AppError::Invalid("the new name is the same".into()));
    }
    if to.is_empty() || to.starts_with('/') || to.ends_with('/') {
        return Err(AppError::Invalid("the new name is not complete".into()));
    }
    if conn.exists(bucket, to).await? {
        return Err(AppError::Invalid(format!(
            "an object named {to} already exists"
        )));
    }
    let source = ObjectRef {
        key: from.to_string(),
        version: None,
    };
    conn.copy(bucket, &source, to).await?;
    if keep {
        return Ok(());
    }
    conn.delete(bucket, &source).await.map_err(|e| {
        AppError::Database(format!(
            "The object was copied to {to}, but the old one could not be deleted. {e}"
        ))
    })
}

/// Bring a deleted object back by removing the delete markers on top of it.
pub async fn undelete(conn: &Conn, bucket: &str, key: &str) -> Result<(), AppError> {
    let versions = versions_of(conn, bucket, key).await?;
    if !versions.iter().any(|v| !v.marker) {
        return Err(AppError::NotFound(
            "This object has no version left to bring back.".into(),
        ));
    }
    for v in versions.into_iter().take_while(|v| v.marker) {
        let marker = ObjectRef {
            key: v.key,
            version: Some(v.id),
        };
        conn.delete(bucket, &marker).await?;
    }
    Ok(())
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Deleted {
    pub count: u64,
    pub failed: u64,
    /// Why the first one failed.
    pub first_failure: Option<DeleteFailure>,
}

impl Deleted {
    fn add(&mut self, asked: usize, failures: Vec<DeleteFailure>) {
        self.count += (asked - failures.len().min(asked)) as u64;
        self.failed += failures.len() as u64;
        if self.first_failure.is_none() {
            self.first_failure = failures.into_iter().next();
        }
    }
}

pub async fn delete_keys(
    conn: &Conn,
    bucket: &str,
    keys: Vec<String>,
) -> Result<Deleted, AppError> {
    let mut out = Deleted::default();
    // One object goes on its own: a key may be allowed `DeleteObject` alone.
    if let [key] = keys.as_slice() {
        let object = ObjectRef {
            key: key.clone(),
            version: None,
        };
        conn.delete(bucket, &object).await?;
        out.count = 1;
        return Ok(out);
    }
    for batch in keys.chunks(1000) {
        let refs: Vec<ObjectRef> = batch
            .iter()
            .map(|k| ObjectRef {
                key: k.clone(),
                version: None,
            })
            .collect();
        out.add(refs.len(), conn.delete_many(bucket, &refs).await?);
    }
    Ok(out)
}

/// Delete everything under a folder, marker included.
pub async fn delete_folder(
    conn: &Conn,
    bucket: &str,
    folder: &str,
    run: Run<'_, u64>,
) -> Result<Deleted, AppError> {
    // An empty prefix is the whole bucket, which has its own confirmation.
    if !folder.ends_with('/') {
        return Err(AppError::Invalid("this is not a folder".into()));
    }
    let mut query = ListQuery {
        bucket: bucket.to_string(),
        prefix: folder.to_string(),
        ..ListQuery::default()
    };
    let mut out = Deleted::default();
    loop {
        let page = conn.list(&query).await?;
        let refs: Vec<ObjectRef> = page
            .objects
            .into_iter()
            .map(|o| ObjectRef {
                key: o.key,
                version: None,
            })
            .collect();
        out.add(refs.len(), conn.delete_many(bucket, &refs).await?);
        (run.report)(out.count);
        query.token = page.next;
        if query.token.is_none() || run.stopped() {
            return Ok(out);
        }
    }
}

/// Remove every version, marker and unfinished upload.
pub async fn empty_bucket(
    conn: &Conn,
    bucket: &str,
    run: Run<'_, u64>,
) -> Result<Deleted, AppError> {
    let flags = conn.bucket_flags(bucket).await;
    let keeps_versions = conn.profile().versioning;
    let all = ListQuery {
        bucket: bucket.to_string(),
        ..ListQuery::default()
    };
    // Look before removing anything: half an emptied bucket helps nobody.
    if let Some(lock) = flags.lock.filter(|l| l.days > 0) {
        let keep = i64::from(lock.days) * DAY_MS;
        let mut query = all.clone();
        loop {
            let page = conn.versions(&query).await?;
            if page
                .versions
                .iter()
                .any(|v| !v.marker && v.modified + keep > now_ms())
            {
                return Err(AppError::Invalid(format!(
                    "object lock keeps every version in this bucket for {} days, and some are \
                     newer than that",
                    lock.days
                )));
            }
            query.token = page.next;
            if query.token.is_none() {
                break;
            }
        }
    }
    let mut out = Deleted::default();
    let mut query = all;
    loop {
        let (refs, next): (Vec<ObjectRef>, _) = if keeps_versions {
            let page = conn.versions(&query).await?;
            let of = |v: ObjectVersion| ObjectRef {
                key: v.key,
                version: Some(v.id),
            };
            (page.versions.into_iter().map(of).collect(), page.next)
        } else {
            let page = conn.list(&query).await?;
            let of = |o: ObjectEntry| ObjectRef {
                key: o.key,
                version: None,
            };
            (page.objects.into_iter().map(of).collect(), page.next)
        };
        out.add(refs.len(), conn.delete_many(bucket, &refs).await?);
        (run.report)(out.count);
        query.token = next;
        if query.token.is_none() || run.stopped() {
            break;
        }
    }
    if !run.stopped() {
        clear_uploads(conn, bucket, &[], None).await?;
    }
    Ok(out)
}

/// Clear unfinished uploads: one, or all but the ones running now.
pub async fn clear_uploads(
    conn: &Conn,
    bucket: &str,
    running: &[String],
    only: Option<&str>,
) -> Result<u32, AppError> {
    let found: Vec<UnfinishedUpload> = abandoned(conn, bucket, running)
        .await?
        .into_iter()
        .filter(|u| only.is_none_or(|id| u.id == id))
        .collect();
    for u in &found {
        conn.abort_upload(bucket, &u.key, &u.id).await?;
    }
    Ok(found.len() as u32)
}

/// Empty a bucket, then delete it. Stops if anything could not be removed.
pub async fn delete_bucket(
    conn: &Conn,
    bucket: &str,
    run: Run<'_, u64>,
) -> Result<Deleted, AppError> {
    let cancel = run.cancel;
    let out = empty_bucket(conn, bucket, run).await?;
    if cancel.load(Ordering::Relaxed) {
        return Ok(out);
    }
    if out.failed > 0 {
        let why = out
            .first_failure
            .as_ref()
            .map(|f| f.message.clone())
            .unwrap_or_default();
        return Err(AppError::Database(format!(
            "{} objects could not be removed, so the bucket was kept. {why}",
            out.failed
        )));
    }
    conn.delete_bucket(bucket).await?;
    Ok(out)
}

// ---------------------------------------------------------------- settings

/// A setting, or why it could not be read.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Answer<T> {
    pub value: Option<T>,
    pub error: Option<String>,
}

impl<T> From<Result<T, AppError>> for Answer<T> {
    fn from(r: Result<T, AppError>) -> Self {
        match r {
            Ok(v) => Self {
                value: Some(v),
                error: None,
            },
            Err(e) => Self {
                value: None,
                error: Some(e.to_string()),
            },
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BucketSettings {
    pub flags: BucketFlags,
    /// Pretty-printed, `None` when the bucket has no policy.
    pub policy: Answer<Option<String>>,
    pub rules: Answer<Vec<LifecycleRule>>,
    pub tags: Answer<BTreeMap<String, String>>,
    pub quota: Quota,
}

fn pretty(json: String) -> String {
    serde_json::from_str::<serde_json::Value>(&json)
        .and_then(|v| serde_json::to_string_pretty(&v))
        .unwrap_or(json)
}

pub async fn settings(conn: &Conn, bucket: &str) -> BucketSettings {
    let (flags, policy, rules, tags, quota) = tokio::join!(
        conn.bucket_flags(bucket),
        conn.policy(bucket),
        conn.lifecycle(bucket),
        conn.bucket_tags(bucket),
        conn.quota(bucket)
    );
    BucketSettings {
        flags,
        policy: policy.map(|p| p.map(pretty)).into(),
        rules: rules.into(),
        tags: tags.into(),
        quota,
    }
}

/// Switch between private and public read. A hand-written policy is replaced only
/// when `replace` says the user has seen it: nothing keeps the old one.
pub async fn set_public(
    conn: &Conn,
    bucket: &str,
    public: bool,
    replace: bool,
) -> Result<(), AppError> {
    let flags = conn.bucket_flags(bucket).await;
    let access = flags.access;
    if public && matches!(flags.block, Some(PublicBlock::On | PublicBlock::Account)) {
        return Err(AppError::Invalid(
            "Block public access is on, so no policy can make this bucket public".into(),
        ));
    }
    if !replace && matches!(access, BucketAccess::Custom | BucketAccess::Unknown) {
        return Err(AppError::Invalid(
            "this bucket has a policy of its own, which would be lost".into(),
        ));
    }
    let policy = public.then(|| public_read_policy(bucket));
    conn.set_policy(bucket, policy.as_deref()).await
}

pub async fn set_versioning(conn: &Conn, bucket: &str, on: bool) -> Result<(), AppError> {
    if !on && conn.bucket_flags(bucket).await.lock.is_some() {
        return Err(AppError::Invalid(
            "object lock needs versioning, so it cannot be paused".into(),
        ));
    }
    conn.set_versioning(bucket, on).await
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RuleKind {
    Objects,
    Versions,
    Uploads,
    /// Move objects to another storage class.
    Class,
}

/// A class this store does not have is refused here, in a sentence.
fn known_class(conn: &Conn, class: &str) -> Result<(), AppError> {
    let profile = conn.profile();
    if profile.classes.iter().any(|c| c == class) {
        return Ok(());
    }
    Err(AppError::Invalid(format!(
        "{} has no storage class {class}",
        profile.name
    )))
}

/// Ask for an archived object back.
pub async fn restore(
    conn: &Conn,
    bucket: &str,
    key: &str,
    days: u32,
    speed: RestoreSpeed,
) -> Result<(), AppError> {
    if days == 0 {
        return Err(AppError::Invalid(
            "keep the copy for at least one day".into(),
        ));
    }
    let class = conn.head(bucket, key, None).await?.storage_class;
    if !conn.profile().archived.contains(&class) {
        return Err(AppError::Invalid("this object is not archived".into()));
    }
    if class == "DEEP_ARCHIVE" && speed == RestoreSpeed::Expedited {
        return Err(AppError::Invalid(
            "Glacier Deep Archive has no expedited speed".into(),
        ));
    }
    conn.restore(bucket, key, days, speed).await
}

pub async fn set_class(conn: &Conn, bucket: &str, key: &str, class: &str) -> Result<(), AppError> {
    known_class(conn, class)?;
    conn.set_class(bucket, key, class).await
}

pub async fn add_rule(
    conn: &Conn,
    bucket: &str,
    kind: RuleKind,
    days: u32,
    prefix: &str,
    class: Option<&str>,
) -> Result<(), AppError> {
    if days == 0 {
        return Err(AppError::Invalid("a rule needs at least one day".into()));
    }
    let class = class.filter(|_| kind == RuleKind::Class);
    match class {
        Some(c) => known_class(conn, c)?,
        None if kind == RuleKind::Class => {
            return Err(AppError::Invalid("choose a storage class".into()));
        }
        None => {}
    }
    let when = |k| (kind == k).then_some(days);
    let rule = LifecycleRule {
        id: format!("bytetable-{}", uuid::Uuid::new_v4().simple()),
        prefix: prefix.to_string(),
        enabled: true,
        expire_days: when(RuleKind::Objects),
        noncurrent_days: when(RuleKind::Versions),
        abort_days: when(RuleKind::Uploads),
        move_to: class.map(str::to_string),
        move_days: when(RuleKind::Class),
        other: false,
    };
    if kind != RuleKind::Uploads {
        return conn.add_rule(bucket, &rule).await;
    }
    // MinIO refuses this rule, or accepts it beside another and drops it, so
    // look whether it is there afterwards.
    let added = conn.add_rule(bucket, &rule).await;
    if let Err(e @ AppError::Unsupported(_)) = added {
        return Err(e);
    }
    let there = conn
        .lifecycle(bucket)
        .await?
        .iter()
        .any(|r| r.id == rule.id && r.abort_days.is_some());
    if there {
        Ok(())
    } else {
        Err(AppError::Invalid(
            "this server has no rule for unfinished uploads. MinIO clears them by itself, a day \
             after they stop unless the server was set up otherwise"
                .into(),
        ))
    }
}

/// Create a bucket, then its size limit. A limit that fails is reported without
/// hiding that the bucket exists.
pub async fn create_bucket(
    conn: &Conn,
    bucket: NewBucket,
    limit: Option<u64>,
) -> Result<Option<String>, AppError> {
    if let Some(place) = &bucket.place {
        let profile = conn.profile();
        if !profile.places.contains(place) {
            return Err(AppError::Invalid(format!(
                "{} has no location {place}",
                profile.name
            )));
        }
    }
    conn.create_bucket(&bucket).await?;
    match limit {
        Some(_) => Ok(conn
            .set_quota(&bucket.name, limit)
            .await
            .err()
            .map(|e| e.to_string())),
        None => Ok(None),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn globs_match_whole_names() {
        for (p, t, want) in [
            ("*.csv", "a.csv", true),
            ("*.csv", "a.csv.gz", false),
            ("api-??.log", "api-01.log", true),
            ("api-??.log", "api-1.log", false),
            ("*a*b*", "xxaYYbzz", true),
            ("*", "", true),
            ("", "a", false),
            ("a*c", "abcbc", true),
        ] {
            assert_eq!(glob(p, t), want, "{p} {t}");
        }
    }
}
