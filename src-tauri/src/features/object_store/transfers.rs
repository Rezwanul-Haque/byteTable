//! Uploads and downloads.
//!
//! A transfer outlives the command that started it: it runs in its own task, at
//! most [`FILES`] at once, and the renderer watches a snapshot of the list. File
//! bytes go straight between the disk and the server, so memory does not follow
//! file size.
//!
//! - **Upload.** Up to 16 MB in one request; larger in parts, [`PARTS`] at once.
//!   Finished parts are remembered, so pause, a dropped connection and resume
//!   cost at most the parts that were moving.
//! - **Download.** Into `<name>.part`, renamed when complete. Resume asks for
//!   the rest, and refuses if the object changed meanwhile.
//! - **Cancel** clears the parts on the server, or the `.part` file.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

use futures_util::{stream, StreamExt};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::{watch, Semaphore};

use super::application::{Conn, Totals};
use super::domain::{content_type, local_name, part_count, part_size, PART};
use crate::shared::error::AppError;
use crate::shared::object_store::FileSlice;

/// Files moving at once.
const FILES: usize = 3;
/// Parts of one file moving at once.
const PARTS: usize = 4;
/// How often the list is sent while something moves.
const TICK: Duration = Duration::from_millis(250);
/// Times a download picks itself up after a dropped connection.
const PICK_UPS: u32 = 4;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Direction {
    Up,
    Down,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum State {
    Queued,
    Active,
    Paused,
    /// Stopped by an error. What was moved is kept, so it can be resumed.
    Failed,
    Done,
    Cancelled,
}

impl State {
    fn open(self) -> bool {
        !matches!(self, Self::Done | Self::Cancelled)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferView {
    pub id: String,
    pub dir: Direction,
    pub bucket: String,
    pub key: String,
    pub path: String,
    pub size: u64,
    pub done: u64,
    pub state: State,
    pub parts: u32,
    pub parts_done: u32,
    /// Bytes per second, smoothed.
    pub rate: u64,
    pub error: Option<String>,
    /// The key may not write here.
    pub denied: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Wish {
    Run,
    Pause,
    Cancel,
}

struct Live {
    state: State,
    error: Option<String>,
    denied: bool,
    size: u64,
    /// Uploads: the server's id for the parts, and the parts it has.
    upload: Option<String>,
    parts: BTreeMap<i32, String>,
    /// Downloads: which data the `.part` file holds.
    etag: Option<String>,
    rate: f64,
    sample: Option<(Instant, u64)>,
}

struct Transfer {
    id: String,
    handle: String,
    dir: Direction,
    bucket: String,
    key: String,
    path: PathBuf,
    /// Uploads: the file as it was when chosen.
    stamp: Option<SystemTime>,
    conn: Conn,
    wish: watch::Sender<Wish>,
    live: Mutex<Live>,
    /// Bytes of parts still moving, by part.
    moving: Mutex<HashMap<i32, Arc<AtomicU64>>>,
    got: AtomicU64,
}

impl Transfer {
    fn done_bytes(&self, live: &Live) -> u64 {
        if live.state == State::Done {
            return live.size;
        }
        if self.dir == Direction::Down {
            return self.got.load(Ordering::Relaxed);
        }
        let each = part_size(live.size);
        let whole: u64 = live
            .parts
            .keys()
            .map(|n| part_span(live.size, each, *n).1)
            .sum();
        let moving: u64 = self
            .moving
            .lock()
            .unwrap()
            .iter()
            .filter(|(n, _)| !live.parts.contains_key(n))
            .map(|(_, sent)| sent.load(Ordering::Relaxed))
            .sum();
        (whole + moving).min(live.size)
    }

    fn view(&self) -> TransferView {
        let mut live = self.live.lock().unwrap();
        let done = self.done_bytes(&live);
        if live.state == State::Active {
            let now = Instant::now();
            match live.sample {
                Some((at, was)) if now - at >= TICK => {
                    let speed = done.saturating_sub(was) as f64 / (now - at).as_secs_f64();
                    live.rate = if live.rate == 0.0 {
                        speed
                    } else {
                        live.rate * 0.7 + speed * 0.3
                    };
                    live.sample = Some((now, done));
                }
                Some(_) => {}
                None => live.sample = Some((now, done)),
            }
        } else {
            live.sample = None;
            live.rate = 0.0;
        }
        TransferView {
            id: self.id.clone(),
            dir: self.dir,
            bucket: self.bucket.clone(),
            key: self.key.clone(),
            path: self.path.display().to_string(),
            size: live.size,
            done,
            state: live.state,
            parts: match self.dir {
                Direction::Up => part_count(live.size),
                Direction::Down => 1,
            },
            parts_done: live.parts.len() as u32,
            rate: live.rate as u64,
            error: live.error.clone(),
            denied: live.denied,
        }
    }

    fn set(&self, state: State, error: Option<&AppError>) {
        let mut live = self.live.lock().unwrap();
        live.state = state;
        live.error = error.map(ToString::to_string);
        live.denied = matches!(error, Some(AppError::Unsupported(_)));
        self.moving.lock().unwrap().clear();
    }

    fn state(&self) -> State {
        self.live.lock().unwrap().state
    }

    fn part_file(&self) -> PathBuf {
        let mut name = self.path.clone().into_os_string();
        name.push(".part");
        name.into()
    }
}

/// Part `n` (from 1) as `(offset, length)`.
fn part_span(size: u64, each: u64, n: i32) -> (u64, u64) {
    let start = (n as u64 - 1) * each;
    (start, each.min(size.saturating_sub(start)))
}

/// A local file chosen for upload.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalFile {
    pub path: String,
    /// Its name under the destination folder; a dropped folder keeps its own.
    pub name: String,
    pub size: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WantedObject {
    pub key: String,
    pub size: u64,
}

/// Where downloads go.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Destination {
    /// One object, saved as exactly this file.
    File(String),
    /// A folder; names that are taken get a number.
    Folder(String),
}

struct Inner {
    list: Mutex<Vec<Arc<Transfer>>>,
    slots: Arc<Semaphore>,
    /// Bumped on every change, to wake the watchers.
    changed: watch::Sender<u64>,
    /// Which watcher of a handle is current; an older one stops.
    watchers: Mutex<HashMap<String, u64>>,
    totals: Arc<Totals>,
}

#[derive(Clone)]
pub struct Transfers(Arc<Inner>);

impl Transfers {
    pub fn new(totals: Arc<Totals>) -> Self {
        Self(Arc::new(Inner {
            list: Mutex::default(),
            slots: Arc::new(Semaphore::new(FILES)),
            changed: watch::channel(0).0,
            watchers: Mutex::default(),
            totals,
        }))
    }

    fn poke(&self) {
        self.0.changed.send_modify(|n| *n += 1);
    }

    fn of(&self, handle: &str) -> Vec<Arc<Transfer>> {
        let list = self.0.list.lock().unwrap();
        list.iter()
            .filter(|t| t.handle == handle)
            .cloned()
            .collect()
    }

    fn find(&self, handle: &str, id: &str) -> Result<Arc<Transfer>, AppError> {
        self.of(handle)
            .into_iter()
            .find(|t| t.id == id)
            .ok_or_else(|| AppError::NotFound("this transfer".into()))
    }

    pub fn views(&self, handle: &str) -> Vec<TransferView> {
        self.of(handle).iter().rev().map(|t| t.view()).collect()
    }

    /// Ids of the uploads this app is making, so they are never offered for
    /// clearing as abandoned.
    pub fn running_uploads(&self) -> Vec<String> {
        let list = self.0.list.lock().unwrap();
        list.iter()
            .filter_map(|t| {
                let live = t.live.lock().unwrap();
                live.state.open().then(|| live.upload.clone()).flatten()
            })
            .collect()
    }

    fn add(&self, transfer: Transfer) {
        let t = Arc::new(transfer);
        self.0.list.lock().unwrap().push(Arc::clone(&t));
        self.start(t);
    }

    pub fn upload(
        &self,
        conn: &Conn,
        handle: &str,
        bucket: &str,
        folder: &str,
        files: Vec<LocalFile>,
    ) -> Result<(), AppError> {
        // Look at every file before starting any.
        let mut checked = Vec::new();
        for f in files {
            let meta = std::fs::metadata(&f.path)
                .map_err(|e| AppError::Io(format!("'{}' could not be read ({e})", f.path)))?;
            if !meta.is_file() {
                return Err(AppError::Invalid(format!("'{}' is not a file", f.path)));
            }
            checked.push((f, meta));
        }
        for (f, meta) in checked {
            self.add(Transfer {
                id: uuid::Uuid::new_v4().to_string(),
                handle: handle.to_string(),
                dir: Direction::Up,
                bucket: bucket.to_string(),
                key: format!("{folder}{}", f.name),
                path: f.path.into(),
                stamp: meta.modified().ok(),
                conn: Arc::clone(conn),
                wish: watch::channel(Wish::Run).0,
                live: Mutex::new(Live::new(meta.len())),
                moving: Mutex::default(),
                got: AtomicU64::new(0),
            });
        }
        Ok(())
    }

    pub fn download(
        &self,
        conn: &Conn,
        handle: &str,
        bucket: &str,
        objects: Vec<WantedObject>,
        to: &Destination,
    ) -> Result<(), AppError> {
        if matches!(to, Destination::File(_)) && objects.len() != 1 {
            return Err(AppError::Invalid(
                "several objects need a folder to go to".into(),
            ));
        }
        for o in objects {
            let path = match to {
                Destination::File(p) => PathBuf::from(p),
                Destination::Folder(d) => self.free_name(Path::new(d), &local_name(&o.key)),
            };
            self.add(Transfer {
                id: uuid::Uuid::new_v4().to_string(),
                handle: handle.to_string(),
                dir: Direction::Down,
                bucket: bucket.to_string(),
                key: o.key,
                path,
                stamp: None,
                conn: Arc::clone(conn),
                wish: watch::channel(Wish::Run).0,
                live: Mutex::new(Live::new(o.size)),
                moving: Mutex::default(),
                got: AtomicU64::new(0),
            });
        }
        Ok(())
    }

    /// `name`, or `name (2)` when it is taken on disk or by another download.
    fn free_name(&self, dir: &Path, name: &str) -> PathBuf {
        let list = self.0.list.lock().unwrap();
        let taken = |p: &Path| {
            p.exists()
                || list
                    .iter()
                    .any(|t| t.dir == Direction::Down && t.path == p && t.state().open())
        };
        let (stem, ext) = match name.rsplit_once('.') {
            Some((s, e)) if !s.is_empty() => (s, format!(".{e}")),
            _ => (name, String::new()),
        };
        let mut path = dir.join(name);
        let mut n = 2;
        while taken(&path) {
            path = dir.join(format!("{stem} ({n}){ext}"));
            n += 1;
        }
        path
    }

    fn start(&self, t: Arc<Transfer>) {
        let me = self.clone();
        t.set(State::Queued, None);
        self.poke();
        tokio::spawn(async move { me.run(t).await });
    }

    pub fn pause(&self, handle: &str, id: &str) -> Result<(), AppError> {
        let t = self.find(handle, id)?;
        if matches!(t.state(), State::Queued | State::Active) {
            t.wish.send_replace(Wish::Pause);
        }
        Ok(())
    }

    pub fn resume(&self, handle: &str, id: &str) -> Result<(), AppError> {
        let t = self.find(handle, id)?;
        if matches!(t.state(), State::Paused | State::Failed) {
            t.wish.send_replace(Wish::Run);
            self.start(t);
        }
        Ok(())
    }

    pub async fn cancel(&self, handle: &str, id: &str) -> Result<(), AppError> {
        let t = self.find(handle, id)?;
        self.cancel_one(&t).await;
        Ok(())
    }

    async fn cancel_one(&self, t: &Arc<Transfer>) {
        t.wish.send_replace(Wish::Cancel);
        // Nothing is running to notice, so clean up here.
        if matches!(t.state(), State::Paused | State::Failed) {
            self.clean_up(t).await;
        }
    }

    /// Cancel everything a connection has, and wait until it is cleaned up.
    pub async fn stop_all(&self, handle: &str) {
        let mine = self.of(handle);
        for t in mine.iter().filter(|t| t.state().open()) {
            self.cancel_one(t).await;
        }
        let deadline = Instant::now() + Duration::from_secs(10);
        while mine.iter().any(|t| t.state().open()) && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        self.0.list.lock().unwrap().retain(|t| t.handle != handle);
        self.0.watchers.lock().unwrap().remove(handle);
        self.poke();
    }

    pub fn clear_finished(&self, handle: &str) {
        let mut list = self.0.list.lock().unwrap();
        list.retain(|t| t.handle != handle || t.state().open());
        drop(list);
        self.poke();
    }

    /// Send the list whenever it changes, at most four times a second, until
    /// `send` fails or a newer watcher of the same handle takes over.
    pub async fn watch(&self, handle: &str, send: impl Fn(Vec<TransferView>) -> bool) {
        let turn = {
            let mut w = self.0.watchers.lock().unwrap();
            let n = w.entry(handle.to_string()).or_default();
            *n += 1;
            *n
        };
        let mut changed = self.0.changed.subscribe();
        let mut last: Option<Vec<TransferView>> = None;
        loop {
            if self.0.watchers.lock().unwrap().get(handle) != Some(&turn) {
                return;
            }
            changed.mark_unchanged();
            let now = self.views(handle);
            let moving = now.iter().any(|t| t.state == State::Active);
            if last.as_ref() != Some(&now) {
                if !send(now.clone()) {
                    return;
                }
                last = Some(now);
            }
            if moving {
                tokio::time::sleep(TICK).await;
            } else if changed.changed().await.is_err() {
                return;
            }
        }
    }

    async fn run(&self, t: Arc<Transfer>) {
        let mut wish = t.wish.subscribe();
        let slot = tokio::select! {
            biased;
            _ = wish.wait_for(|w| *w != Wish::Run) => None,
            slot = Arc::clone(&self.0.slots).acquire_owned() => slot.ok(),
        };
        let result = if slot.is_some() {
            t.set(State::Active, None);
            self.poke();
            match t.dir {
                Direction::Up => upload(&t, &mut wish).await,
                Direction::Down => download(&t, &mut wish).await,
            }
        } else {
            Ok(false)
        };
        drop(slot);
        match result {
            Ok(true) => {
                t.set(State::Done, None);
                if t.dir == Direction::Up {
                    self.0.totals.wrote(&t.handle, &t.bucket);
                }
            }
            Ok(false) => t.set(State::Paused, None),
            Err(e) => t.set(State::Failed, Some(&e)),
        }
        // Asked for while the lines above ran, or the reason it stopped.
        if *t.wish.borrow() == Wish::Cancel && t.state().open() {
            self.clean_up(&t).await;
        }
        self.poke();
    }

    async fn clean_up(&self, t: &Transfer) {
        let upload = t.live.lock().unwrap().upload.take();
        if let Some(id) = upload {
            if let Err(e) = t.conn.abort_upload(&t.bucket, &t.key, &id).await {
                // Already gone is what was wanted.
                if !matches!(e, AppError::NotFound(_)) {
                    t.set(State::Cancelled, Some(&e));
                    self.poke();
                    return;
                }
            }
        }
        if t.dir == Direction::Down {
            let _ = tokio::fs::remove_file(t.part_file()).await;
        }
        t.set(State::Cancelled, None);
        self.poke();
    }
}

impl Live {
    fn new(size: u64) -> Self {
        Self {
            state: State::Queued,
            error: None,
            denied: false,
            size,
            upload: None,
            parts: BTreeMap::new(),
            etag: None,
            rate: 0.0,
            sample: None,
        }
    }
}

/// `Ok(true)` when finished, `Ok(false)` when asked to stop.
async fn upload(t: &Transfer, wish: &mut watch::Receiver<Wish>) -> Result<bool, AppError> {
    let (size, started) = {
        let live = t.live.lock().unwrap();
        (live.size, live.upload.clone())
    };
    let meta = tokio::fs::metadata(&t.path)
        .await
        .map_err(|e| AppError::Io(format!("'{}' could not be read ({e})", t.path.display())))?;
    if meta.len() != size || meta.modified().ok() != t.stamp {
        return Err(AppError::Invalid(
            "the file changed since this upload started; cancel it and upload again".into(),
        ));
    }
    let slice = |number: i32, offset, len| {
        let sent = Arc::new(AtomicU64::new(0));
        t.moving.lock().unwrap().insert(number, Arc::clone(&sent));
        FileSlice {
            path: t.path.clone(),
            offset,
            len,
            sent,
        }
    };
    let kind = content_type(&t.key);
    if size <= PART {
        let file = slice(1, 0, size);
        return tokio::select! {
            biased;
            _ = wish.wait_for(|w| *w != Wish::Run) => Ok(false),
            r = t.conn.put_file(&t.bucket, &t.key, kind, &file) => r.map(|()| true),
        };
    }

    // Never dropped half way: an id the server gave and nobody kept would be an
    // unfinished upload left behind.
    let id = match started {
        Some(id) => id,
        None => {
            let id = t.conn.start_upload(&t.bucket, &t.key, kind).await?;
            t.live.lock().unwrap().upload = Some(id.clone());
            id
        }
    };
    let each = part_size(size);
    let missing: Vec<i32> = {
        let live = t.live.lock().unwrap();
        (1..=part_count(size) as i32)
            .filter(|n| !live.parts.contains_key(n))
            .collect()
    };
    let (id_ref, slice) = (&id, &slice);
    let mut parts = stream::iter(missing)
        .map(|n| async move {
            let (offset, len) = part_span(size, each, n);
            let part = slice(n, offset, len);
            let etag = t
                .conn
                .upload_part(&t.bucket, &t.key, id_ref, n, &part)
                .await?;
            Ok::<_, AppError>((n, etag))
        })
        .buffer_unordered(PARTS);
    loop {
        let next = tokio::select! {
            biased;
            _ = wish.wait_for(|w| *w != Wish::Run) => return Ok(false),
            next = parts.next() => next,
        };
        match next {
            None => break,
            Some(Ok((n, etag))) => {
                t.live.lock().unwrap().parts.insert(n, etag);
            }
            Some(Err(e)) => {
                // The parts were cleared by someone else: resume starts over.
                if matches!(e, AppError::NotFound(_)) {
                    let mut live = t.live.lock().unwrap();
                    live.upload = None;
                    live.parts.clear();
                }
                return Err(e);
            }
        }
    }
    let done = t.live.lock().unwrap().parts.clone();
    t.conn
        .complete_upload(&t.bucket, &t.key, &id, &done)
        .await?;
    t.live.lock().unwrap().upload = None;
    Ok(true)
}

async fn download(t: &Transfer, wish: &mut watch::Receiver<Wish>) -> Result<bool, AppError> {
    let part = t.part_file();
    let known = t.live.lock().unwrap().etag.clone();
    if known.is_none() {
        let head = t.conn.head(&t.bucket, &t.key, None).await?;
        {
            let mut live = t.live.lock().unwrap();
            live.size = head.size;
            live.etag = Some(head.etag);
        }
        // Nothing of ours is in a `.part` file found lying here.
        let _ = tokio::fs::remove_file(&part).await;
    }
    let size = t.live.lock().unwrap().size;
    let mut tries = 0;
    loop {
        let before = t.got.load(Ordering::Relaxed);
        let copied = tokio::select! {
            biased;
            _ = wish.wait_for(|w| *w != Wish::Run) => return Ok(false),
            r = fetch(t, &part, size) => r,
        };
        match copied {
            Ok(()) => break,
            // The connection dropped: go on from where it stopped.
            Err(Fetch::Dropped(e)) => {
                if t.got.load(Ordering::Relaxed) > before {
                    tries = 0;
                }
                tries += 1;
                if tries > PICK_UPS {
                    return Err(e);
                }
                tokio::select! {
                    biased;
                    _ = wish.wait_for(|w| *w != Wish::Run) => return Ok(false),
                    _ = tokio::time::sleep(Duration::from_secs(1 << tries.min(4))) => {}
                }
            }
            Err(Fetch::Final(e)) => return Err(e),
        }
    }
    tokio::fs::rename(&part, &t.path)
        .await
        .map_err(|e| AppError::Io(format!("'{}' could not be saved ({e})", t.path.display())))?;
    Ok(true)
}

enum Fetch {
    Dropped(AppError),
    Final(AppError),
}

/// Append what is missing to the `.part` file.
async fn fetch(t: &Transfer, part: &Path, size: u64) -> Result<(), Fetch> {
    let disk = |e: std::io::Error| {
        Fetch::Final(AppError::Io(format!(
            "'{}' could not be written ({e})",
            part.display()
        )))
    };
    let mut file = tokio::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(part)
        .await
        .map_err(disk)?;
    let have = file.metadata().await.map_err(disk)?.len();
    t.got.store(have, Ordering::Relaxed);
    if have >= size {
        return Ok(());
    }
    let etag = t.live.lock().unwrap().etag.clone();
    let mut from = t
        .conn
        .open(&t.bucket, &t.key, have, etag.as_deref())
        .await
        .map_err(Fetch::Final)?
        .body;
    let mut buf = vec![0u8; 128 * 1024];
    loop {
        let n = from.read(&mut buf).await.map_err(|_| {
            Fetch::Dropped(AppError::Database(
                "The connection dropped. What was downloaded is kept; resume to go on.".into(),
            ))
        })?;
        if n == 0 {
            break;
        }
        file.write_all(&buf[..n]).await.map_err(disk)?;
        t.got.fetch_add(n as u64, Ordering::Relaxed);
    }
    file.flush().await.map_err(disk)?;
    if t.got.load(Ordering::Relaxed) < size {
        return Err(Fetch::Dropped(AppError::Database(
            "The server ended the download early. Resume to go on.".into(),
        )));
    }
    Ok(())
}

/// The most files one drop may bring in.
const MOST_FILES: usize = 10_000;

/// Turn chosen or dropped paths into files. A folder is walked, and its files
/// keep their place under it. Links are not followed.
pub fn local_files(paths: &[String]) -> Result<Vec<LocalFile>, AppError> {
    fn walk(path: &Path, name: String, out: &mut Vec<LocalFile>) -> Result<(), AppError> {
        let unread = |e: std::io::Error| {
            AppError::Io(format!("'{}' could not be read ({e})", path.display()))
        };
        let meta = std::fs::symlink_metadata(path).map_err(unread)?;
        if meta.is_dir() {
            let mut inside: Vec<_> = std::fs::read_dir(path)
                .map_err(unread)?
                .collect::<Result<_, _>>()
                .map_err(unread)?;
            inside.sort_by_key(std::fs::DirEntry::file_name);
            for e in inside {
                let leaf = e.file_name().to_string_lossy().into_owned();
                if leaf != ".DS_Store" {
                    walk(&e.path(), format!("{name}/{leaf}"), out)?;
                }
            }
        } else if meta.is_file() {
            if out.len() >= MOST_FILES {
                return Err(AppError::Invalid(format!(
                    "more than {MOST_FILES} files at once"
                )));
            }
            out.push(LocalFile {
                path: path.display().to_string(),
                name,
                size: meta.len(),
            });
        }
        Ok(())
    }
    let mut out = Vec::new();
    for p in paths {
        let path = Path::new(p);
        let name = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .ok_or_else(|| AppError::Invalid(format!("'{p}' has no name")))?;
        walk(path, name, &mut out)?;
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parts_cover_a_file_exactly() {
        let size = 3 * PART + 5;
        let spans: Vec<_> = (1..=part_count(size) as i32)
            .map(|n| part_span(size, part_size(size), n))
            .collect();
        assert_eq!(spans.len(), 4);
        assert_eq!(spans[3], (3 * PART, 5));
        assert_eq!(spans.iter().map(|s| s.1).sum::<u64>(), size);
    }

    #[test]
    fn a_dropped_folder_keeps_its_shape() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("photos");
        std::fs::create_dir_all(root.join("raw")).unwrap();
        std::fs::write(root.join("a.txt"), "1").unwrap();
        std::fs::write(root.join("raw/b.txt"), "22").unwrap();
        std::fs::write(root.join(".DS_Store"), "x").unwrap();
        let files = local_files(&[root.display().to_string()]).unwrap();
        let names: Vec<_> = files.iter().map(|f| (f.name.as_str(), f.size)).collect();
        assert_eq!(names, [("photos/a.txt", 1), ("photos/raw/b.txt", 2)]);
    }

    #[test]
    fn a_download_never_takes_a_name_that_is_there() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.txt"), "").unwrap();
        std::fs::write(dir.path().join("a (2).txt"), "").unwrap();
        let t = Transfers::new(Arc::default());
        assert_eq!(
            t.free_name(dir.path(), "a.txt"),
            dir.path().join("a (3).txt")
        );
        assert_eq!(t.free_name(dir.path(), ".env"), dir.path().join(".env"));
    }
}
