//! Use-cases for the connections slice. Depend on domain + ports + the
//! shared engine abstraction only — no Tauri, no drivers.

use std::collections::HashMap;
use std::future::Future;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tokio::sync::RwLock;

use crate::shared::document::DocumentStoreConnection;
use crate::shared::engine::{
    ConnectSecret, ConnectionParams, Connector, Engine, EngineConnection, EngineInfo,
    OpenConnection, QueryOptions, QueryResult, SchemaInfo, StatementOutcome, TableInfo,
};
use crate::shared::error::AppError;
use crate::shared::keyvalue::KeyValueConnection;

use super::domain::{SavedConnection, UnsupportedConnection};
use super::ports::ConnectionRepository;
use super::secrets::{self as secrets_mod, SecretStore};

// ---------------------------------------------------------------------------
// Connector registry
// ---------------------------------------------------------------------------

/// Maps each [`Engine`] to its [`Connector`] adapter. Built once in the
/// composition root (`lib.rs`); engines without a registered connector get
/// a friendly `Unsupported` error (MySQL/Postgres until M12).
#[derive(Default)]
pub struct ConnectorRegistry {
    connectors: HashMap<Engine, Arc<dyn Connector>>,
}

impl ConnectorRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register(&mut self, engine: Engine, connector: Arc<dyn Connector>) {
        self.connectors.insert(engine, connector);
    }

    /// The connector for an engine, or `Unsupported` with a human message.
    pub fn get(&self, engine: Engine) -> Result<Arc<dyn Connector>, AppError> {
        self.connectors.get(&engine).cloned().ok_or_else(|| {
            AppError::Unsupported(format!(
                "{} connections arrive in a later milestone.",
                engine.display_name()
            ))
        })
    }
}

// ---------------------------------------------------------------------------
// Connection manager (open handles)
// ---------------------------------------------------------------------------

/// Opaque identifier for one open connection. The renderer holds this
/// string; the driver handle never crosses the command boundary.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct ConnectionHandleId(pub String);

/// Holds every open connection, keyed by handle id.
///
/// M13: a connection is now an [`OpenConnection`] — either a SQL
/// [`EngineConnection`] or a key-value [`KeyValueConnection`]. The manager is
/// kind-agnostic for storage and teardown; callers ask for the kind they need
/// via [`Self::get_sql`] / [`Self::get_kv`], which return a §5 error on a kind
/// mismatch so a SQL command can never reach a Redis connection or vice-versa.
///
/// Connections are stored as `Arc` (inside the [`OpenConnection`] arms) so
/// operations clone the handle and drop the lock *before* awaiting driver work
/// — one slow query never blocks opening or querying other connections.
#[derive(Default)]
pub struct ConnectionManager {
    open: RwLock<HashMap<ConnectionHandleId, OpenConnection>>,
    /// Handles opened as a **read-only workspace**. A separate set rather than
    /// a field on [`OpenConnection`] so the mode is a property of the *session*
    /// the user opened, not of the driver connection, and so every existing
    /// `get_*` accessor keeps working untouched: reads never consult it, and
    /// writes go through [`Self::ensure_writable`].
    read_only: RwLock<std::collections::HashSet<ConnectionHandleId>>,
    /// The saved-connection id each handle was opened from, when it was opened
    /// from one. Recorded by the backend at open time so slices that must
    /// decide by the connection's *saved* properties (the assistant's
    /// production lock, M44) look it up here instead of trusting an id the
    /// renderer passes alongside the handle.
    origins: RwLock<HashMap<ConnectionHandleId, String>>,
}

impl ConnectionManager {
    pub fn new() -> Self {
        Self::default()
    }

    /// Store a freshly opened connection (of either kind) and mint its handle.
    pub async fn insert(&self, connection: OpenConnection) -> ConnectionHandleId {
        self.insert_with_mode(connection, false).await
    }

    /// Store a freshly opened connection, recording whether its session is
    /// read-only. Every mutating command refuses a handle inserted with
    /// `read_only` — see [`Self::ensure_writable`].
    pub async fn insert_with_mode(
        &self,
        connection: OpenConnection,
        read_only: bool,
    ) -> ConnectionHandleId {
        let id = ConnectionHandleId(uuid::Uuid::new_v4().to_string());
        self.open.write().await.insert(id.clone(), connection);
        if read_only {
            self.read_only.write().await.insert(id.clone());
        }
        id
    }

    /// Record which saved connection `handle` was opened from.
    pub async fn set_origin(&self, handle: &ConnectionHandleId, saved_id: String) {
        self.origins.write().await.insert(handle.clone(), saved_id);
    }

    /// The saved-connection id `handle` was opened from, or `None` for an
    /// ad-hoc target (an opened SQLite file, a test connection).
    pub async fn origin(&self, handle: &ConnectionHandleId) -> Option<String> {
        self.origins.read().await.get(handle).cloned()
    }

    /// Whether this handle's session was opened read-only.
    pub async fn is_read_only(&self, handle: &ConnectionHandleId) -> bool {
        self.read_only.read().await.contains(handle)
    }

    /// Change an OPEN session's mode (the rail's read-only toggle).
    ///
    /// Unlike the open path — where the saved entry's flag is a floor a
    /// renderer cannot lift — this sets the mode outright in both directions:
    /// it is reached only from an explicit, deliberate user action on a
    /// workspace they are looking at. It is a *session* override and nothing
    /// more: the registry is untouched, so the next connect goes back to what
    /// the connection was saved with.
    ///
    /// Scope note: read-only is a property of a WORKSPACE on the renderer's
    /// side, and a parent and its schema sub-workspaces deliberately share one
    /// handle — so the renderer keeps this set to whatever the *active*
    /// workspace wants, re-pushing it on every switch (see
    /// `useHandleReadOnlySync`). Only the active workspace can issue commands,
    /// so the handle only ever needs to hold one workspace's mode.
    /// A closed handle is a `NotFound` error rather than a silent no-op: the
    /// caller is about to tell the user their workspace is now read-only, and
    /// that must not be a lie.
    pub async fn set_read_only(
        &self,
        handle: &ConnectionHandleId,
        read_only: bool,
    ) -> Result<(), AppError> {
        if !self.open.read().await.contains_key(handle) {
            return Err(not_open(handle));
        }
        let mut guard = self.read_only.write().await;
        if read_only {
            guard.insert(handle.clone());
        } else {
            guard.remove(handle);
        }
        Ok(())
    }

    /// The guard every mutating command calls first: `Ok(())` on a writable
    /// handle, [`AppError::ReadOnly`] on a read-only one. `action` names what
    /// is being refused, so the message reads as a sentence ("…cannot delete
    /// rows").
    ///
    /// Unknown handles pass: "is it writable?" is not the question a closed
    /// handle should answer — the command's own `get_*` call reports the real
    /// problem (`not_open`) a line later, and answering here would mask it.
    pub async fn ensure_writable(
        &self,
        handle: &ConnectionHandleId,
        action: &str,
    ) -> Result<(), AppError> {
        if self.is_read_only(handle).await {
            return Err(crate::shared::readonly::read_only_error(action));
        }
        Ok(())
    }

    /// The SQL connection behind a handle. A handle that is open but holds a
    /// key-value (Redis) connection is a §5 "not available for this engine"
    /// error — SQL commands never reach a Redis connection.
    pub async fn get_sql(
        &self,
        handle: &ConnectionHandleId,
    ) -> Result<Arc<dyn EngineConnection>, AppError> {
        match self.open.read().await.get(handle) {
            Some(OpenConnection::Sql(conn)) => Ok(Arc::clone(conn)),
            Some(OpenConnection::Kv(_))
            | Some(OpenConnection::Document(_))
            | Some(OpenConnection::Mongo(_))
            | Some(OpenConnection::WideColumn(_))
            | Some(OpenConnection::Search(_))
            | Some(OpenConnection::Registry(_))
            | Some(OpenConnection::Object(_))
            | Some(OpenConnection::Index(_)) => Err(kind_mismatch("SQL")),
            None => Err(not_open(handle)),
        }
    }

    /// The key-value connection behind a handle. A handle that is open but
    /// holds a SQL connection is the symmetric §5 error.
    pub async fn get_kv(
        &self,
        handle: &ConnectionHandleId,
    ) -> Result<Arc<dyn KeyValueConnection>, AppError> {
        match self.open.read().await.get(handle) {
            Some(OpenConnection::Kv(conn)) => Ok(Arc::clone(conn)),
            Some(OpenConnection::Sql(_))
            | Some(OpenConnection::Document(_))
            | Some(OpenConnection::Mongo(_))
            | Some(OpenConnection::WideColumn(_))
            | Some(OpenConnection::Search(_))
            | Some(OpenConnection::Registry(_))
            | Some(OpenConnection::Object(_))
            | Some(OpenConnection::Index(_)) => Err(kind_mismatch("key-value")),
            None => Err(not_open(handle)),
        }
    }

    /// The document-store connection behind a handle (M17 DynamoDB). A handle
    /// of any other family is the symmetric §5 error.
    pub async fn get_document(
        &self,
        handle: &ConnectionHandleId,
    ) -> Result<Arc<dyn DocumentStoreConnection>, AppError> {
        match self.open.read().await.get(handle) {
            Some(OpenConnection::Document(conn)) => Ok(Arc::clone(conn)),
            Some(OpenConnection::Sql(_))
            | Some(OpenConnection::Kv(_))
            | Some(OpenConnection::Mongo(_))
            | Some(OpenConnection::WideColumn(_))
            | Some(OpenConnection::Search(_))
            | Some(OpenConnection::Registry(_))
            | Some(OpenConnection::Object(_))
            | Some(OpenConnection::Index(_)) => Err(kind_mismatch("document-store")),
            None => Err(not_open(handle)),
        }
    }

    /// The MongoDB connection behind a handle (M18). A handle of any other
    /// family is the symmetric §5 error.
    pub async fn get_mongo(
        &self,
        handle: &ConnectionHandleId,
    ) -> Result<Arc<dyn crate::shared::mongo::MongoConnection>, AppError> {
        match self.open.read().await.get(handle) {
            Some(OpenConnection::Mongo(conn)) => Ok(Arc::clone(conn)),
            Some(OpenConnection::Sql(_))
            | Some(OpenConnection::Kv(_))
            | Some(OpenConnection::Document(_))
            | Some(OpenConnection::WideColumn(_))
            | Some(OpenConnection::Search(_))
            | Some(OpenConnection::Registry(_))
            | Some(OpenConnection::Object(_))
            | Some(OpenConnection::Index(_)) => Err(kind_mismatch("MongoDB")),
            None => Err(not_open(handle)),
        }
    }

    /// The Cassandra wide-column connection behind a handle (M19). A handle of
    /// any other family is the symmetric §5 error. Unused until the M19 query /
    /// CRUD subtasks add wide-column commands; the accessor lands with the
    /// scaffold so those slices have the kind-checked seam ready.
    #[allow(dead_code)]
    pub async fn get_wide_column(
        &self,
        handle: &ConnectionHandleId,
    ) -> Result<Arc<dyn crate::shared::widecolumn::WideColumnConnection>, AppError> {
        match self.open.read().await.get(handle) {
            Some(OpenConnection::WideColumn(conn)) => Ok(Arc::clone(conn)),
            Some(OpenConnection::Sql(_))
            | Some(OpenConnection::Kv(_))
            | Some(OpenConnection::Document(_))
            | Some(OpenConnection::Mongo(_))
            | Some(OpenConnection::Search(_))
            | Some(OpenConnection::Registry(_))
            | Some(OpenConnection::Object(_))
            | Some(OpenConnection::Index(_)) => Err(kind_mismatch("Cassandra")),
            None => Err(not_open(handle)),
        }
    }

    /// The Typesense search connection behind a handle (M30). A handle of any
    /// other family is the symmetric §5 error.
    pub async fn get_search(
        &self,
        handle: &ConnectionHandleId,
    ) -> Result<Arc<dyn crate::shared::search::SearchConnection>, AppError> {
        match self.open.read().await.get(handle) {
            Some(OpenConnection::Search(conn)) => Ok(Arc::clone(conn)),
            Some(OpenConnection::Sql(_))
            | Some(OpenConnection::Kv(_))
            | Some(OpenConnection::Document(_))
            | Some(OpenConnection::Mongo(_))
            | Some(OpenConnection::WideColumn(_))
            | Some(OpenConnection::Registry(_))
            | Some(OpenConnection::Object(_))
            | Some(OpenConnection::Index(_)) => Err(kind_mismatch("Typesense")),
            None => Err(not_open(handle)),
        }
    }

    /// The Consul connection behind a handle. A handle of any other family is
    /// the symmetric §5 error.
    pub async fn get_registry(
        &self,
        handle: &ConnectionHandleId,
    ) -> Result<Arc<dyn crate::shared::registry::RegistryConnection>, AppError> {
        match self.open.read().await.get(handle) {
            Some(OpenConnection::Registry(conn)) => Ok(Arc::clone(conn)),
            Some(OpenConnection::Sql(_))
            | Some(OpenConnection::Kv(_))
            | Some(OpenConnection::Document(_))
            | Some(OpenConnection::Mongo(_))
            | Some(OpenConnection::WideColumn(_))
            | Some(OpenConnection::Search(_))
            | Some(OpenConnection::Object(_))
            | Some(OpenConnection::Index(_)) => Err(kind_mismatch("Consul")),
            None => Err(not_open(handle)),
        }
    }

    /// The object-storage connection behind a handle. A handle of any other
    /// family is the symmetric §5 error.
    pub async fn get_object_store(
        &self,
        handle: &ConnectionHandleId,
    ) -> Result<Arc<dyn crate::shared::object_store::ObjectStoreConnection>, AppError> {
        match self.open.read().await.get(handle) {
            Some(OpenConnection::Object(conn)) => Ok(Arc::clone(conn)),
            Some(OpenConnection::Sql(_))
            | Some(OpenConnection::Kv(_))
            | Some(OpenConnection::Document(_))
            | Some(OpenConnection::Mongo(_))
            | Some(OpenConnection::WideColumn(_))
            | Some(OpenConnection::Search(_))
            | Some(OpenConnection::Registry(_))
            | Some(OpenConnection::Index(_)) => Err(kind_mismatch("object-storage")),
            None => Err(not_open(handle)),
        }
    }

    /// The Elasticsearch connection behind a handle. A handle of any other
    /// family is the symmetric §5 error.
    pub async fn get_index_store(
        &self,
        handle: &ConnectionHandleId,
    ) -> Result<Arc<dyn crate::shared::index_store::IndexStoreConnection>, AppError> {
        match self.open.read().await.get(handle) {
            Some(OpenConnection::Index(conn)) => Ok(Arc::clone(conn)),
            Some(OpenConnection::Sql(_))
            | Some(OpenConnection::Kv(_))
            | Some(OpenConnection::Document(_))
            | Some(OpenConnection::Mongo(_))
            | Some(OpenConnection::WideColumn(_))
            | Some(OpenConnection::Search(_))
            | Some(OpenConnection::Registry(_))
            | Some(OpenConnection::Object(_)) => Err(kind_mismatch("Elasticsearch")),
            None => Err(not_open(handle)),
        }
    }

    /// The M26 process-list capability behind a handle, across engine families:
    /// SQL (Postgres/MySQL/SQL Server/ClickHouse), key-value (Redis), and Mongo
    /// all opt in via their family trait's `as_process_reader`. An engine that
    /// does not expose a server session list (SQLite, DynamoDB, Cassandra) is a
    /// §5 `Unsupported` — the renderer shows the embedded/empty state.
    pub async fn get_process_reader(
        &self,
        handle: &ConnectionHandleId,
    ) -> Result<Arc<dyn crate::shared::process::ProcessReader>, AppError> {
        let reader = {
            let guard = self.open.read().await;
            match guard.get(handle) {
                Some(OpenConnection::Sql(conn)) => Arc::clone(conn).as_process_reader(),
                Some(OpenConnection::Kv(conn)) => Arc::clone(conn).as_process_reader(),
                Some(OpenConnection::Mongo(conn)) => Arc::clone(conn).as_process_reader(),
                Some(OpenConnection::Document(_))
                | Some(OpenConnection::WideColumn(_))
                | Some(OpenConnection::Search(_))
                | Some(OpenConnection::Registry(_))
                | Some(OpenConnection::Object(_))
                | Some(OpenConnection::Index(_)) => None,
                None => return Err(not_open(handle)),
            }
        };
        reader.ok_or_else(|| {
            AppError::Unsupported("This engine has no server process list to inspect.".into())
        })
    }

    /// The M39 privilege-catalog capability behind a handle. Unlike the process
    /// list this is SQL-only: the four engines that model privileges as
    /// grantee × privilege × object opt in via `as_privilege_reader`, and the
    /// other families are not asked at all (Redis ACL, Mongo role documents and
    /// Typesense API keys are different enough models that mapping them here
    /// would misreport — see `shared::privileges`). Everything else is a §5
    /// `Unsupported` and the renderer shows the empty state.
    pub async fn get_privilege_reader(
        &self,
        handle: &ConnectionHandleId,
    ) -> Result<Arc<dyn crate::shared::privileges::PrivilegeReader>, AppError> {
        let reader = {
            let guard = self.open.read().await;
            match guard.get(handle) {
                Some(OpenConnection::Sql(conn)) => Arc::clone(conn).as_privilege_reader(),
                Some(OpenConnection::Kv(_))
                | Some(OpenConnection::Mongo(_))
                | Some(OpenConnection::Document(_))
                | Some(OpenConnection::WideColumn(_))
                | Some(OpenConnection::Search(_))
                | Some(OpenConnection::Registry(_))
                | Some(OpenConnection::Object(_))
                | Some(OpenConnection::Index(_)) => None,
                None => return Err(not_open(handle)),
            }
        };
        reader.ok_or_else(|| {
            AppError::Unsupported("This engine has no privilege catalog to inspect.".into())
        })
    }

    /// Remove a handle, returning the connection for teardown — or `None`
    /// when the handle is unknown (already closed); see [`close_connection`]
    /// for why that is not an error.
    pub async fn remove(&self, handle: &ConnectionHandleId) -> Option<OpenConnection> {
        // Forget the mode with the handle: ids are fresh UUIDs, so a stale
        // entry could never be hit, but leaking one per closed connection for
        // the life of the process is still a leak.
        self.read_only.write().await.remove(handle);
        self.origins.write().await.remove(handle);
        self.open.write().await.remove(handle)
    }

    /// Drain every open handle and `close()` each connection. Called once at
    /// app teardown (see the `RunEvent::ExitRequested` hook in `lib.rs`).
    ///
    /// Close errors are swallowed: the process is exiting and there is no
    /// renderer left to show them to; drop-managed drivers release their
    /// resources regardless.
    pub async fn close_all(&self) {
        self.read_only.write().await.clear();
        let connections: Vec<_> = self.open.write().await.drain().collect();
        for (_, connection) in connections {
            match connection {
                OpenConnection::Sql(c) => {
                    let _ = c.close().await;
                }
                OpenConnection::Kv(c) => {
                    let _ = c.close().await;
                }
                OpenConnection::Document(c) => {
                    let _ = c.close().await;
                }
                OpenConnection::Mongo(c) => {
                    let _ = c.close().await;
                }
                OpenConnection::WideColumn(c) => {
                    let _ = c.close().await;
                }
                OpenConnection::Search(c) => {
                    let _ = c.close().await;
                }
                OpenConnection::Registry(c) => {
                    let _ = c.close().await;
                }
                OpenConnection::Object(c) => {
                    let _ = c.close().await;
                }
                OpenConnection::Index(c) => {
                    let _ = c.close().await;
                }
            }
        }
    }

    /// Number of currently open handles (used by tests and diagnostics).
    pub async fn open_count(&self) -> usize {
        self.open.read().await.len()
    }
}

/// The §5 "handle not open" error (the connection was closed or never existed).
fn not_open(handle: &ConnectionHandleId) -> AppError {
    AppError::NotFound(format!(
        "connection handle '{}' is not open (it may have been closed)",
        handle.0
    ))
}

/// The §5 kind-mismatch error: a `wanted`-kind command reached a connection of
/// the other engine family (e.g. a SQL query against a Redis connection).
fn kind_mismatch(wanted: &str) -> AppError {
    AppError::Unsupported(format!(
        "This operation is not available for this engine (it needs a {wanted} connection)."
    ))
}

// ---------------------------------------------------------------------------
// Registry use-cases (saved connections)
// ---------------------------------------------------------------------------

/// All saved connections.
pub fn list_connections<R: ConnectionRepository + ?Sized>(
    repository: &R,
) -> Result<Vec<SavedConnection>, AppError> {
    repository.list()
}

/// Registry entries this build can't parse (unknown engine, etc.), for the
/// connect screen's struck-out cards.
pub fn list_unsupported_connections<R: ConnectionRepository + ?Sized>(
    repository: &R,
) -> Result<Vec<UnsupportedConnection>, AppError> {
    repository.list_unsupported()
}

/// The transient secrets the connect modal may supply on save/open/test: the
/// database password and (for a tunnelled connection) the SSH secret (private-
/// key passphrase or bastion password). Both optional and empty-strings are
/// treated as absent (so re-saving without retyping keeps the stored secret).
#[derive(Default, Clone)]
pub struct TransientSecrets {
    pub password: Option<String>,
    pub ssh: Option<String>,
}

impl TransientSecrets {
    /// Build from the raw optional command args, dropping empty strings.
    pub fn new(password: Option<String>, ssh: Option<String>) -> Self {
        let clean = |s: Option<String>| s.filter(|v| !v.is_empty());
        Self {
            password: clean(password),
            ssh: clean(ssh),
        }
    }
}

/// Insert or update a saved connection, persisting any supplied secrets to the
/// keychain keyed by the (now-assigned) connection id. New entries (empty `id`)
/// get a UUID and a `created_at` timestamp; updates keep both. The JSON repo
/// stores only non-secret params; the db password → keychain account `{id}`,
/// the SSH secret → `{id}:ssh`. Returns the stored value so the renderer learns
/// the assigned id.
///
/// Secret policy: only secrets the modal actually supplied are written (empty
/// = absent), so re-saving a connection without retyping the password keeps the
/// previously stored secret. SQLite connections carry no secrets — `secrets` is
/// empty and the keychain is untouched.
pub fn save_connection<R: ConnectionRepository + ?Sized, S: SecretStore + ?Sized>(
    repository: &R,
    secret_store: &S,
    mut connection: SavedConnection,
    secrets: &TransientSecrets,
) -> Result<SavedConnection, AppError> {
    if connection.name.trim().is_empty() {
        return Err(AppError::Invalid(
            "connection name must not be empty".into(),
        ));
    }
    if connection.engine != connection.params.engine() {
        return Err(AppError::Invalid(format!(
            "engine '{}' does not match the connection parameters (which are for {})",
            connection.engine.display_name(),
            connection.params.engine().display_name(),
        )));
    }
    if connection.id.trim().is_empty() {
        connection.id = uuid::Uuid::new_v4().to_string();
        connection.created_at = Some(now_epoch_ms());
    }
    repository.save(&connection)?;

    // Persist secrets only after the id is settled, and only the ones supplied
    // AND non-empty — storing an empty string would create a keychain item that
    // later reads (and prompts) needlessly.
    if let Some(password) = &secrets.password {
        if !password.is_empty() {
            secret_store.set(&secrets_mod::db_account(&connection.id), password)?;
        }
    }
    if let Some(ssh) = &secrets.ssh {
        if !ssh.is_empty() {
            secret_store.set(&secrets_mod::ssh_account(&connection.id), ssh)?;
        }
    }
    Ok(connection)
}

/// Copy a saved connection, secrets and all ("Duplicate" on the connect
/// screen).
///
/// The copy keeps every non-secret field — engine, params, env, color, and
/// crucially `project`, so it lands in the same group the original was in — and
/// gets a fresh id, a fresh `created_at`, and a [`copy_name`]-derived name.
///
/// Keychain secrets are keyed by connection id, so a copy would otherwise be
/// unable to connect until the user retyped its password. They are copied
/// across under the new id — but ONLY the accounts this connection actually
/// uses: every keychain read can pop an OS prompt, so a passwordless (SQLite)
/// or non-tunnelled connection must not touch them (the same care
/// [`resolve_open_secret`] takes).
pub fn duplicate_connection<R: ConnectionRepository + ?Sized, S: SecretStore + ?Sized>(
    repository: &R,
    secret_store: &S,
    id: &str,
) -> Result<SavedConnection, AppError> {
    let source = repository
        .get(id)?
        .ok_or_else(|| AppError::NotFound(format!("saved connection '{id}'")))?;

    let taken: Vec<String> = repository.list()?.into_iter().map(|c| c.name).collect();
    let copy = SavedConnection {
        id: String::new(),
        name: copy_name(&source.name, &taken),
        created_at: None,
        ..source.clone()
    };
    // Reuse the save use-case so id/created_at assignment and validation live in
    // exactly one place. No transient secrets — they are copied below instead.
    let saved = save_connection(repository, secret_store, copy, &TransientSecrets::default())?;

    copy_secrets(secret_store, &source.params, id, &saved.id)?;
    Ok(saved)
}

/// Give connection `to` the keychain secrets of connection `from`, reading only
/// the accounts `params` uses.
pub fn copy_secrets<S: SecretStore + ?Sized>(
    secret_store: &S,
    params: &ConnectionParams,
    from: &str,
    to: &str,
) -> Result<(), AppError> {
    if params.uses_password() {
        if let Some(secret) = secret_store.get(&secrets_mod::db_account(from))? {
            secret_store.set(&secrets_mod::db_account(to), &secret)?;
        }
    }
    if params.ssh().is_some() {
        if let Some(secret) = secret_store.get(&secrets_mod::ssh_account(from))? {
            secret_store.set(&secrets_mod::ssh_account(to), &secret)?;
        }
    }
    Ok(())
}

/// The name for a duplicate: `"Copy of <base>"`, numbered when that is taken
/// (`"Copy of api 2"`, `"Copy of api 3"`, …).
///
/// Duplicating a copy does NOT nest ("Copy of Copy of api"): when the original
/// already starts with `Copy of `, the prefix and any trailing counter are
/// stripped first, so a whole family stays flat and sorted together. A trailing
/// number is only stripped from something that is already a copy — a connection
/// the user deliberately named `api 2` keeps it, and duplicates to
/// `Copy of api 2`.
///
/// `pub` so the connection-bundle import (M40) names a "import as a copy"
/// entry identically — an imported copy should sort next to its original the
/// same way a duplicated one does, and that only holds if both go through this.
pub fn copy_name(original: &str, taken: &[String]) -> String {
    const PREFIX: &str = "Copy of ";
    let base = match original.strip_prefix(PREFIX) {
        Some(rest) => rest
            .rsplit_once(' ')
            .filter(|(_, n)| !n.is_empty() && n.chars().all(|c| c.is_ascii_digit()))
            .map_or(rest, |(head, _)| head),
        None => original,
    };
    let first = format!("{PREFIX}{base}");
    if !taken.iter().any(|n| n == &first) {
        return first;
    }
    // Start at 2: the unnumbered name IS the first copy.
    (2..)
        .map(|n| format!("{first} {n}"))
        .find(|candidate| !taken.iter().any(|n| n == candidate))
        // The range is unbounded, so a name is always found.
        .unwrap_or(first)
}

/// Remove a saved connection by id, deleting its keychain secrets too (best
/// effort: a missing keychain entry is not an error).
pub fn delete_connection<R: ConnectionRepository + ?Sized, S: SecretStore + ?Sized>(
    repository: &R,
    secret_store: &S,
    id: &str,
) -> Result<(), AppError> {
    repository.delete(id)?;
    secret_store.delete(&secrets_mod::db_account(id))?;
    secret_store.delete(&secrets_mod::ssh_account(id))?;
    Ok(())
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

// ---------------------------------------------------------------------------
// Live-connection use-cases
// ---------------------------------------------------------------------------

/// Probe the target without keeping a connection open ("Test connection").
///
/// Uses ONLY the transiently-typed secrets (the modal's password / SSH secret)
/// — testing happens before save, so the keychain is never read or written
/// here. SQLite ignores secrets (default `Connector` impl).
/// The connect budget used when the caller has no user setting to pass (tests,
/// and any path that predates the setting). Mirrors `Settings::default()`.
pub const DEFAULT_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);

/// Bound a connect attempt so an unreachable server fails fast instead of
/// leaving the UI spinning.
///
/// This is a **backstop over every engine**, not a per-driver knob: each driver
/// has its own idea of how long to keep trying (sqlx pools retry the connect for
/// their whole 30s acquire window, Mongo runs server selection, the AWS SDK
/// retries), and a stopped Docker container hits all of them. Dropping the
/// future here cancels the attempt and, with it, any half-built pool.
///
/// The message is a §5 sentence: it names the target, says how long we waited,
/// and points at the setting that changes it.
async fn within_connect_timeout<T>(
    timeout: Duration,
    params: &ConnectionParams,
    attempt: impl Future<Output = Result<T, AppError>>,
) -> Result<T, AppError> {
    match tokio::time::timeout(timeout, attempt).await {
        Ok(result) => result,
        Err(_elapsed) => Err(AppError::Database(format!(
            "Could not reach {} within {}s. Check the server is running and reachable — \
             if it is just slow (an SSH tunnel or a remote link), raise the connection \
             timeout in Settings › Behavior.",
            connect_target(params),
            timeout.as_secs()
        ))),
    }
}

/// Human "where we were trying to connect" for the timeout message: the file
/// for SQLite, `host:port` for the server engines, the region for DynamoDB.
fn connect_target(params: &ConnectionParams) -> String {
    match params {
        ConnectionParams::Sqlite { path } => path.clone(),
        ConnectionParams::Mysql { host, port, .. }
        | ConnectionParams::Postgres { host, port, .. }
        | ConnectionParams::Mssql { host, port, .. }
        | ConnectionParams::Redis { host, port, .. }
        | ConnectionParams::Clickhouse { host, port, .. } => format!("{host}:{port}"),
        // Typesense is reached by URL, so name the scheme too — a wrong
        // http/https choice is the likeliest cause of a timeout here.
        ConnectionParams::Typesense {
            protocol,
            host,
            port,
            ..
        }
        | ConnectionParams::Consul {
            protocol,
            host,
            port,
            ..
        }
        | ConnectionParams::Minio {
            protocol,
            host,
            port,
            ..
        }
        | ConnectionParams::Elasticsearch {
            protocol,
            host,
            port,
            ..
        } => format!("{}://{host}:{port}", protocol.as_scheme()),
        ConnectionParams::Mongodb {
            uri, host, port, ..
        } => uri.clone().unwrap_or_else(|| format!("{host}:{port}")),
        ConnectionParams::Cassandra {
            contact_points,
            port,
            ..
        } => format!("{contact_points}:{port}"),
        ConnectionParams::Dynamodb {
            region, endpoint, ..
        } => endpoint.clone().unwrap_or_else(|| region.clone()),
        ConnectionParams::S3 {
            region, endpoint, ..
        } => endpoint
            .clone()
            .unwrap_or_else(|| format!("Amazon S3 in {region}")),
        ConnectionParams::R2 {
            account_id,
            jurisdiction,
            ..
        } => format!("https://{}", jurisdiction.r2_host(account_id)),
    }
}

pub async fn test_connection<S: SecretStore + ?Sized>(
    registry: &ConnectorRegistry,
    secret_store: &S,
    params: &ConnectionParams,
    saved_id: Option<&str>,
    secrets: &TransientSecrets,
    timeout: Duration,
) -> Result<EngineInfo, AppError> {
    // Same secret sourcing as `open_connection`: a typed secret wins, otherwise
    // fall back to the keychain for a SAVED connection.
    //
    // Without the fallback, "Test connection" on an EDITED connection sent no
    // password at all — the modal deliberately leaves the field blank (blank =
    // "keep the stored secret"), so there was nothing transient to send and no
    // id to look anything up by. Every engine was affected; it merely looked
    // like a wrong password rather than a missing one. Typesense made it
    // obvious, because its `/health` needs no key: the test reported
    // "Connection OK" while every authenticated probe 401'd, so an admin key
    // was mis-reported as search-only.
    let secret = resolve_open_secret(secret_store, params, saved_id, secrets)?;
    let connector = registry.get(params.engine())?;
    within_connect_timeout(
        timeout,
        params,
        connector.test_with_secret(params, secret.as_ref()),
    )
    .await
}

/// What `open_connection` opens.
pub enum OpenTarget {
    /// A saved entry, by id — params and secrets both come from the registry.
    SavedId(String),
    /// Ad-hoc parameters (e.g. "Open SQLite file…" before anything is saved).
    /// Only a transiently-typed secret can authenticate it.
    Params(ConnectionParams),
    /// Ad-hoc parameters authenticated as a saved entry (M36).
    ///
    /// The case this exists for: a Redis Cluster peer. Switching the node a
    /// cluster workspace browses means opening a *different endpoint of the
    /// same configured server* — same password, same ACL user, same TLS, only
    /// host and port differ. Without this the renderer would have to hold the
    /// keychain secret to pass it back in, which is exactly what the keychain
    /// exists to avoid. `connection_test` already takes the same
    /// params-plus-saved-id pair for the same reason.
    ParamsAs {
        params: ConnectionParams,
        saved_id: String,
    },
}

/// Everything the renderer needs right after opening a connection.
///
/// M13: `kind` is the engine-family discriminator the renderer routes on
/// (`"sql"` → the relational workspace, `"kv"` → the Redis workspace). The two
/// kinds carry mutually-exclusive initial payloads:
///
/// - **SQL** (`kind: "sql"`) — `schemas` holds the initial schema list (as
///   before M13); `keyspace` is `None`. The SQL open-result shape is unchanged
///   except for the additive `kind`/`keyspace` fields, both of which a SQL
///   renderer can ignore.
/// - **key-value** (`kind: "kv"`) — `schemas` is empty (Redis has none) and
///   `keyspace` carries the initial dashboard payload: server identity +
///   per-db key counts, so the Redis workspace can render its header and DB
///   popover without a second round-trip. Per-key reads and scans are fetched
///   on demand via the `kv_*` commands.
///
/// Every field is always present on the wire; the kind that does not apply
/// sends an empty list / `null`, so the type stays one flat shape.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenedConnection {
    pub handle_id: ConnectionHandleId,
    pub engine_info: EngineInfo,
    /// The engine family — drives the renderer's workspace routing.
    pub kind: crate::shared::engine::ConnectionKind,
    /// Initial schema list for a SQL connection; empty for a key-value one.
    pub schemas: Vec<SchemaInfo>,
    /// Initial keyspace payload for a key-value connection; `None` for SQL.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub keyspace: Option<KeyspaceOverview>,
    /// What an object store can do, so its workspace draws only that. `None`
    /// for every other family.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub store: Option<crate::shared::object_store::StoreProfile>,
    /// Whether this session is a **read-only workspace**: every mutating
    /// command on `handle_id` will be refused. Always sent (never skipped) so
    /// the renderer reads the mode off the open result rather than inferring it
    /// from the saved entry — the backend's answer is the one with teeth, and
    /// it is what the workspace (and every sub-workspace sharing the handle)
    /// badges itself with.
    pub read_only: bool,
}

/// The initial Redis payload returned alongside the open handle (M13): the
/// dashboard header identity plus per-db key counts, so the Redis workspace
/// renders immediately. Mirrors `KeyspaceOverview` in the renderer's
/// `src/features/redis_browse/api.ts`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyspaceOverview {
    pub server_info: crate::shared::keyvalue::KvServerInfo,
    pub databases: Vec<crate::shared::keyvalue::KvDbInfo>,
}

/// Open a live connection, register it with the manager, and return the
/// opaque handle plus the initial schema list.
///
/// Secret sourcing (M12 Task 3): for a saved connection, the db password is
/// read from keychain account `{id}` and the SSH secret from `{id}:ssh`; a
/// transiently-typed secret (first connect, before save) takes precedence so
/// the modal's "Open" works before anything is stored. For an ad-hoc params
/// target (no id — e.g. "Open SQLite file…") only the transient secrets apply.
/// SQLite carries no secrets.
// Eight collaborators + two flags, each of which the caller must choose
// explicitly (same reasoning as `generate_run`): bundling them into a struct
// would only move the argument list one line up.
#[allow(clippy::too_many_arguments)]
pub async fn open_connection<R: ConnectionRepository + ?Sized, S: SecretStore + ?Sized>(
    repository: &R,
    registry: &ConnectorRegistry,
    secret_store: &S,
    manager: &ConnectionManager,
    target: OpenTarget,
    transient: &TransientSecrets,
    timeout: Duration,
    read_only_request: bool,
) -> Result<OpenedConnection, AppError> {
    let (params, saved_id, saved_read_only) = match target {
        OpenTarget::Params(params) => (params, None, false),
        OpenTarget::SavedId(id) => {
            let saved = repository
                .get(&id)?
                .ok_or_else(|| AppError::NotFound(format!("saved connection '{id}'")))?;
            (saved.params, Some(id), saved.read_only)
        }
        // The caller supplies the endpoint; the saved entry supplies the
        // credentials. It must still be a real entry — resolving a secret
        // under an id nobody saved would silently open unauthenticated. It
        // also supplies the read-only mode: a cluster peer is the same
        // configured server, so it must not be a way around the restriction.
        OpenTarget::ParamsAs { params, saved_id } => {
            let saved = repository
                .get(&saved_id)?
                .ok_or_else(|| AppError::NotFound(format!("saved connection '{saved_id}'")))?;
            (params, Some(saved_id), saved.read_only)
        }
    };
    // The request can only ADD the restriction: an entry saved read-only can
    // never be opened writable, whatever the renderer asks for.
    let read_only = saved_read_only || read_only_request;

    // Merge keychain-stored secrets with transient ones (transient wins).
    let secret = resolve_open_secret(secret_store, &params, saved_id.as_deref(), transient)?;

    let connector = registry.get(params.engine())?;

    // The whole first round trip shares one budget — opening AND the initial
    // payload below. A server that accepts the socket but never answers would
    // otherwise just move the hang from the connect to `list_schemas`.
    let (connection, schemas, keyspace) = within_connect_timeout(timeout, &params, async {
        let connection = connector.open_with_secret(&params, secret.as_ref()).await?;

        // Gather the kind-specific initial payload BEFORE handing the connection
        // to the manager (we still own it here, no handle round-trip needed).
        let (schemas, keyspace) = match &connection {
            OpenConnection::Sql(conn) => (conn.list_schemas().await?, None),
            OpenConnection::Kv(conn) => {
                let server_info = conn.server_info().await?;
                let databases = conn.keyspace().await?;
                (
                    Vec::new(),
                    Some(KeyspaceOverview {
                        server_info,
                        databases,
                    }),
                )
            }
            // DynamoDB (M17): no schemas, no keyspace. The DynamoDB workspace
            // fetches its table list on mount via `dynamo_list_tables` — the open
            // result only carries the `kind` the renderer routes on.
            OpenConnection::Document(_) => (Vec::new(), None),
            // MongoDB (M18): no SQL schemas, no Redis keyspace. The MongoDB
            // workspace fetches its database + collection list on mount via
            // `mongo_list_databases` / `mongo_list_collections`; the open result
            // only carries the `kind` the renderer routes on.
            OpenConnection::Mongo(_) => (Vec::new(), None),
            // Cassandra (M19): no SQL schemas, no Redis keyspace. The Cassandra
            // workspace fetches its keyspace + table list on mount (M19 §19.1); the
            // open result only carries the `kind` the renderer routes on.
            OpenConnection::WideColumn(_) => (Vec::new(), None),
            // Typesense (M30): no SQL schemas, no Redis keyspace. The Typesense
            // workspace fetches its collection list on mount via
            // `typesense_collections` (or falls back to the configured default
            // collection when the key is search-only); the open result only
            // carries the `kind` the renderer routes on.
            OpenConnection::Search(_) => (Vec::new(), None),
            // Consul: no SQL schemas, no Redis keyspace. The Consul workspace
            // reads its datacenters and key names on mount; the open result
            // only carries the `kind` the renderer routes on.
            OpenConnection::Registry(_) => (Vec::new(), None),
            // Object storage: buckets, not schemas. The workspace lists them on
            // mount; what the store can do travels with the result below.
            OpenConnection::Object(_) => (Vec::new(), None),
            // Elasticsearch: indices, not schemas. The workspace lists them on
            // mount; the open result only carries the `kind`.
            OpenConnection::Index(_) => (Vec::new(), None),
        };
        Ok((connection, schemas, keyspace))
    })
    .await?;

    let engine_info = connection.engine_info();
    let kind = connection.kind();
    let store = match &connection {
        OpenConnection::Object(c) => Some(c.profile().clone()),
        _ => None,
    };
    let handle_id = manager.insert_with_mode(connection, read_only).await;
    if let Some(id) = saved_id {
        manager.set_origin(&handle_id, id).await;
    }
    Ok(OpenedConnection {
        handle_id,
        engine_info,
        kind,
        schemas,
        keyspace,
        store,
        read_only,
    })
}

/// Resolve the effective [`ConnectSecret`] for an open: keychain values for a
/// saved id, overridden by any transiently-typed secret. Returns `None` when
/// nothing applies (SQLite, passwordless direct connections).
fn resolve_open_secret<S: SecretStore + ?Sized>(
    secret_store: &S,
    params: &ConnectionParams,
    saved_id: Option<&str>,
    transient: &TransientSecrets,
) -> Result<Option<ConnectSecret>, AppError> {
    let mut password = transient.password.clone();
    let mut ssh = transient.ssh.clone();
    if let Some(id) = saved_id {
        // Read only the keychain items this connection actually needs. A
        // passwordless (SQLite) or non-tunnelled connection must NOT read the
        // db/ssh accounts — each keychain access pops an OS prompt, so a local
        // server with no tunnel was prompting twice (db + ssh).
        if password.is_none() && params.uses_password() {
            password = secret_store.get(&secrets_mod::db_account(id))?;
        }
        if ssh.is_none() && params.ssh().is_some() {
            ssh = secret_store.get(&secrets_mod::ssh_account(id))?;
        }
    }
    if password.is_none() && ssh.is_none() {
        Ok(None)
    } else {
        Ok(Some(ConnectSecret::with_ssh(password, ssh)))
    }
}

/// Close an open connection and forget its handle.
///
/// Closing an unknown handle is a no-op `Ok(())`, not an error: teardown
/// races are benign (renderer disconnect racing app shutdown's `close_all`,
/// a double-fired close from the UI) and surfacing them would only produce
/// spurious error toasts for a connection that is already gone.
pub async fn close_connection(
    manager: &ConnectionManager,
    handle: &ConnectionHandleId,
) -> Result<(), AppError> {
    match manager.remove(handle).await {
        Some(OpenConnection::Sql(connection)) => connection.close().await,
        Some(OpenConnection::Kv(connection)) => connection.close().await,
        Some(OpenConnection::Document(connection)) => connection.close().await,
        Some(OpenConnection::Mongo(connection)) => connection.close().await,
        Some(OpenConnection::WideColumn(connection)) => connection.close().await,
        Some(OpenConnection::Search(connection)) => connection.close().await,
        Some(OpenConnection::Registry(connection)) => connection.close().await,
        Some(OpenConnection::Object(connection)) => connection.close().await,
        Some(OpenConnection::Index(connection)) => connection.close().await,
        None => Ok(()),
    }
}

/// Schemas visible on an open connection (SQL only).
///
/// `include_system` appends the engine's server-internal schemas (MySQL's
/// `mysql`/`performance_schema`, Postgres' `pg_catalog`, …) AFTER the user
/// schemas, each flagged `is_system` — the schema switcher's "Show system
/// schemas" toggle. Engines with no internals to expose ignore it.
pub async fn connection_schemas(
    manager: &ConnectionManager,
    handle: &ConnectionHandleId,
    include_system: bool,
) -> Result<Vec<SchemaInfo>, AppError> {
    let connection = manager.get_sql(handle).await?;
    let mut schemas = connection.list_schemas().await?;
    if include_system {
        schemas.extend(connection.list_system_schemas().await?);
    }
    Ok(schemas)
}

/// Tables in one schema of an open connection (SQL only).
pub async fn connection_tables(
    manager: &ConnectionManager,
    handle: &ConnectionHandleId,
    schema: &str,
) -> Result<Vec<TableInfo>, AppError> {
    manager.get_sql(handle).await?.list_tables(schema).await
}

/// Run SQL on an open connection. Lives here temporarily — M6 (SQL editor)
/// may move query execution into its own slice; the manager + handle seam
/// will stay.
pub async fn run_query(
    manager: &ConnectionManager,
    handle: &ConnectionHandleId,
    sql: &str,
    options: QueryOptions,
) -> Result<QueryResult, AppError> {
    manager.get_sql(handle).await?.run_query(sql, options).await
}

/// Run a session-pinned batch of statements on one connection, so transaction
/// / savepoint / session state carries across them. Each statement's outcome
/// (success or §5 error) is returned in order; see
/// [`EngineConnection::run_batch`](crate::shared::engine::EngineConnection::run_batch).
pub async fn run_batch(
    manager: &ConnectionManager,
    handle: &ConnectionHandleId,
    statements: &[String],
    options: QueryOptions,
) -> Result<Vec<StatementOutcome>, AppError> {
    manager
        .get_sql(handle)
        .await?
        .run_batch(statements, options)
        .await
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::Mutex;

    use async_trait::async_trait;

    use super::*;
    use crate::features::connections::domain::Env;

    // -- fakes --------------------------------------------------------------

    #[derive(Default)]
    struct FakeRepository {
        items: Mutex<Vec<SavedConnection>>,
    }

    impl ConnectionRepository for FakeRepository {
        fn list(&self) -> Result<Vec<SavedConnection>, AppError> {
            Ok(self.items.lock().unwrap().clone())
        }

        fn get(&self, id: &str) -> Result<Option<SavedConnection>, AppError> {
            Ok(self
                .items
                .lock()
                .unwrap()
                .iter()
                .find(|c| c.id == id)
                .cloned())
        }

        fn save(&self, connection: &SavedConnection) -> Result<(), AppError> {
            let mut items = self.items.lock().unwrap();
            if let Some(existing) = items.iter_mut().find(|c| c.id == connection.id) {
                *existing = connection.clone();
            } else {
                items.push(connection.clone());
            }
            Ok(())
        }

        fn delete(&self, id: &str) -> Result<(), AppError> {
            let mut items = self.items.lock().unwrap();
            let before = items.len();
            items.retain(|c| c.id != id);
            if items.len() == before {
                return Err(AppError::NotFound(format!("saved connection '{id}'")));
            }
            Ok(())
        }
    }

    struct FakeConnection {
        closed: Arc<AtomicBool>,
    }

    #[async_trait]
    impl EngineConnection for FakeConnection {
        fn engine_info(&self) -> EngineInfo {
            EngineInfo {
                engine: Engine::Sqlite,
                server_version: "SQLite 0.0-test".into(),
            }
        }

        async fn list_schemas(&self) -> Result<Vec<SchemaInfo>, AppError> {
            Ok(vec![SchemaInfo {
                name: "main".into(),
                table_count: Some(0),
                is_system: false,
            }])
        }

        async fn list_tables(&self, _schema: &str) -> Result<Vec<TableInfo>, AppError> {
            Ok(vec![])
        }

        async fn table_meta(
            &self,
            _schema: &str,
            _table: &str,
        ) -> Result<crate::shared::engine::TableMeta, AppError> {
            Ok(crate::shared::engine::TableMeta::default())
        }

        async fn run_query(
            &self,
            _sql: &str,
            _options: QueryOptions,
        ) -> Result<QueryResult, AppError> {
            Ok(QueryResult {
                columns: vec![],
                rows: vec![],
                row_count: 0,
                truncated: false,
                elapsed_ms: 0,
            })
        }

        async fn fetch_rows(
            &self,
            _req: crate::shared::engine::FetchRowsRequest,
        ) -> Result<crate::shared::engine::RowsPage, AppError> {
            Ok(crate::shared::engine::RowsPage {
                columns: vec![],
                rows: vec![],
                offset: 0,
                limit: 0,
                total_rows: Some(0),
                elapsed_ms: 0,
            })
        }

        async fn close(&self) -> Result<(), AppError> {
            self.closed.store(true, Ordering::SeqCst);
            Ok(())
        }
    }

    struct FakeConnector {
        opens: AtomicUsize,
        closed_flag: Arc<AtomicBool>,
    }

    #[async_trait]
    impl Connector for FakeConnector {
        async fn test(&self, _params: &ConnectionParams) -> Result<EngineInfo, AppError> {
            Ok(EngineInfo {
                engine: Engine::Sqlite,
                server_version: "SQLite 0.0-test".into(),
            })
        }

        async fn open(&self, _params: &ConnectionParams) -> Result<OpenConnection, AppError> {
            self.opens.fetch_add(1, Ordering::SeqCst);
            Ok(OpenConnection::sql(FakeConnection {
                closed: Arc::clone(&self.closed_flag),
            }))
        }
    }

    fn sqlite_params() -> ConnectionParams {
        ConnectionParams::Sqlite {
            path: "/tmp/x.db".into(),
        }
    }

    fn new_connection(name: &str) -> SavedConnection {
        SavedConnection {
            id: String::new(),
            name: name.into(),
            engine: Engine::Sqlite,
            params: sqlite_params(),
            env: Env::Dev,
            color: None,
            project: None,
            read_only: false,
            created_at: None,
        }
    }

    /// A connector that never answers — a stopped server, or a driver stuck in
    /// its own retry loop.
    struct HangingConnector;

    #[async_trait]
    impl Connector for HangingConnector {
        async fn test(&self, _params: &ConnectionParams) -> Result<EngineInfo, AppError> {
            std::future::pending().await
        }

        async fn open(&self, _params: &ConnectionParams) -> Result<OpenConnection, AppError> {
            std::future::pending().await
        }
    }

    fn registry_with_hang() -> ConnectorRegistry {
        let mut registry = ConnectorRegistry::new();
        registry.register(Engine::Postgres, Arc::new(HangingConnector));
        registry
    }

    fn postgres_params() -> ConnectionParams {
        ConnectionParams::Postgres {
            host: "127.0.0.1".into(),
            port: 55432,
            database: None,
            user: None,
            tls_mode: crate::shared::engine::TlsMode::Disable,
            ssh: None,
        }
    }

    /// Testing an EDITED saved connection must reach that entry's keychain
    /// secret, because the connect modal deliberately leaves the password field
    /// blank (blank = "keep the stored secret") — so there is nothing transient
    /// to send. Before this, `connection_test` took no id and could not look the
    /// secret up at all: every engine tested an edit with NO password.
    #[tokio::test]
    async fn testing_a_saved_connection_falls_back_to_its_keychain_secret() {
        let store = InMemorySecretStore::default();
        store.set(&db_account("conn-1"), "stored-password").unwrap();
        let params = postgres_params();

        // With the saved id, the stored secret is found…
        let resolved = resolve_open_secret(&store, &params, Some("conn-1"), &no_secrets()).unwrap();
        assert_eq!(
            resolved.as_ref().and_then(ConnectSecret::password),
            Some("stored-password")
        );

        // …and without it, there is nothing to send — the old behaviour, and
        // exactly why an edited connection tested unauthenticated.
        let anonymous = resolve_open_secret(&store, &params, None, &no_secrets()).unwrap();
        assert!(anonymous.is_none());

        // A freshly typed secret still wins over the stored one.
        let typed = TransientSecrets::new(Some("typed".into()), None);
        let overridden = resolve_open_secret(&store, &params, Some("conn-1"), &typed).unwrap();
        assert_eq!(
            overridden.as_ref().and_then(ConnectSecret::password),
            Some("typed")
        );
    }

    #[tokio::test]
    async fn a_test_that_never_answers_gives_up_at_the_timeout() {
        let registry = registry_with_hang();
        let err = test_connection(
            &registry,
            &InMemorySecretStore::default(),
            &postgres_params(),
            None,
            &no_secrets(),
            Duration::from_millis(30),
        )
        .await
        .unwrap_err();
        // A §5 sentence naming the target and pointing at the setting — never a
        // hang, and never a bare "timed out".
        assert!(matches!(err, AppError::Database(_)));
        let message = err.to_string();
        assert!(message.contains("127.0.0.1:55432"), "{message}");
        assert!(message.contains("Settings"), "{message}");
    }

    #[tokio::test]
    async fn an_open_that_never_answers_gives_up_and_registers_no_handle() {
        let registry = registry_with_hang();
        let manager = ConnectionManager::new();
        let repo = FakeRepository::default();
        let store = InMemorySecretStore::default();
        let err = open_connection(
            &repo,
            &registry,
            &store,
            &manager,
            OpenTarget::Params(postgres_params()),
            &no_secrets(),
            Duration::from_millis(30),
            false,
        )
        .await
        .unwrap_err();
        assert!(matches!(err, AppError::Database(_)));
        // The abandoned attempt leaves nothing behind for the user to close.
        assert_eq!(manager.open_count().await, 0);
    }

    #[tokio::test]
    async fn a_connect_inside_the_budget_still_succeeds() {
        let registry = registry_with_fake(Arc::new(AtomicBool::new(false)));
        let manager = ConnectionManager::new();
        let repo = FakeRepository::default();
        let store = InMemorySecretStore::default();
        let opened = open_connection(
            &repo,
            &registry,
            &store,
            &manager,
            OpenTarget::Params(sqlite_params()),
            &no_secrets(),
            DEFAULT_CONNECT_TIMEOUT,
            false,
        )
        .await
        .expect("open");
        assert_eq!(opened.engine_info.engine, Engine::Sqlite);
    }

    fn registry_with_fake(closed_flag: Arc<AtomicBool>) -> ConnectorRegistry {
        let mut registry = ConnectorRegistry::new();
        registry.register(
            Engine::Sqlite,
            Arc::new(FakeConnector {
                opens: AtomicUsize::new(0),
                closed_flag,
            }),
        );
        registry
    }

    use super::super::secrets::{db_account, ssh_account, InMemorySecretStore};

    fn no_secrets() -> TransientSecrets {
        TransientSecrets::default()
    }

    fn server_connection(name: &str) -> SavedConnection {
        let params = ConnectionParams::Postgres {
            host: "db".into(),
            port: 5432,
            database: Some("app".into()),
            user: Some("u".into()),
            tls_mode: crate::shared::engine::TlsMode::Disable,
            ssh: None,
        };
        SavedConnection {
            id: String::new(),
            name: name.into(),
            engine: Engine::Postgres,
            params,
            env: Env::Dev,
            color: None,
            project: None,
            read_only: false,
            created_at: None,
        }
    }

    // -- registry use-cases --------------------------------------------------

    #[test]
    fn save_assigns_uuid_and_created_at_to_new_connections() {
        let repo = FakeRepository::default();
        let store = InMemorySecretStore::default();
        let saved =
            save_connection(&repo, &store, new_connection("Dev DB"), &no_secrets()).expect("save");
        assert!(!saved.id.is_empty());
        assert!(saved.created_at.is_some());
        assert_eq!(list_connections(&repo).unwrap(), vec![saved]);
    }

    #[test]
    fn save_keeps_existing_id_and_updates_in_place() {
        let repo = FakeRepository::default();
        let store = InMemorySecretStore::default();
        let saved =
            save_connection(&repo, &store, new_connection("Dev DB"), &no_secrets()).expect("save");
        let renamed = SavedConnection {
            name: "Renamed".into(),
            ..saved.clone()
        };
        let stored = save_connection(&repo, &store, renamed, &no_secrets()).expect("update");
        assert_eq!(stored.id, saved.id);
        assert_eq!(stored.created_at, saved.created_at);
        let all = list_connections(&repo).unwrap();
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].name, "Renamed");
    }

    #[test]
    fn save_rejects_blank_names_and_engine_params_mismatch() {
        let repo = FakeRepository::default();
        let store = InMemorySecretStore::default();
        let blank = SavedConnection {
            name: "   ".into(),
            ..new_connection("x")
        };
        assert!(matches!(
            save_connection(&repo, &store, blank, &no_secrets()),
            Err(AppError::Invalid(_))
        ));

        let mismatched = SavedConnection {
            engine: Engine::Mysql,
            ..new_connection("Dev DB")
        };
        let err = save_connection(&repo, &store, mismatched, &no_secrets()).unwrap_err();
        assert!(matches!(err, AppError::Invalid(_)));
        assert!(err.to_string().contains("MySQL"));
    }

    #[test]
    fn save_stores_supplied_secrets_in_the_keychain_keyed_by_id() {
        let repo = FakeRepository::default();
        let store = InMemorySecretStore::default();
        let secrets = TransientSecrets::new(Some("pw".into()), Some("ssh-pass".into()));
        let saved =
            save_connection(&repo, &store, server_connection("Prod"), &secrets).expect("save");
        assert_eq!(
            store.get(&db_account(&saved.id)).unwrap().as_deref(),
            Some("pw")
        );
        assert_eq!(
            store.get(&ssh_account(&saved.id)).unwrap().as_deref(),
            Some("ssh-pass")
        );

        // Re-saving WITHOUT secrets leaves the stored ones untouched (empty =
        // absent → keep the keychain value, so the user need not retype).
        let resaved = save_connection(
            &repo,
            &store,
            SavedConnection {
                name: "Prod 2".into(),
                ..saved.clone()
            },
            &TransientSecrets::new(Some(String::new()), None),
        )
        .expect("re-save");
        assert_eq!(
            store.get(&db_account(&resaved.id)).unwrap().as_deref(),
            Some("pw")
        );
    }

    #[test]
    fn duplicate_copies_params_project_and_secrets_under_a_new_id() {
        let repo = FakeRepository::default();
        let store = InMemorySecretStore::default();
        let mut original = server_connection("Prod");
        original.project = Some("payments".into());
        // Tunnelled, so the SSH-secret branch is exercised too — the copy only
        // reads the keychain accounts the connection actually uses.
        if let ConnectionParams::Postgres { ssh, .. } = &mut original.params {
            *ssh = Some(crate::shared::engine::SshConfig {
                host: "bastion".into(),
                port: 22,
                user: "tunnel".into(),
                auth: crate::shared::engine::SshAuth::Password,
            });
        }
        let secrets = TransientSecrets::new(Some("pw".into()), Some("ssh-pass".into()));
        let saved = save_connection(&repo, &store, original, &secrets).expect("save");

        let copy = duplicate_connection(&repo, &store, &saved.id).expect("duplicate");

        assert_eq!(copy.name, "Copy of Prod");
        assert_ne!(copy.id, saved.id, "the copy is a separate entry");
        assert_eq!(copy.params, saved.params);
        assert_eq!(
            copy.project,
            Some("payments".into()),
            "the copy stays in the original's project"
        );
        assert!(copy.created_at.is_some(), "the copy is stamped as new");
        // Secrets are readable under the COPY's id, so it connects immediately.
        assert_eq!(
            store.get(&db_account(&copy.id)).unwrap().as_deref(),
            Some("pw")
        );
        assert_eq!(
            store.get(&ssh_account(&copy.id)).unwrap().as_deref(),
            Some("ssh-pass")
        );
        // The original is untouched.
        assert_eq!(
            store.get(&db_account(&saved.id)).unwrap().as_deref(),
            Some("pw")
        );
        assert_eq!(list_connections(&repo).unwrap().len(), 2);
    }

    #[test]
    fn duplicating_a_passwordless_connection_touches_no_keychain_account() {
        let repo = FakeRepository::default();
        let store = InMemorySecretStore::default();
        let saved = save_connection(&repo, &store, new_connection("Local file"), &no_secrets())
            .expect("save");

        let copy = duplicate_connection(&repo, &store, &saved.id).expect("duplicate");

        // SQLite has no secrets: nothing was written, so nothing can prompt.
        assert_eq!(store.get(&db_account(&copy.id)).unwrap(), None);
        assert_eq!(store.get(&ssh_account(&copy.id)).unwrap(), None);
    }

    #[test]
    fn duplicate_of_an_unknown_id_is_not_found() {
        let repo = FakeRepository::default();
        let store = InMemorySecretStore::default();
        assert!(matches!(
            duplicate_connection(&repo, &store, "nope"),
            Err(AppError::NotFound(_))
        ));
    }

    #[test]
    fn copy_names_number_themselves_and_never_nest() {
        // First copy takes the unnumbered name.
        assert_eq!(copy_name("api", &[]), "Copy of api");
        // Then it counts up, skipping names already taken.
        let taken = vec!["api".to_string(), "Copy of api".to_string()];
        assert_eq!(copy_name("api", &taken), "Copy of api 2");
        let taken = vec![
            "Copy of api".to_string(),
            "Copy of api 2".to_string(),
            "Copy of api 3".to_string(),
        ];
        assert_eq!(copy_name("api", &taken), "Copy of api 4");

        // Duplicating a copy stays flat rather than nesting the prefix.
        assert_eq!(
            copy_name("Copy of api", &["Copy of api".to_string()]),
            "Copy of api 2"
        );
        assert_eq!(
            copy_name(
                "Copy of api 2",
                &["Copy of api".to_string(), "Copy of api 2".to_string()]
            ),
            "Copy of api 3"
        );

        // A trailing number the USER chose is part of the name, not a counter:
        // only something already prefixed "Copy of " gets its counter stripped.
        assert_eq!(copy_name("api 2", &[]), "Copy of api 2");
        assert_eq!(copy_name("v1.2", &[]), "Copy of v1.2");
    }

    #[test]
    fn delete_removes_and_clears_keychain_and_unknown_id_is_not_found() {
        let repo = FakeRepository::default();
        let store = InMemorySecretStore::default();
        let secrets = TransientSecrets::new(Some("pw".into()), Some("ssh".into()));
        let saved =
            save_connection(&repo, &store, server_connection("Prod"), &secrets).expect("save");
        delete_connection(&repo, &store, &saved.id).expect("delete");
        assert!(list_connections(&repo).unwrap().is_empty());
        // Both keychain accounts are cleared.
        assert_eq!(store.get(&db_account(&saved.id)).unwrap(), None);
        assert_eq!(store.get(&ssh_account(&saved.id)).unwrap(), None);
        // Unknown id → NotFound from the repo (delete runs repo first).
        assert!(matches!(
            delete_connection(&repo, &store, "nope"),
            Err(AppError::NotFound(_))
        ));
    }

    // -- connector registry ----------------------------------------------------

    #[tokio::test]
    async fn unregistered_engines_get_a_human_unsupported_error() {
        let registry = registry_with_fake(Arc::new(AtomicBool::new(false)));
        let params = ConnectionParams::Mysql {
            host: "h".into(),
            port: 3306,
            database: Some("d".into()),
            user: Some("u".into()),
            tls_mode: crate::shared::engine::TlsMode::Disable,
            ssh: None,
        };
        let err = test_connection(
            &registry,
            &InMemorySecretStore::default(),
            &params,
            None,
            &no_secrets(),
            DEFAULT_CONNECT_TIMEOUT,
        )
        .await
        .unwrap_err();
        assert!(matches!(err, AppError::Unsupported(_)));
        assert_eq!(
            err.to_string(),
            "MySQL connections arrive in a later milestone."
        );
    }

    // -- manager lifecycle -----------------------------------------------------

    #[tokio::test]
    async fn open_then_close_runs_the_full_lifecycle() {
        let closed = Arc::new(AtomicBool::new(false));
        let registry = registry_with_fake(Arc::clone(&closed));
        let manager = ConnectionManager::new();
        let repo = FakeRepository::default();

        let store = InMemorySecretStore::default();
        let opened = open_connection(
            &repo,
            &registry,
            &store,
            &manager,
            OpenTarget::Params(sqlite_params()),
            &no_secrets(),
            DEFAULT_CONNECT_TIMEOUT,
            false,
        )
        .await
        .expect("open");
        assert_eq!(opened.engine_info.engine, Engine::Sqlite);
        assert_eq!(opened.schemas.len(), 1);
        assert_eq!(manager.open_count().await, 1);

        // The handle works for follow-up calls.
        let schemas = connection_schemas(&manager, &opened.handle_id, false)
            .await
            .expect("schemas");
        assert_eq!(schemas[0].name, "main");

        close_connection(&manager, &opened.handle_id)
            .await
            .expect("close");
        assert!(closed.load(Ordering::SeqCst), "close() reached the driver");
        assert_eq!(manager.open_count().await, 0);

        // Using a closed handle is a NotFound with a human message.
        let err = connection_schemas(&manager, &opened.handle_id, false)
            .await
            .unwrap_err();
        assert!(matches!(err, AppError::NotFound(_)));
        assert!(err.to_string().contains("closed"));

        // Closing again is a benign no-op, not an error: teardown races
        // (double-fired UI close, shutdown's close_all) must stay silent.
        close_connection(&manager, &opened.handle_id)
            .await
            .expect("double close is idempotent");
    }

    #[tokio::test]
    async fn close_all_drains_the_manager_and_closes_every_connection() {
        let manager = ConnectionManager::new();
        let flags: Vec<Arc<AtomicBool>> =
            (0..3).map(|_| Arc::new(AtomicBool::new(false))).collect();
        for flag in &flags {
            manager
                .insert(OpenConnection::sql(FakeConnection {
                    closed: Arc::clone(flag),
                }))
                .await;
        }
        assert_eq!(manager.open_count().await, 3);

        manager.close_all().await;

        assert_eq!(manager.open_count().await, 0);
        for (index, flag) in flags.iter().enumerate() {
            assert!(
                flag.load(Ordering::SeqCst),
                "connection {index} was not closed"
            );
        }

        // A second close_all on an empty manager is a no-op.
        manager.close_all().await;
        assert_eq!(manager.open_count().await, 0);
    }

    #[tokio::test]
    async fn open_by_saved_id_loads_params_from_the_repository() {
        let closed = Arc::new(AtomicBool::new(false));
        let registry = registry_with_fake(closed);
        let manager = ConnectionManager::new();
        let repo = FakeRepository::default();
        let store = InMemorySecretStore::default();
        let saved =
            save_connection(&repo, &store, new_connection("Dev DB"), &no_secrets()).expect("save");

        let opened = open_connection(
            &repo,
            &registry,
            &store,
            &manager,
            OpenTarget::SavedId(saved.id.clone()),
            &no_secrets(),
            DEFAULT_CONNECT_TIMEOUT,
            false,
        )
        .await
        .expect("open");
        assert_eq!(manager.open_count().await, 1);
        assert_eq!(opened.engine_info.server_version, "SQLite 0.0-test");

        let missing = open_connection(
            &repo,
            &registry,
            &store,
            &manager,
            OpenTarget::SavedId("ghost".into()),
            &no_secrets(),
            DEFAULT_CONNECT_TIMEOUT,
            false,
        )
        .await
        .unwrap_err();
        assert!(matches!(missing, AppError::NotFound(_)));
    }

    #[tokio::test]
    async fn open_params_as_a_saved_entry_uses_the_given_endpoint_and_that_entrys_secret() {
        let closed = Arc::new(AtomicBool::new(false));
        let registry = registry_with_fake(closed);
        let manager = ConnectionManager::new();
        let repo = FakeRepository::default();
        let store = InMemorySecretStore::default();
        let saved = save_connection(
            &repo,
            &store,
            new_connection("Cluster node 1"),
            &TransientSecrets::new(Some("s3cret".into()), None),
        )
        .expect("save");

        // The Redis-Cluster case: a peer endpoint, the saved entry's password.
        let opened = open_connection(
            &repo,
            &registry,
            &store,
            &manager,
            OpenTarget::ParamsAs {
                params: sqlite_params(),
                saved_id: saved.id.clone(),
            },
            &no_secrets(),
            DEFAULT_CONNECT_TIMEOUT,
            false,
        )
        .await
        .expect("open");
        assert_eq!(manager.open_count().await, 1);
        assert_eq!(opened.engine_info.server_version, "SQLite 0.0-test");

        // An id nobody saved must NOT quietly open unauthenticated.
        let missing = open_connection(
            &repo,
            &registry,
            &store,
            &manager,
            OpenTarget::ParamsAs {
                params: sqlite_params(),
                saved_id: "ghost".into(),
            },
            &no_secrets(),
            DEFAULT_CONNECT_TIMEOUT,
            false,
        )
        .await
        .unwrap_err();
        assert!(matches!(missing, AppError::NotFound(_)));
        assert_eq!(manager.open_count().await, 1);
    }

    // -- secret resolution on open -------------------------------------------

    #[test]
    fn resolve_open_secret_merges_keychain_and_transient() {
        use crate::shared::engine::{SshAuth, SshConfig, TlsMode};
        let pg = |ssh: Option<SshConfig>| ConnectionParams::Postgres {
            host: "db".into(),
            port: 5432,
            database: Some("app".into()),
            user: Some("u".into()),
            tls_mode: TlsMode::Disable,
            ssh,
        };
        let pg_ssh = pg(Some(SshConfig {
            host: "bastion".into(),
            port: 22,
            user: "t".into(),
            auth: SshAuth::Agent,
        }));
        let pg_no_ssh = pg(None);

        let store = InMemorySecretStore::default();
        store.set(&db_account("id1"), "stored-pw").unwrap();
        store.set(&ssh_account("id1"), "stored-ssh").unwrap();

        // SSH connection, no transient → both keychain values are used.
        let secret = resolve_open_secret(&store, &pg_ssh, Some("id1"), &no_secrets())
            .unwrap()
            .expect("some secret");
        assert_eq!(secret.password(), Some("stored-pw"));
        assert_eq!(secret.ssh(), Some("stored-ssh"));

        // A transient password overrides the stored one (first connect / retype).
        let transient = TransientSecrets::new(Some("typed".into()), None);
        let secret = resolve_open_secret(&store, &pg_ssh, Some("id1"), &transient)
            .unwrap()
            .expect("some secret");
        assert_eq!(secret.password(), Some("typed"));
        // ssh still falls back to the keychain.
        assert_eq!(secret.ssh(), Some("stored-ssh"));

        // No id and no transient → nothing applies.
        assert!(resolve_open_secret(&store, &pg_no_ssh, None, &no_secrets())
            .unwrap()
            .is_none());

        // FIX (double-prompt): a non-tunnelled server reads the db password but
        // NOT the ssh secret — even though one is stored — so it only touches the
        // keychain once.
        let secret = resolve_open_secret(&store, &pg_no_ssh, Some("id1"), &no_secrets())
            .unwrap()
            .expect("some secret");
        assert_eq!(secret.password(), Some("stored-pw"));
        assert_eq!(secret.ssh(), None);

        // SQLite reads neither account (no keychain access / prompt at all).
        assert!(
            resolve_open_secret(&store, &sqlite_params(), Some("id1"), &no_secrets())
                .unwrap()
                .is_none()
        );
    }

    // -- read-only workspaces -----------------------------------------------

    #[tokio::test]
    async fn ensure_writable_refuses_only_read_only_handles() {
        let manager = ConnectionManager::new();
        let writable = manager
            .insert(OpenConnection::sql(FakeConnection {
                closed: Arc::new(AtomicBool::new(false)),
            }))
            .await;
        let guarded = manager
            .insert_with_mode(
                OpenConnection::sql(FakeConnection {
                    closed: Arc::new(AtomicBool::new(false)),
                }),
                true,
            )
            .await;

        assert!(!manager.is_read_only(&writable).await);
        assert!(manager.is_read_only(&guarded).await);
        assert!(manager
            .ensure_writable(&writable, "delete rows")
            .await
            .is_ok());

        let err = manager
            .ensure_writable(&guarded, "delete rows")
            .await
            .unwrap_err();
        assert!(matches!(err, AppError::ReadOnly(_)));
        assert!(err.to_string().contains("delete rows"));

        // An unknown handle is the `get_*` call's problem to report, not this
        // guard's — it must not masquerade as a read-only refusal.
        assert!(manager
            .ensure_writable(&ConnectionHandleId("ghost".into()), "delete rows")
            .await
            .is_ok());
    }

    #[tokio::test]
    async fn set_read_only_flips_a_live_session_both_ways() {
        // The rail's toggle: unlike the open path (where the saved flag is a
        // floor), an explicit user action sets the mode outright.
        let manager = ConnectionManager::new();
        let handle = manager
            .insert(OpenConnection::sql(FakeConnection {
                closed: Arc::new(AtomicBool::new(false)),
            }))
            .await;

        manager.set_read_only(&handle, true).await.expect("lock");
        assert!(manager.is_read_only(&handle).await);
        assert!(manager
            .ensure_writable(&handle, "delete rows")
            .await
            .is_err());

        manager.set_read_only(&handle, false).await.expect("unlock");
        assert!(!manager.is_read_only(&handle).await);
        assert!(manager
            .ensure_writable(&handle, "delete rows")
            .await
            .is_ok());

        // Setting the same mode twice is idempotent, not an error.
        manager.set_read_only(&handle, true).await.expect("lock");
        manager.set_read_only(&handle, true).await.expect("re-lock");
        assert!(manager.is_read_only(&handle).await);
    }

    #[tokio::test]
    async fn set_read_only_on_a_closed_handle_is_an_error() {
        let manager = ConnectionManager::new();
        let err = manager
            .set_read_only(&ConnectionHandleId("ghost".into()), true)
            .await
            .unwrap_err();
        assert!(matches!(err, AppError::NotFound(_)));
    }

    #[tokio::test]
    async fn closing_a_read_only_handle_forgets_its_mode() {
        let manager = ConnectionManager::new();
        let handle = manager
            .insert_with_mode(
                OpenConnection::sql(FakeConnection {
                    closed: Arc::new(AtomicBool::new(false)),
                }),
                true,
            )
            .await;
        close_connection(&manager, &handle).await.expect("close");
        assert!(!manager.is_read_only(&handle).await);
    }

    #[tokio::test]
    async fn a_connection_saved_read_only_opens_read_only() {
        let closed = Arc::new(AtomicBool::new(false));
        let registry = registry_with_fake(closed);
        let manager = ConnectionManager::new();
        let repo = FakeRepository::default();
        let store = InMemorySecretStore::default();
        let saved = save_connection(
            &repo,
            &store,
            SavedConnection {
                read_only: true,
                ..new_connection("Prod (read-only)")
            },
            &no_secrets(),
        )
        .expect("save");

        // Even asked for writable: the saved flag is the floor, so a renderer
        // bug cannot open a guarded connection for writing.
        let opened = open_connection(
            &repo,
            &registry,
            &store,
            &manager,
            OpenTarget::SavedId(saved.id.clone()),
            &no_secrets(),
            DEFAULT_CONNECT_TIMEOUT,
            false,
        )
        .await
        .expect("open");

        assert!(opened.read_only, "the open result reports the mode");
        assert!(manager.is_read_only(&opened.handle_id).await);
    }

    #[tokio::test]
    async fn an_ad_hoc_open_can_ask_for_read_only() {
        let closed = Arc::new(AtomicBool::new(false));
        let registry = registry_with_fake(closed);
        let manager = ConnectionManager::new();
        let repo = FakeRepository::default();
        let store = InMemorySecretStore::default();

        let opened = open_connection(
            &repo,
            &registry,
            &store,
            &manager,
            OpenTarget::Params(sqlite_params()),
            &no_secrets(),
            DEFAULT_CONNECT_TIMEOUT,
            true,
        )
        .await
        .expect("open");

        assert!(opened.read_only);
        assert!(manager.is_read_only(&opened.handle_id).await);
    }

    #[tokio::test]
    async fn a_writable_entry_opens_writable() {
        let closed = Arc::new(AtomicBool::new(false));
        let registry = registry_with_fake(closed);
        let manager = ConnectionManager::new();
        let repo = FakeRepository::default();
        let store = InMemorySecretStore::default();
        let saved =
            save_connection(&repo, &store, new_connection("Dev DB"), &no_secrets()).expect("save");

        let opened = open_connection(
            &repo,
            &registry,
            &store,
            &manager,
            OpenTarget::SavedId(saved.id),
            &no_secrets(),
            DEFAULT_CONNECT_TIMEOUT,
            false,
        )
        .await
        .expect("open");

        assert!(!opened.read_only);
        assert!(!manager.is_read_only(&opened.handle_id).await);
    }

    #[tokio::test]
    async fn a_cluster_peer_inherits_the_saved_entrys_read_only_mode() {
        // `ParamsAs` authenticates another endpoint of the SAME configured
        // server (a Redis Cluster peer), so it must not be a way around the
        // restriction.
        let closed = Arc::new(AtomicBool::new(false));
        let registry = registry_with_fake(closed);
        let manager = ConnectionManager::new();
        let repo = FakeRepository::default();
        let store = InMemorySecretStore::default();
        let saved = save_connection(
            &repo,
            &store,
            SavedConnection {
                read_only: true,
                ..new_connection("Cache (read-only)")
            },
            &no_secrets(),
        )
        .expect("save");

        let opened = open_connection(
            &repo,
            &registry,
            &store,
            &manager,
            OpenTarget::ParamsAs {
                params: sqlite_params(),
                saved_id: saved.id,
            },
            &no_secrets(),
            DEFAULT_CONNECT_TIMEOUT,
            false,
        )
        .await
        .expect("open");

        assert!(opened.read_only);
        assert!(manager.is_read_only(&opened.handle_id).await);
    }
}
