//! File adapters for agent access. Two files in the app's config directory,
//! shared by the app and by the MCP server process:
//!
//! - `agent_access.json` — the level per connection.
//! - `agent_activity.jsonl` — the activity log, one entry per line.
//!
//! Neither holds a credential. The log holds result samples **as sent** to the
//! agent, i.e. already masked.

use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::shared::error::AppError;

use super::domain::{valid_pending_id, ActivityEntry, Answer, Level, PendingChange};
use super::ports::{ActivityLog, LevelStore, PendingStore};

/// On-disk shape of `agent_access.json`. A struct rather than a bare map so
/// more per-connection state can join it without a format break.
#[derive(Debug, Default, Serialize, Deserialize)]
struct LevelsFile {
    #[serde(default)]
    levels: HashMap<String, Level>,
}

/// Levels as pretty-printed JSON.
///
/// - Missing file → no levels, so every connection is `Off`.
/// - Unreadable file → **also no levels**, with a line on stderr. Failing
///   closed is the point: a corrupt file must never be read as "shared".
/// - Saves are atomic (temp file, then rename).
pub struct JsonFileLevelStore {
    path: PathBuf,
    write_lock: Mutex<()>,
}

impl JsonFileLevelStore {
    pub fn new(path: PathBuf) -> Self {
        Self {
            path,
            write_lock: Mutex::new(()),
        }
    }

    fn read(&self) -> Result<LevelsFile, AppError> {
        let contents = match fs::read_to_string(&self.path) {
            Ok(contents) => contents,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                return Ok(LevelsFile::default());
            }
            Err(err) => return Err(err.into()),
        };
        match serde_json::from_str(&contents) {
            Ok(file) => Ok(file),
            Err(err) => {
                eprintln!(
                    "agent access: {} is unreadable ({err}); treating every connection as Off",
                    self.path.display()
                );
                Ok(LevelsFile::default())
            }
        }
    }
}

impl LevelStore for JsonFileLevelStore {
    fn all(&self) -> Result<HashMap<String, Level>, AppError> {
        Ok(self.read()?.levels)
    }

    fn set(&self, connection_id: &str, level: Level) -> Result<(), AppError> {
        let _guard = self.write_lock.lock().map_err(|_| {
            AppError::Io("the agent access file is locked by a failed write".into())
        })?;
        let mut file = self.read()?;
        if level == Level::Off {
            file.levels.remove(connection_id);
        } else {
            file.levels.insert(connection_id.to_string(), level);
        }
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent)?;
        }
        let tmp = self.path.with_extension("json.tmp");
        fs::write(&tmp, serde_json::to_string_pretty(&file)?)?;
        fs::rename(&tmp, &self.path)?;
        Ok(())
    }
}

/// The activity log as JSON Lines.
///
/// Appends open the file in append mode and write one whole line, so the app
/// and the MCP server can both hold it without a lock between them. A line
/// that does not parse (a torn write, a newer build's entry) is skipped on
/// read rather than failing the whole log.
pub struct JsonlActivityLog {
    path: PathBuf,
    write_lock: Mutex<()>,
}

impl JsonlActivityLog {
    pub fn new(path: PathBuf) -> Self {
        Self {
            path,
            write_lock: Mutex::new(()),
        }
    }

    fn lock(&self) -> Result<std::sync::MutexGuard<'_, ()>, AppError> {
        self.write_lock
            .lock()
            .map_err(|_| AppError::Io("the agent activity log is locked by a failed write".into()))
    }

    /// Entries in file order (oldest first).
    fn read(&self) -> Result<Vec<ActivityEntry>, AppError> {
        let contents = match fs::read_to_string(&self.path) {
            Ok(contents) => contents,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(err) => return Err(err.into()),
        };
        Ok(contents
            .lines()
            .filter_map(|line| serde_json::from_str::<ActivityEntry>(line).ok())
            .collect())
    }

    fn rewrite(&self, entries: &[ActivityEntry]) -> Result<(), AppError> {
        let mut out = String::new();
        for entry in entries {
            out.push_str(&serde_json::to_string(entry)?);
            out.push('\n');
        }
        let tmp = self.path.with_extension("jsonl.tmp");
        fs::write(&tmp, out)?;
        fs::rename(&tmp, &self.path)?;
        Ok(())
    }
}

impl ActivityLog for JsonlActivityLog {
    fn append(&self, entry: &ActivityEntry) -> Result<(), AppError> {
        let _guard = self.lock()?;
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent)?;
        }
        let mut line = serde_json::to_string(entry)?;
        line.push('\n');
        let mut file = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.path)?;
        file.write_all(line.as_bytes())?;
        Ok(())
    }

    fn list(&self) -> Result<Vec<ActivityEntry>, AppError> {
        let mut entries = self.read()?;
        entries.reverse();
        Ok(entries)
    }

    fn clear(&self, connection_id: Option<&str>) -> Result<(), AppError> {
        let _guard = self.lock()?;
        let kept: Vec<ActivityEntry> = match connection_id {
            None => Vec::new(),
            Some(id) => self
                .read()?
                .into_iter()
                .filter(|e| e.connection_id.as_deref() != Some(id))
                .collect(),
        };
        self.rewrite(&kept)
    }

    fn prune(&self, now_ms: u64, keep_days: u32, keep_entries: u32) -> Result<(), AppError> {
        let _guard = self.lock()?;
        let entries = self.read()?;
        let cutoff = now_ms.saturating_sub(u64::from(keep_days) * 24 * 60 * 60 * 1000);
        // Walk newest first so "the newest N per connection" is a running count.
        let mut seen: HashMap<Option<String>, u32> = HashMap::new();
        let mut kept: Vec<ActivityEntry> = entries
            .iter()
            .rev()
            .filter(|e| e.at >= cutoff)
            .filter(|e| {
                let count = seen.entry(e.connection_id.clone()).or_insert(0);
                *count += 1;
                *count <= keep_entries
            })
            .cloned()
            .collect();
        if kept.len() == entries.len() {
            return Ok(());
        }
        kept.reverse();
        self.rewrite(&kept)
    }
}

/// How long a request (or the app) may go without a sign of life before it
/// counts as gone. The server beats about twice a second, the app every few.
pub const STALE_AFTER: Duration = Duration::from_secs(12);

const REQUEST_SUFFIX: &str = ".request.json";
const ANSWER_SUFFIX: &str = ".answer.json";
const APP_BEAT: &str = "app.alive";

/// Pending changes as files in one directory (`agent_pending/`):
///
/// - `<id>.request.json` — written once by the server; its modified time is
///   the server's sign of life for that request.
/// - `<id>.answer.json` — written once by the app.
/// - `app.alive` — touched by the running app.
///
/// One file per request and one writer per file, so the two processes never
/// rewrite each other's data. Writes are atomic (temp file, then rename).
pub struct DirPendingStore {
    dir: PathBuf,
}

impl DirPendingStore {
    pub fn new(dir: PathBuf) -> Self {
        Self { dir }
    }

    fn request_path(&self, id: &str) -> PathBuf {
        self.dir.join(format!("{id}{REQUEST_SUFFIX}"))
    }

    fn answer_path(&self, id: &str) -> PathBuf {
        self.dir.join(format!("{id}{ANSWER_SUFFIX}"))
    }

    fn write_atomic(&self, path: &std::path::Path, contents: &str) -> Result<(), AppError> {
        fs::create_dir_all(&self.dir)?;
        let tmp = path.with_extension("tmp");
        fs::write(&tmp, contents)?;
        fs::rename(&tmp, path)?;
        Ok(())
    }

    fn read_request(&self, id: &str) -> Option<PendingChange> {
        let text = fs::read_to_string(self.request_path(id)).ok()?;
        let mut request: PendingChange = serde_json::from_str(&text).ok()?;
        // The file name is the id; what the file claims inside is ignored.
        request.id = id.to_string();
        Some(request)
    }
}

/// Whether `path` was modified within [`STALE_AFTER`].
fn fresh(path: &std::path::Path) -> bool {
    fs::metadata(path)
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|at| at.elapsed().ok())
        // A modified time in the future (a clock step) reads as fresh.
        .is_none_or(|age| age <= STALE_AFTER)
        && path.exists()
}

/// Set a file's modified time to now, creating it when `create` is set.
fn touch(path: &std::path::Path, create: bool) {
    let file = fs::OpenOptions::new()
        .write(true)
        .create(create)
        .truncate(false)
        .open(path);
    if let Ok(file) = file {
        let _ = file.set_modified(std::time::SystemTime::now());
    }
}

impl PendingStore for DirPendingStore {
    fn submit(&self, request: &PendingChange) -> Result<(), AppError> {
        if !valid_pending_id(&request.id) {
            return Err(AppError::Invalid("not a valid request id".into()));
        }
        let text =
            serde_json::to_string_pretty(request).map_err(|err| AppError::Io(err.to_string()))?;
        self.write_atomic(&self.request_path(&request.id), &text)
    }

    fn beat(&self, id: &str) {
        if valid_pending_id(id) {
            touch(&self.request_path(id), false);
        }
    }

    fn answer_of(&self, id: &str) -> Option<Answer> {
        if !valid_pending_id(id) {
            return None;
        }
        let text = fs::read_to_string(self.answer_path(id)).ok()?;
        serde_json::from_str(&text).ok()
    }

    fn withdraw(&self, id: &str) {
        if valid_pending_id(id) {
            let _ = fs::remove_file(self.request_path(id));
            let _ = fs::remove_file(self.answer_path(id));
        }
    }

    fn app_alive(&self) -> bool {
        fresh(&self.dir.join(APP_BEAT))
    }

    fn list(&self) -> Vec<PendingChange> {
        let Ok(dir) = fs::read_dir(&self.dir) else {
            return Vec::new();
        };
        let names: Vec<String> = dir
            .filter_map(|entry| entry.ok()?.file_name().into_string().ok())
            .collect();
        let mut waiting = Vec::new();
        for name in &names {
            if let Some(id) = name.strip_suffix(REQUEST_SUFFIX) {
                if !valid_pending_id(id) {
                    continue;
                }
                if !fresh(&self.request_path(id)) {
                    // Its server stopped waiting: nobody is there to be told.
                    self.withdraw(id);
                } else if !self.answer_path(id).exists() {
                    waiting.extend(self.read_request(id));
                }
            } else if let Some(id) = name.strip_suffix(ANSWER_SUFFIX) {
                // An answer whose request was withdrawn while it was written.
                if valid_pending_id(id) && !self.request_path(id).exists() {
                    let _ = fs::remove_file(self.answer_path(id));
                }
            }
        }
        waiting.sort_by(|a, b| a.at.cmp(&b.at).then_with(|| a.id.cmp(&b.id)));
        waiting
    }

    fn get(&self, id: &str) -> Option<PendingChange> {
        if !valid_pending_id(id) || !fresh(&self.request_path(id)) || self.answer_path(id).exists()
        {
            return None;
        }
        self.read_request(id)
    }

    fn answer(&self, id: &str, answer: &Answer) -> Result<(), AppError> {
        if !valid_pending_id(id) {
            return Err(AppError::Invalid("not a valid request id".into()));
        }
        let text = serde_json::to_string(answer).map_err(|err| AppError::Io(err.to_string()))?;
        self.write_atomic(&self.answer_path(id), &text)
    }

    fn app_beat(&self) {
        if fs::create_dir_all(&self.dir).is_ok() {
            touch(&self.dir.join(APP_BEAT), true);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::features::agent_access::domain::AnswerKind;
    use crate::features::agent_access::domain::{Outcome, Tool};

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("bt-agent-{}-{name}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).expect("temp dir");
        dir
    }

    fn entry(id: &str, connection: Option<&str>, at: u64) -> ActivityEntry {
        ActivityEntry {
            id: id.into(),
            at,
            connection_id: connection.map(str::to_string),
            agent: "test-agent".into(),
            tool: Tool::RunQuery,
            outcome: Outcome::Ok,
            request: Some("SELECT 1".into()),
            schema: None,
            reason: None,
            sent: None,
            names: Vec::new(),
            plan_only: false,
            why: None,
            rows: None,
            elapsed_ms: 3,
        }
    }

    #[test]
    fn a_connection_with_no_entry_has_no_level() {
        let store = JsonFileLevelStore::new(temp("levels-empty").join("agent_access.json"));
        assert!(store.all().expect("read").is_empty());
    }

    #[test]
    fn levels_round_trip_and_off_removes_the_entry() {
        let store = JsonFileLevelStore::new(temp("levels").join("agent_access.json"));
        store.set("a", Level::Read).expect("set");
        store.set("b", Level::Schema).expect("set");
        let all = store.all().expect("read");
        assert_eq!(all.get("a"), Some(&Level::Read));
        assert_eq!(all.get("b"), Some(&Level::Schema));
        store.set("a", Level::Off).expect("set");
        assert!(!store.all().expect("read").contains_key("a"));
    }

    #[test]
    fn an_unreadable_levels_file_shares_nothing() {
        let path = temp("levels-corrupt").join("agent_access.json");
        fs::write(&path, "{ not json").expect("write");
        let store = JsonFileLevelStore::new(path);
        assert!(store.all().expect("read").is_empty());
    }

    #[test]
    fn the_log_lists_newest_first_and_skips_torn_lines() {
        let path = temp("log").join("agent_activity.jsonl");
        let log = JsonlActivityLog::new(path.clone());
        log.append(&entry("1", Some("a"), 10)).expect("append");
        log.append(&entry("2", Some("a"), 20)).expect("append");
        let mut file = fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .expect("open");
        file.write_all(b"{\"id\":\"torn\n").expect("write");
        log.append(&entry("3", None, 30)).expect("append");
        let ids: Vec<String> = log
            .list()
            .expect("list")
            .into_iter()
            .map(|e| e.id)
            .collect();
        assert_eq!(ids, vec!["3", "2", "1"]);
    }

    #[test]
    fn clear_can_target_one_connection() {
        let log = JsonlActivityLog::new(temp("log-clear").join("agent_activity.jsonl"));
        log.append(&entry("1", Some("a"), 10)).expect("append");
        log.append(&entry("2", Some("b"), 20)).expect("append");
        log.clear(Some("a")).expect("clear");
        let ids: Vec<String> = log
            .list()
            .expect("list")
            .into_iter()
            .map(|e| e.id)
            .collect();
        assert_eq!(ids, vec!["2"]);
        log.clear(None).expect("clear");
        assert!(log.list().expect("list").is_empty());
    }

    #[test]
    fn prune_drops_old_entries_and_keeps_the_newest_per_connection() {
        let log = JsonlActivityLog::new(temp("log-prune").join("agent_activity.jsonl"));
        let day = 24 * 60 * 60 * 1000;
        let now = 100 * day;
        log.append(&entry("old", Some("a"), now - 8 * day))
            .expect("append");
        log.append(&entry("a1", Some("a"), now - 3))
            .expect("append");
        log.append(&entry("a2", Some("a"), now - 2))
            .expect("append");
        log.append(&entry("a3", Some("a"), now - 1))
            .expect("append");
        log.append(&entry("b1", Some("b"), now - 1))
            .expect("append");
        log.prune(now, 7, 2).expect("prune");
        let ids: Vec<String> = log
            .list()
            .expect("list")
            .into_iter()
            .map(|e| e.id)
            .collect();
        assert_eq!(ids, vec!["b1", "a3", "a2"]);
    }

    fn change(id: &str, at: u64) -> PendingChange {
        PendingChange {
            id: id.into(),
            at,
            agent: "claude-code".into(),
            connection_id: "c1".into(),
            schema: None,
            sql: "DELETE FROM t WHERE id = 1".into(),
            reason: "cleanup".into(),
        }
    }

    /// Make a file look as if it was last touched long ago.
    fn age(path: &std::path::Path) {
        let old = std::time::SystemTime::now() - STALE_AFTER - Duration::from_secs(5);
        fs::OpenOptions::new()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(old)
            .unwrap();
    }

    #[test]
    fn pending_requests_are_listed_oldest_first_until_answered() {
        let dir = tempfile::tempdir().unwrap();
        let store = DirPendingStore::new(dir.path().join("agent_pending"));
        assert!(store.list().is_empty());
        store.submit(&change("b", 20)).unwrap();
        store.submit(&change("a", 10)).unwrap();
        let ids: Vec<String> = store.list().into_iter().map(|r| r.id).collect();
        assert_eq!(ids, ["a", "b"]);

        let answer = Answer {
            kind: AnswerKind::Approved,
            rows: Some(3),
            message: None,
        };
        assert_eq!(store.answer_of("a"), None);
        store.answer("a", &answer).unwrap();
        assert_eq!(store.answer_of("a"), Some(answer));
        // Answered: no longer shown, and no longer answerable.
        assert_eq!(store.list().len(), 1);
        assert!(store.get("a").is_none());
        assert!(store.get("b").is_some());

        store.withdraw("a");
        assert_eq!(store.answer_of("a"), None);
    }

    #[test]
    fn a_request_whose_server_stopped_waiting_is_dropped() {
        let dir = tempfile::tempdir().unwrap();
        let store = DirPendingStore::new(dir.path().to_path_buf());
        store.submit(&change("gone", 1)).unwrap();
        age(&store.request_path("gone"));
        assert!(store.get("gone").is_none());
        assert!(store.list().is_empty());
        assert!(!store.request_path("gone").exists());

        // A beat keeps one alive.
        store.submit(&change("kept", 2)).unwrap();
        age(&store.request_path("kept"));
        store.beat("kept");
        assert!(store.get("kept").is_some());
    }

    #[test]
    fn the_app_is_alive_only_while_it_beats() {
        let dir = tempfile::tempdir().unwrap();
        let store = DirPendingStore::new(dir.path().join("agent_pending"));
        assert!(!store.app_alive());
        store.app_beat();
        assert!(store.app_alive());
        age(&dir.path().join("agent_pending").join(APP_BEAT));
        assert!(!store.app_alive());
    }

    #[test]
    fn an_id_that_is_not_a_plain_name_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let store = DirPendingStore::new(dir.path().join("agent_pending"));
        assert!(store.submit(&change("../escape", 1)).is_err());
        assert!(store.get("../escape").is_none());
        assert!(store
            .answer(
                "../escape",
                &Answer {
                    kind: AnswerKind::Denied,
                    rows: None,
                    message: None
                }
            )
            .is_err());
        assert!(!dir.path().join("escape.request.json").exists());
    }

    #[test]
    fn the_id_is_the_file_name_not_what_the_file_says() {
        let dir = tempfile::tempdir().unwrap();
        let store = DirPendingStore::new(dir.path().to_path_buf());
        let mut forged = change("real", 1);
        forged.id = "other".into();
        fs::write(
            store.request_path("real"),
            serde_json::to_string(&forged).unwrap(),
        )
        .unwrap();
        assert_eq!(store.list()[0].id, "real");
    }
}
