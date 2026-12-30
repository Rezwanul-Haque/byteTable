//! Per-db connection cache that recovers from dropped sockets.
//!
//! `MultiplexedConnection` never reconnects: once its socket dies (server
//! restart, idle timeout, laptop sleep, a `CLIENT KILL`) every later command on
//! it fails. [`DbConn`] wraps the cached connection and, on an I/O error,
//! evicts it so the next command opens a fresh one.
//!
//! Reads go further and retry once on that fresh connection, so a drop is
//! invisible. Writes and console commands are NOT retried: the server may have
//! applied the command before the socket died, and replaying an `INCR` or
//! `LPUSH` would apply it twice. Those fail once and work on the next attempt.

use std::collections::{HashMap, HashSet};

use redis::aio::{ConnectionLike, MultiplexedConnection};
use redis::{Client, Cmd, Pipeline, RedisError, RedisFuture, RedisResult, Value};
use tokio::sync::Mutex;

use crate::shared::error::AppError;

use super::error::map_connect_error;
use super::RedisKvConnection;

/// The lazily-grown cache of per-db connections.
pub(super) struct ConnCache {
    state: Mutex<CacheState>,
}

#[derive(Default)]
struct CacheState {
    connections: HashMap<u8, CachedConn>,
    /// Dbs whose session opted into replica reads. `READONLY` dies with the
    /// socket, so a reconnect has to issue it again.
    readonly: HashSet<u8>,
    next_id: u64,
}

#[derive(Clone)]
struct CachedConn {
    /// Tells this connection from its replacement, so a late failure on the
    /// old one cannot evict the new one.
    id: u64,
    conn: MultiplexedConnection,
}

impl CacheState {
    fn insert(&mut self, db: u8, conn: MultiplexedConnection) -> CachedConn {
        let cached = CachedConn {
            id: self.next_id,
            conn,
        };
        self.next_id += 1;
        self.connections.insert(db, cached.clone());
        cached
    }
}

impl ConnCache {
    /// A cache holding the already-open connection for `db`.
    pub(super) fn new(db: u8, conn: MultiplexedConnection) -> Self {
        let mut state = CacheState::default();
        state.insert(db, conn);
        Self {
            state: Mutex::new(state),
        }
    }

    /// The cached connection for `db`, opening it on first use. The lock is
    /// held across the open so concurrent callers share one connection.
    async fn get(&self, client: &Client, db: u8) -> RedisResult<CachedConn> {
        let mut state = self.state.lock().await;
        if let Some(cached) = state.connections.get(&db) {
            return Ok(cached.clone());
        }
        let mut conn = client.get_multiplexed_async_connection().await?;
        redis::cmd("SELECT")
            .arg(db)
            .query_async::<()>(&mut conn)
            .await?;
        if state.readonly.contains(&db) {
            redis::cmd("READONLY").query_async::<()>(&mut conn).await?;
        }
        Ok(state.insert(db, conn))
    }

    /// Forget connection `id` of `db`, unless it was already replaced.
    async fn evict(&self, db: u8, id: u64) {
        let mut state = self.state.lock().await;
        if state.connections.get(&db).is_some_and(|c| c.id == id) {
            state.connections.remove(&db);
        }
    }

    /// Remember whether `db`'s session is in `READONLY` mode.
    pub(super) async fn set_readonly(&self, db: u8, on: bool) {
        let mut state = self.state.lock().await;
        if on {
            state.readonly.insert(db);
        } else {
            state.readonly.remove(&db);
        }
    }

    pub(super) async fn clear(&self) {
        self.state.lock().await.connections.clear();
    }
}

/// A connection bound to one logical db (see the module docs).
pub(super) struct DbConn<'c> {
    owner: &'c RedisKvConnection,
    db: u8,
    cached: CachedConn,
    retry: bool,
}

impl RedisKvConnection {
    /// A connection bound to `db` for writes and console commands: a dropped
    /// socket surfaces as an error, and the next call reconnects.
    pub(super) async fn conn_for(&self, db: u8) -> Result<DbConn<'_>, AppError> {
        self.db_conn(db, false).await
    }

    /// A connection bound to `db` for commands that are safe to repeat: a
    /// dropped socket is replaced and the command retried once.
    pub(super) async fn read_conn_for(&self, db: u8) -> Result<DbConn<'_>, AppError> {
        self.db_conn(db, true).await
    }

    async fn db_conn(&self, db: u8, retry: bool) -> Result<DbConn<'_>, AppError> {
        let cached = self
            .connections
            .get(&self.client, db)
            .await
            .map_err(map_connect_error)?;
        Ok(DbConn {
            owner: self,
            db,
            cached,
            retry,
        })
    }
}

impl DbConn<'_> {
    /// React to a failed command. `Ok` means the connection was replaced and
    /// the command should be sent again.
    async fn recover(&mut self, err: RedisError) -> RedisResult<()> {
        // No response timeout is configured, so every I/O error (including an
        // OS-level `TimedOut`) means the socket itself is gone.
        if !err.is_io_error() {
            return Err(err);
        }
        let cache = &self.owner.connections;
        cache.evict(self.db, self.cached.id).await;
        if !self.retry {
            return Err(err);
        }
        self.cached = cache.get(&self.owner.client, self.db).await?;
        Ok(())
    }
}

impl ConnectionLike for DbConn<'_> {
    fn req_packed_command<'a>(&'a mut self, cmd: &'a Cmd) -> RedisFuture<'a, Value> {
        Box::pin(async move {
            match self.cached.conn.req_packed_command(cmd).await {
                Ok(value) => Ok(value),
                Err(err) => {
                    self.recover(err).await?;
                    self.cached.conn.req_packed_command(cmd).await
                }
            }
        })
    }

    fn req_packed_commands<'a>(
        &'a mut self,
        cmd: &'a Pipeline,
        offset: usize,
        count: usize,
    ) -> RedisFuture<'a, Vec<Value>> {
        Box::pin(async move {
            match self
                .cached
                .conn
                .req_packed_commands(cmd, offset, count)
                .await
            {
                Ok(values) => Ok(values),
                Err(err) => {
                    self.recover(err).await?;
                    self.cached
                        .conn
                        .req_packed_commands(cmd, offset, count)
                        .await
                }
            }
        })
    }

    fn get_db(&self) -> i64 {
        i64::from(self.db)
    }
}
