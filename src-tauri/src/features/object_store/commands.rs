//! Tauri command handlers for the object-storage slice. Deserialize → use-case
//! → serialize. Wire: camelCase args, matching
//! `src/features/browse/minio/api.ts`.
//!
//! Every command that writes checks the workspace is not read-only first, and
//! drops the counts it made stale after.

use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde::Serialize;
use tauri::ipc::Channel;
use tauri::State;

use super::application::{
    self as app, BucketRow, BucketSettings, BucketStat, Conn, Deleted, FindQuery, Folder, Found,
    RuleKind, Run, Summary, SummaryProgress, Totals,
};
use super::domain::PREVIEW;
use super::transfers::{self, Destination, LocalFile, TransferView, Transfers, WantedObject};
use crate::features::connections::application::ConnectionHandleId;
use crate::features::connections::commands::ConnectionsState;
use crate::shared::error::AppError;
use crate::shared::object_store::{
    NewBucket, ObjectHead, ObjectRef, ObjectVersion, RestoreSpeed, ServerUsage,
};

/// Running counts, finished counts and transfers.
pub struct ObjectStoreState {
    runs: Mutex<HashMap<String, Arc<AtomicBool>>>,
    totals: Arc<Totals>,
    transfers: Transfers,
}

impl Default for ObjectStoreState {
    fn default() -> Self {
        let totals = Arc::<Totals>::default();
        Self {
            runs: Mutex::default(),
            transfers: Transfers::new(Arc::clone(&totals)),
            totals,
        }
    }
}

/// A cancel flag that is forgotten when its run ends, however it ends.
struct Flag<'a> {
    state: &'a ObjectStoreState,
    id: String,
    flag: Arc<AtomicBool>,
}

impl Drop for Flag<'_> {
    fn drop(&mut self) {
        self.state.runs.lock().unwrap().remove(&self.id);
    }
}

impl ObjectStoreState {
    fn flag(&self, id: String) -> Flag<'_> {
        let flag = Arc::new(AtomicBool::new(false));
        self.runs
            .lock()
            .unwrap()
            .insert(id.clone(), Arc::clone(&flag));
        Flag {
            state: self,
            id,
            flag,
        }
    }
}

type Conns<'a> = State<'a, ConnectionsState>;
type Slice<'a> = State<'a, ObjectStoreState>;

async fn writable(
    conns: &Conns<'_>,
    id: &ConnectionHandleId,
    what: &str,
) -> Result<Conn, AppError> {
    conns.manager().ensure_writable(id, what).await?;
    conns.manager().get_object_store(id).await
}

fn send<T: Serialize + Send + Sync + 'static>(to: Channel<T>) -> impl Fn(T) + Send + Sync {
    move |v| {
        let _ = to.send(v);
    }
}

/// Stop a running count, folder delete or bucket empty.
#[tauri::command]
pub fn minio_stop(state: Slice<'_>, run_id: String) {
    if let Some(flag) = state.runs.lock().unwrap().get(&run_id) {
        flag.store(true, Ordering::Relaxed);
    }
}

// ---------------------------------------------------------------- reading

#[tauri::command]
pub async fn minio_list_buckets(
    conns: Conns<'_>,
    handle_id: ConnectionHandleId,
) -> Result<Vec<BucketRow>, AppError> {
    app::buckets(&conns.manager().get_object_store(&handle_id).await?).await
}

/// The names alone: one request, for a refresh that runs every few seconds.
#[tauri::command]
pub async fn minio_bucket_names(
    conns: Conns<'_>,
    handle_id: ConnectionHandleId,
) -> Result<Vec<String>, AppError> {
    let conn = conns.manager().get_object_store(&handle_id).await?;
    let mut names: Vec<String> = conn
        .list_buckets()
        .await?
        .into_iter()
        .map(|b| b.name)
        .collect();
    names.sort();
    Ok(names)
}

#[tauri::command]
pub async fn minio_server_usage(
    conns: Conns<'_>,
    handle_id: ConnectionHandleId,
) -> Result<Option<ServerUsage>, AppError> {
    let conn = conns.manager().get_object_store(&handle_id).await?;
    Ok(conn.server_usage().await)
}

#[tauri::command]
pub async fn minio_list(
    conns: Conns<'_>,
    handle_id: ConnectionHandleId,
    bucket: String,
    folder: String,
    starts_with: String,
    token: Option<String>,
    with_deleted: bool,
) -> Result<Folder, AppError> {
    let conn = conns.manager().get_object_store(&handle_id).await?;
    app::list(&conn, &bucket, &folder, &starts_with, token, with_deleted).await
}

#[tauri::command]
pub async fn minio_head(
    conns: Conns<'_>,
    handle_id: ConnectionHandleId,
    bucket: String,
    key: String,
    version: Option<String>,
) -> Result<ObjectHead, AppError> {
    let conn = conns.manager().get_object_store(&handle_id).await?;
    conn.head(&bucket, &key, version.as_deref()).await
}

#[tauri::command]
pub async fn minio_versions(
    conns: Conns<'_>,
    handle_id: ConnectionHandleId,
    bucket: String,
    key: String,
) -> Result<Vec<ObjectVersion>, AppError> {
    let conn = conns.manager().get_object_store(&handle_id).await?;
    app::versions_of(&conn, &bucket, &key).await
}

#[tauri::command]
pub async fn minio_existing(
    conns: Conns<'_>,
    handle_id: ConnectionHandleId,
    bucket: String,
    keys: Vec<String>,
) -> Result<Vec<String>, AppError> {
    let conn = conns.manager().get_object_store(&handle_id).await?;
    app::existing(&conn, &bucket, keys).await
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextPreview {
    pub text: String,
    /// The file goes on after this.
    pub partial: bool,
    /// The bytes are not text.
    pub binary: bool,
}

/// The start of a text file.
#[tauri::command]
pub async fn minio_read_text(
    conns: Conns<'_>,
    handle_id: ConnectionHandleId,
    bucket: String,
    key: String,
) -> Result<TextPreview, AppError> {
    let conn = conns.manager().get_object_store(&handle_id).await?;
    let got = conn.read(&bucket, &key, None, 0, PREVIEW).await?;
    Ok(TextPreview {
        partial: got.total > got.bytes.len() as u64,
        binary: got.bytes.contains(&0),
        text: String::from_utf8_lossy(&got.bytes).into_owned(),
    })
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn minio_summary(
    conns: Conns<'_>,
    state: Slice<'_>,
    handle_id: ConnectionHandleId,
    bucket: String,
    folder: String,
    fresh: bool,
    run_id: String,
    on_progress: Channel<SummaryProgress>,
) -> Result<Summary, AppError> {
    let conn = conns.manager().get_object_store(&handle_id).await?;
    let run = state.flag(run_id);
    app::summarize(
        &conn,
        &state.totals,
        &handle_id.0,
        &bucket,
        &folder,
        fresh,
        Run {
            cancel: &run.flag,
            report: &send(on_progress),
        },
    )
    .await
}

#[tauri::command]
pub async fn minio_bucket_stat(
    conns: Conns<'_>,
    state: Slice<'_>,
    handle_id: ConnectionHandleId,
    bucket: String,
    run_id: String,
    on_progress: Channel<BucketStat>,
) -> Result<BucketStat, AppError> {
    let conn = conns.manager().get_object_store(&handle_id).await?;
    let run = state.flag(run_id);
    app::bucket_stat(
        &conn,
        &state.totals,
        &handle_id.0,
        &bucket,
        &state.transfers.running_uploads(),
        Run {
            cancel: &run.flag,
            report: &send(on_progress),
        },
    )
    .await
}

#[tauri::command]
pub async fn minio_count_older(
    conns: Conns<'_>,
    state: Slice<'_>,
    handle_id: ConnectionHandleId,
    bucket: String,
    prefix: String,
    days: u32,
    run_id: String,
) -> Result<u64, AppError> {
    let conn = conns.manager().get_object_store(&handle_id).await?;
    let run = state.flag(run_id);
    app::count_older(&conn, &bucket, &prefix, days, &run.flag).await
}

/// The console's `find`.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn minio_find(
    conns: Conns<'_>,
    state: Slice<'_>,
    handle_id: ConnectionHandleId,
    bucket: String,
    prefix: String,
    query: FindQuery,
    run_id: String,
    on_progress: Channel<u64>,
) -> Result<Found, AppError> {
    let conn = conns.manager().get_object_store(&handle_id).await?;
    let run = state.flag(run_id);
    app::find(
        &conn,
        &bucket,
        &prefix,
        &query,
        Run {
            cancel: &run.flag,
            report: &send(on_progress),
        },
    )
    .await
}

#[tauri::command]
pub async fn minio_presign(
    conns: Conns<'_>,
    handle_id: ConnectionHandleId,
    bucket: String,
    key: String,
    seconds: u64,
) -> Result<String, AppError> {
    let conn = conns.manager().get_object_store(&handle_id).await?;
    conn.presign(&bucket, &key, seconds).await
}

#[tauri::command]
pub async fn minio_bucket_settings(
    conns: Conns<'_>,
    handle_id: ConnectionHandleId,
    bucket: String,
) -> Result<BucketSettings, AppError> {
    let conn = conns.manager().get_object_store(&handle_id).await?;
    Ok(app::settings(&conn, &bucket).await)
}

// ---------------------------------------------------------------- objects

#[tauri::command]
pub async fn minio_new_folder(
    conns: Conns<'_>,
    state: Slice<'_>,
    handle_id: ConnectionHandleId,
    bucket: String,
    folder: String,
) -> Result<(), AppError> {
    let conn = writable(&conns, &handle_id, "create a folder").await?;
    if !folder.ends_with('/') {
        return Err(AppError::Invalid("a folder's name ends in a slash".into()));
    }
    conn.put_folder(&bucket, &folder).await?;
    state.totals.wrote(&handle_id.0, &bucket);
    Ok(())
}

#[tauri::command]
pub async fn minio_relocate(
    conns: Conns<'_>,
    state: Slice<'_>,
    handle_id: ConnectionHandleId,
    bucket: String,
    from: String,
    to: String,
    keep: bool,
) -> Result<(), AppError> {
    let conn = writable(&conns, &handle_id, "rename objects").await?;
    let done = app::relocate(&conn, &bucket, &from, &to, keep).await;
    // A copy may have landed even when the delete after it failed.
    state.totals.wrote(&handle_id.0, &bucket);
    done
}

#[tauri::command]
pub async fn minio_delete(
    conns: Conns<'_>,
    state: Slice<'_>,
    handle_id: ConnectionHandleId,
    bucket: String,
    keys: Vec<String>,
) -> Result<Deleted, AppError> {
    let conn = writable(&conns, &handle_id, "delete objects").await?;
    let done = app::delete_keys(&conn, &bucket, keys).await;
    state.totals.wrote(&handle_id.0, &bucket);
    done
}

#[tauri::command]
pub async fn minio_delete_folder(
    conns: Conns<'_>,
    state: Slice<'_>,
    handle_id: ConnectionHandleId,
    bucket: String,
    folder: String,
    run_id: String,
    on_progress: Channel<u64>,
) -> Result<Deleted, AppError> {
    let conn = writable(&conns, &handle_id, "delete objects").await?;
    let run = state.flag(run_id);
    let done = app::delete_folder(
        &conn,
        &bucket,
        &folder,
        Run {
            cancel: &run.flag,
            report: &send(on_progress),
        },
    )
    .await;
    state.totals.wrote(&handle_id.0, &bucket);
    done
}

#[tauri::command]
pub async fn minio_undelete(
    conns: Conns<'_>,
    state: Slice<'_>,
    handle_id: ConnectionHandleId,
    bucket: String,
    key: String,
) -> Result<(), AppError> {
    let conn = writable(&conns, &handle_id, "bring objects back").await?;
    let done = app::undelete(&conn, &bucket, &key).await;
    state.totals.wrote(&handle_id.0, &bucket);
    done
}

/// Copy an earlier version on top as the current one. Nothing is lost.
#[tauri::command]
pub async fn minio_make_current(
    conns: Conns<'_>,
    state: Slice<'_>,
    handle_id: ConnectionHandleId,
    bucket: String,
    key: String,
    version: String,
) -> Result<(), AppError> {
    let conn = writable(&conns, &handle_id, "restore versions").await?;
    let from = ObjectRef {
        key: key.clone(),
        version: Some(version),
    };
    conn.copy(&bucket, &from, &key).await?;
    state.totals.wrote(&handle_id.0, &bucket);
    Ok(())
}

#[tauri::command]
pub async fn minio_remove_version(
    conns: Conns<'_>,
    state: Slice<'_>,
    handle_id: ConnectionHandleId,
    bucket: String,
    key: String,
    version: String,
) -> Result<(), AppError> {
    let conn = writable(&conns, &handle_id, "remove versions").await?;
    let object = ObjectRef {
        key,
        version: Some(version),
    };
    conn.delete(&bucket, &object).await?;
    state.totals.wrote(&handle_id.0, &bucket);
    Ok(())
}

#[tauri::command]
pub async fn minio_set_metadata(
    conns: Conns<'_>,
    state: Slice<'_>,
    handle_id: ConnectionHandleId,
    bucket: String,
    key: String,
    metadata: BTreeMap<String, String>,
) -> Result<(), AppError> {
    let conn = writable(&conns, &handle_id, "change metadata").await?;
    conn.set_metadata(&bucket, &key, &metadata).await?;
    state.totals.wrote(&handle_id.0, &bucket);
    Ok(())
}

#[tauri::command]
pub async fn minio_set_class(
    conns: Conns<'_>,
    state: Slice<'_>,
    handle_id: ConnectionHandleId,
    bucket: String,
    key: String,
    class: String,
) -> Result<(), AppError> {
    let conn = writable(&conns, &handle_id, "change storage classes").await?;
    app::set_class(&conn, &bucket, &key, &class).await?;
    state.totals.wrote(&handle_id.0, &bucket);
    Ok(())
}

/// Ask for a readable copy of an archived object.
#[tauri::command]
pub async fn minio_restore(
    conns: Conns<'_>,
    handle_id: ConnectionHandleId,
    bucket: String,
    key: String,
    days: u32,
    speed: RestoreSpeed,
) -> Result<(), AppError> {
    let conn = writable(&conns, &handle_id, "restore objects").await?;
    app::restore(&conn, &bucket, &key, days, speed).await
}

#[tauri::command]
pub async fn minio_set_public_block(
    conns: Conns<'_>,
    handle_id: ConnectionHandleId,
    bucket: String,
    on: bool,
) -> Result<(), AppError> {
    let conn = writable(&conns, &handle_id, "change who can read a bucket").await?;
    conn.set_public_block(&bucket, on).await
}

#[tauri::command]
pub async fn minio_set_tags(
    conns: Conns<'_>,
    handle_id: ConnectionHandleId,
    bucket: String,
    key: String,
    tags: BTreeMap<String, String>,
) -> Result<(), AppError> {
    let conn = writable(&conns, &handle_id, "change tags").await?;
    conn.set_tags(&bucket, &key, &tags).await
}

// ---------------------------------------------------------------- buckets

/// Returns why the size limit could not be set, when only that failed.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn minio_create_bucket(
    conns: Conns<'_>,
    handle_id: ConnectionHandleId,
    name: String,
    versioning: bool,
    lock: bool,
    limit: Option<u64>,
    place: Option<String>,
) -> Result<Option<String>, AppError> {
    let conn = writable(&conns, &handle_id, "create buckets").await?;
    let bucket = NewBucket {
        name,
        versioning,
        lock,
        place,
    };
    app::create_bucket(&conn, bucket, limit).await
}

/// Empty a bucket, and with `remove` delete it too.
#[tauri::command]
pub async fn minio_empty_bucket(
    conns: Conns<'_>,
    state: Slice<'_>,
    handle_id: ConnectionHandleId,
    bucket: String,
    remove: bool,
    run_id: String,
    on_progress: Channel<u64>,
) -> Result<Deleted, AppError> {
    let conn = writable(&conns, &handle_id, "empty buckets").await?;
    let flag = state.flag(run_id);
    let report = send(on_progress);
    let run = Run {
        cancel: &flag.flag,
        report: &report,
    };
    let done = if remove {
        app::delete_bucket(&conn, &bucket, run).await
    } else {
        app::empty_bucket(&conn, &bucket, run).await
    };
    state.totals.wrote(&handle_id.0, &bucket);
    done
}

#[tauri::command]
pub async fn minio_set_public(
    conns: Conns<'_>,
    handle_id: ConnectionHandleId,
    bucket: String,
    public: bool,
    replace: bool,
) -> Result<(), AppError> {
    let conn = writable(&conns, &handle_id, "change who can read a bucket").await?;
    app::set_public(&conn, &bucket, public, replace).await
}

#[tauri::command]
pub async fn minio_set_versioning(
    conns: Conns<'_>,
    handle_id: ConnectionHandleId,
    bucket: String,
    on: bool,
) -> Result<(), AppError> {
    let conn = writable(&conns, &handle_id, "change versioning").await?;
    app::set_versioning(&conn, &bucket, on).await
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn minio_add_rule(
    conns: Conns<'_>,
    handle_id: ConnectionHandleId,
    bucket: String,
    kind: RuleKind,
    days: u32,
    prefix: String,
    class: Option<String>,
) -> Result<(), AppError> {
    let conn = writable(&conns, &handle_id, "change clean-up rules").await?;
    app::add_rule(&conn, &bucket, kind, days, &prefix, class.as_deref()).await
}

#[tauri::command]
pub async fn minio_remove_rule(
    conns: Conns<'_>,
    handle_id: ConnectionHandleId,
    bucket: String,
    id: String,
) -> Result<(), AppError> {
    let conn = writable(&conns, &handle_id, "change clean-up rules").await?;
    conn.remove_rule(&bucket, &id).await
}

#[tauri::command]
pub async fn minio_set_bucket_tags(
    conns: Conns<'_>,
    handle_id: ConnectionHandleId,
    bucket: String,
    tags: BTreeMap<String, String>,
) -> Result<(), AppError> {
    let conn = writable(&conns, &handle_id, "change bucket tags").await?;
    conn.set_bucket_tags(&bucket, &tags).await
}

#[tauri::command]
pub async fn minio_set_quota(
    conns: Conns<'_>,
    handle_id: ConnectionHandleId,
    bucket: String,
    limit: Option<u64>,
) -> Result<(), AppError> {
    let conn = writable(&conns, &handle_id, "change size limits").await?;
    conn.set_quota(&bucket, limit).await
}

/// Clear one unfinished upload, or all of them. Returns how many.
#[tauri::command]
pub async fn minio_clear_uploads(
    conns: Conns<'_>,
    state: Slice<'_>,
    handle_id: ConnectionHandleId,
    bucket: String,
    id: Option<String>,
) -> Result<u32, AppError> {
    let conn = writable(&conns, &handle_id, "clear unfinished uploads").await?;
    let running = state.transfers.running_uploads();
    app::clear_uploads(&conn, &bucket, &running, id.as_deref()).await
}

// ---------------------------------------------------------------- transfers

/// The files behind chosen or dropped paths; folders are walked.
#[tauri::command]
pub async fn minio_local_files(paths: Vec<String>) -> Result<Vec<LocalFile>, AppError> {
    tokio::task::spawn_blocking(move || transfers::local_files(&paths))
        .await
        .map_err(|_| AppError::Io("the files could not be read".into()))?
}

#[tauri::command]
pub async fn minio_upload(
    conns: Conns<'_>,
    state: Slice<'_>,
    handle_id: ConnectionHandleId,
    bucket: String,
    folder: String,
    files: Vec<LocalFile>,
) -> Result<(), AppError> {
    let conn = writable(&conns, &handle_id, "upload files").await?;
    state
        .transfers
        .upload(&conn, &handle_id.0, &bucket, &folder, files)
}

#[tauri::command]
pub async fn minio_download(
    conns: Conns<'_>,
    state: Slice<'_>,
    handle_id: ConnectionHandleId,
    bucket: String,
    objects: Vec<WantedObject>,
    to: Destination,
) -> Result<(), AppError> {
    let conn = conns.manager().get_object_store(&handle_id).await?;
    state
        .transfers
        .download(&conn, &handle_id.0, &bucket, objects, &to)
}

/// Stream the transfer list. Resolves when a newer watcher takes over or the
/// workspace closes.
#[tauri::command]
pub async fn minio_transfers_watch(
    state: Slice<'_>,
    handle_id: ConnectionHandleId,
    on_change: Channel<Vec<TransferView>>,
) -> Result<(), AppError> {
    let transfers = state.transfers.clone();
    transfers
        .watch(&handle_id.0, |list| on_change.send(list).is_ok())
        .await;
    Ok(())
}

#[tauri::command]
pub async fn minio_transfer_pause(
    state: Slice<'_>,
    handle_id: ConnectionHandleId,
    id: String,
) -> Result<(), AppError> {
    state.transfers.pause(&handle_id.0, &id)
}

#[tauri::command]
pub async fn minio_transfer_resume(
    state: Slice<'_>,
    handle_id: ConnectionHandleId,
    id: String,
) -> Result<(), AppError> {
    state.transfers.resume(&handle_id.0, &id)
}

#[tauri::command]
pub async fn minio_transfer_cancel(
    state: Slice<'_>,
    handle_id: ConnectionHandleId,
    id: String,
) -> Result<(), AppError> {
    state.transfers.cancel(&handle_id.0, &id).await
}

#[tauri::command]
pub async fn minio_transfers_clear(
    state: Slice<'_>,
    handle_id: ConnectionHandleId,
) -> Result<(), AppError> {
    state.transfers.clear_finished(&handle_id.0);
    Ok(())
}

/// Cancel every transfer and forget the workspace's counts. Called before its
/// connection closes.
#[tauri::command]
pub async fn minio_transfers_stop(
    state: Slice<'_>,
    handle_id: ConnectionHandleId,
) -> Result<(), AppError> {
    state.transfers.stop_all(&handle_id.0).await;
    state.totals.forget(&handle_id.0);
    Ok(())
}
