//! Use-cases of the masked copy: where it may go, what comes along
//! ([`plan`]), and the copy itself ([`copy`]).

pub mod copy;
pub mod plan;

#[cfg(test)]
mod tests;

use serde::Serialize;

use crate::features::connections::application::{copy_secrets, save_connection, TransientSecrets};
use crate::features::connections::domain::{Env, SavedConnection};
use crate::features::connections::ports::ConnectionRepository;
use crate::features::connections::secrets::SecretStore;
use crate::shared::engine::{ConnectionParams, Engine};
use crate::shared::error::AppError;

use super::domain::sql::{hex, unhex};
use super::domain::{can_receive, database_name, landing_schema, place, server, with_database};

/// The keychain account holding this installation's hash key.
const KEY_ACCOUNT: &str = "masked-copy:key";

/// The key made-up values are derived with: created on first use, then the
/// same for as long as the keychain keeps it.
pub fn hash_key(secrets: &dyn SecretStore) -> Result<Vec<u8>, AppError> {
    if let Some(key) = secrets.get(KEY_ACCOUNT)?.as_deref().and_then(unhex) {
        if key.len() == 32 {
            return Ok(key);
        }
    }
    let key: [u8; 32] = rand::random();
    secrets.set(KEY_ACCOUNT, &hex(&key))?;
    Ok(key.to_vec())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Destination {
    pub id: String,
    pub name: String,
    pub env: Env,
    pub engine: Engine,
    pub schema: String,
}

/// Why `conn` cannot receive a copy from `source`, or the schema it lands in.
///
/// A saved label is not enough: a second connection to the source's own
/// database, or to one that is saved as production under another name, is
/// refused too.
fn landing(
    conn: &SavedConnection,
    source: &SourceRef<'_>,
    all: &[SavedConnection],
) -> Result<String, String> {
    if conn.env == Env::Production {
        return Err("A production connection cannot receive a copy.".into());
    }
    if !can_receive(conn.engine) {
        return Err(format!(
            "A copy cannot be written to {}.",
            conn.engine.display_name()
        ));
    }
    if conn.read_only {
        return Err("This connection is saved as read-only.".into());
    }
    let schema = landing_schema(&conn.params)
        .ok_or("Save a database name on this connection first, so the copy has a place to go.")?;
    let here = place(&conn.params, &schema);
    if source.place.as_deref() == Some(&here) || source.id == Some(&conn.id) {
        return Err("This is the database the rows come from.".into());
    }
    let live = all.iter().filter(|c| c.env == Env::Production).any(|c| {
        // Without a database of its own, a MySQL connection reaches them all.
        let s = landing_schema(&c.params).unwrap_or_else(|| schema.clone());
        place(&c.params, &s) == here
    });
    if live {
        return Err("This is the same database as one saved as production.".into());
    }
    Ok(schema)
}

/// The connection the rows come from.
pub struct SourceRef<'a> {
    pub id: Option<&'a String>,
    pub engine: Engine,
    pub place: Option<String>,
}

/// Every saved connection a copy may be written to: local ones first, and
/// among those the source's own engine, where no type has to be converted.
pub fn destinations(source: &SourceRef<'_>, all: &[SavedConnection]) -> Vec<Destination> {
    let mut out: Vec<Destination> = all
        .iter()
        .filter_map(|c| {
            landing(c, source, all).ok().map(|schema| Destination {
                id: c.id.clone(),
                name: c.name.clone(),
                env: c.env,
                engine: c.engine,
                schema,
            })
        })
        .collect();
    out.sort_by_key(|d| (d.env != Env::Dev, d.engine != source.engine));
    out
}

/// The same test for one connection, as an error. Called before anything is
/// opened, so a refused destination is never even connected to.
pub fn check_destination<'c>(
    id: &str,
    source: &SourceRef<'_>,
    all: &'c [SavedConnection],
) -> Result<(&'c SavedConnection, String), AppError> {
    let conn = all
        .iter()
        .find(|c| c.id == id)
        .ok_or_else(|| AppError::NotFound(format!("saved connection '{id}'")))?;
    landing(conn, source, all)
        .map(|schema| (conn, schema))
        .map_err(AppError::Invalid)
}

/// A saved server a new, empty database can be made on.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Server {
    pub id: String,
    pub name: String,
    pub env: Env,
    pub engine: Engine,
}

fn can_host(c: &SavedConnection, all: &[SavedConnection]) -> bool {
    let here = server(&c.params);
    here.is_some()
        && can_receive(c.engine)
        && c.env != Env::Production
        && !c.read_only
        && !all
            .iter()
            .any(|p| p.env == Env::Production && server(&p.params) == here)
}

/// Servers a database may be made on: never one that holds production, even
/// when reached through a connection saved as something else.
pub fn servers(source: &SourceRef<'_>, all: &[SavedConnection]) -> Vec<Server> {
    let mut out: Vec<Server> = all
        .iter()
        .filter(|c| can_host(c, all))
        .map(|c| Server {
            id: c.id.clone(),
            name: c.name.clone(),
            env: c.env,
            engine: c.engine,
        })
        .collect();
    out.sort_by_key(|s| (s.env != Env::Dev, s.engine != source.engine));
    out
}

/// The connection to make database `name` through, and the statement that
/// makes it.
pub fn new_database<'c>(
    id: &str,
    name: &str,
    all: &'c [SavedConnection],
) -> Result<(&'c SavedConnection, String, String), AppError> {
    let base = all
        .iter()
        .find(|c| c.id == id)
        .ok_or_else(|| AppError::NotFound(format!("saved connection '{id}'")))?;
    if !can_host(base, all) {
        return Err(AppError::Invalid(
            "A database cannot be created on this server from here.".into(),
        ));
    }
    let name = checked_name(name)?;
    let sql = format!(
        "CREATE DATABASE {}",
        super::domain::sql::ident(base.engine, name)
    );
    Ok((base, name.to_string(), sql))
}

fn checked_name(name: &str) -> Result<&str, AppError> {
    database_name(name).ok_or_else(|| {
        AppError::Invalid(
            "Use letters, digits, - and _ in the name, starting with a letter.".into(),
        )
    })
}

/// A new, empty SQLite file. An existing file is never opened or replaced.
pub fn new_file(path: &str) -> Result<(), AppError> {
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map(|_| ())
        .map_err(|e| match e.kind() {
            std::io::ErrorKind::AlreadyExists => AppError::Invalid(format!(
                "'{path}' already exists. Choose another name, or open that file as a connection."
            )),
            _ => AppError::Io(e.to_string()),
        })
}

/// Save a connection to the database just made: a copy of `base` with its
/// sign-in, or a plain file.
pub fn save_new(
    repository: &dyn ConnectionRepository,
    secrets: &dyn SecretStore,
    base: Option<&SavedConnection>,
    name: &str,
    params: ConnectionParams,
) -> Result<Destination, AppError> {
    let saved = save_connection(
        repository,
        secrets,
        SavedConnection {
            id: String::new(),
            name: name.to_string(),
            engine: params.engine(),
            env: base.map_or(Env::Dev, |b| b.env),
            color: base.and_then(|b| b.color.clone()),
            project: base.and_then(|b| b.project.clone()),
            read_only: false,
            created_at: None,
            params,
        },
        &TransientSecrets::new(None, None),
    )?;
    if let Some(b) = base {
        copy_secrets(secrets, &saved.params, &b.id, &saved.id)?;
    }
    Ok(Destination {
        schema: landing_schema(&saved.params).unwrap_or_default(),
        id: saved.id,
        name: saved.name,
        env: saved.env,
        engine: saved.engine,
    })
}

/// The new database's connection settings.
pub fn new_params(base: &SavedConnection, name: &str) -> ConnectionParams {
    with_database(&base.params, name)
}
