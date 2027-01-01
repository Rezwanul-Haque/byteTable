//! Tauri commands of the masked copy: resolve connections, call the use-case.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde::Serialize;
use tauri::ipc::Channel;
use tauri::State;

use crate::features::change_history::application::{record_copy, Limits};
use crate::features::change_history::commands::HistoryState;
use crate::features::connections::application::{
    self as connections, ConnectionHandleId, OpenTarget, TransientSecrets,
};
use crate::features::connections::commands::{connect_timeout, ConnectionsState};
use crate::features::connections::domain::{Env, SavedConnection};
use crate::features::settings::application as settings_app;
use crate::features::settings::commands::SettingsState;
use crate::features::settings::domain::MaskSettings;
use crate::shared::engine::{ConnectionParams, Engine, EngineConnection, QueryOptions};
use crate::shared::error::AppError;

use super::application::copy::{
    look, prepare, write, Choices, CopyResult, Ctx, DestinationView, Progress,
};
use super::application::plan::{
    inspect, plan, relations, Offered, Outcome, PlanView, Selection, Source, TablePlan,
};
use super::application::{
    check_destination, destinations, hash_key, new_database, new_file, new_params, save_new,
    servers, Destination, Server, SourceRef,
};
use super::domain::{place, Relations};

type RelationsKey = (String, String);

/// Managed state, registered in `lib.rs`.
#[derive(Default)]
pub struct SubsetState {
    /// Cancel flags by the renderer's run id.
    runs: Mutex<HashMap<String, Arc<AtomicBool>>>,
    /// A schema's tables and foreign keys, by handle and schema. Read again
    /// each time a tab opens; reading them for every keystroke in the
    /// condition box would be one catalog query per table each time.
    relations: Mutex<HashMap<RelationsKey, Arc<Relations>>>,
    /// The hash key, once read: the lock keeps two first uses from making two.
    key: tokio::sync::Mutex<Option<Vec<u8>>>,
}

impl SubsetState {
    async fn key(&self, conns: &ConnectionsState) -> Result<Vec<u8>, AppError> {
        let mut slot = self.key.lock().await;
        if let Some(k) = slot.as_ref() {
            return Ok(k.clone());
        }
        let k = hash_key(conns.secret_store())?;
        *slot = Some(k.clone());
        Ok(k)
    }

    async fn relations(
        &self,
        conn: &Arc<dyn EngineConnection>,
        handle: &ConnectionHandleId,
        schema: &str,
        fresh: bool,
    ) -> Result<Arc<Relations>, AppError> {
        let k = (handle.0.clone(), schema.to_string());
        if !fresh {
            if let Some(r) = self.relations.lock().unwrap().get(&k) {
                return Ok(Arc::clone(r));
            }
        }
        let r = Arc::new(relations(conn, schema).await?);
        let mut map = self.relations.lock().unwrap();
        // Closed workspaces leave theirs behind; a handful is plenty to keep.
        if map.len() >= 8 && !map.contains_key(&k) {
            map.clear();
        }
        map.insert(k, Arc::clone(&r));
        Ok(r)
    }
}

/// The source as saved, when it was opened from a saved connection.
struct Origin {
    engine: Engine,
    saved: Option<SavedConnection>,
    place: Option<String>,
}

impl Origin {
    fn as_ref(&self) -> SourceRef<'_> {
        SourceRef {
            id: self.saved.as_ref().map(|s| &s.id),
            engine: self.engine,
            place: self.place.clone(),
        }
    }

    fn production(&self) -> bool {
        self.saved
            .as_ref()
            .is_some_and(|s| s.env == Env::Production)
    }
}

async fn origin(
    conns: &ConnectionsState,
    handle: &ConnectionHandleId,
    schema: &str,
    all: &[SavedConnection],
) -> Result<Origin, AppError> {
    let id = conns.manager().origin(handle).await;
    let saved = id.and_then(|id| all.iter().find(|c| c.id == id).cloned());
    let place = match &saved {
        Some(s) => Some(place(&s.params, schema)),
        None => sqlite_path(conns, handle)
            .await?
            .map(|path| place(&ConnectionParams::Sqlite { path }, schema)),
    };
    let engine = conns.manager().get_sql(handle).await?.engine_info().engine;
    Ok(Origin {
        engine,
        saved,
        place,
    })
}

/// The file behind an open SQLite handle.
async fn sqlite_path(
    conns: &ConnectionsState,
    handle: &ConnectionHandleId,
) -> Result<Option<String>, AppError> {
    let conn = conns.manager().get_sql(handle).await?;
    if conn.engine_info().engine != Engine::Sqlite {
        return Ok(None);
    }
    let r = conn
        .run_query(
            "SELECT file FROM pragma_database_list WHERE name = 'main'",
            QueryOptions::default(),
        )
        .await?;
    Ok(r.rows
        .first()
        .and_then(|row| row.first())
        .and_then(|v| v.as_str())
        .filter(|p| !p.is_empty())
        .map(str::to_string))
}

/// The connection to read through. SQLite's workspace connection is shared by
/// everything on screen, so a transaction on it would take in the user's own
/// edits: the file is opened a second time instead.
async fn reader(
    conns: &ConnectionsState,
    handle: &ConnectionHandleId,
) -> Result<Arc<dyn EngineConnection>, AppError> {
    let shared = conns.manager().get_sql(handle).await?;
    match sqlite_path(conns, handle).await? {
        Some(path) => {
            let c = conns.registry().get(Engine::Sqlite)?;
            c.open(&ConnectionParams::Sqlite { path })
                .await?
                .into_sql()
                .ok_or_else(|| AppError::Invalid("That file is not a SQL database.".into()))
        }
        None => Ok(shared),
    }
}

fn masking(settings: &State<'_, SettingsState>) -> MaskSettings {
    settings_app::get_settings(settings.store())
        .map(|s| s.mask)
        .unwrap_or_default()
}

/// Open the destination, use it, and close it again whatever happened.
async fn open_destination(
    conns: &ConnectionsState,
    settings: &State<'_, SettingsState>,
    id: &str,
) -> Result<(ConnectionHandleId, Arc<dyn EngineConnection>), AppError> {
    let opened = connections::open_connection(
        conns.repository(),
        conns.registry(),
        conns.secret_store(),
        conns.manager(),
        OpenTarget::SavedId(id.to_string()),
        &TransientSecrets::new(None, None),
        connect_timeout(settings),
        false,
    )
    .await?;
    let conn = conns.manager().get_sql(&opened.handle_id).await?;
    Ok((opened.handle_id, conn))
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TableChoice {
    pub name: String,
    pub rows: Option<u64>,
}

/// The tables a copy can start from: those with a primary key. Reads the
/// schema's keys afresh.
#[tauri::command]
pub async fn subset_tables(
    conns: State<'_, ConnectionsState>,
    state: State<'_, SubsetState>,
    handle_id: ConnectionHandleId,
    schema: String,
) -> Result<Vec<TableChoice>, AppError> {
    let conn = conns.manager().get_sql(&handle_id).await?;
    let r = state.relations(&conn, &handle_id, &schema, true).await?;
    Ok(r.tables
        .iter()
        .filter(|t| !t.pk().is_empty())
        .map(|t| TableChoice {
            name: t.name.clone(),
            rows: t.rows,
        })
        .collect())
}

/// What a selection brings along, and which of its columns are sensitive.
#[tauri::command]
pub async fn subset_plan(
    conns: State<'_, ConnectionsState>,
    settings: State<'_, SettingsState>,
    state: State<'_, SubsetState>,
    handle_id: ConnectionHandleId,
    schema: String,
    selection: Selection,
) -> Result<PlanView, AppError> {
    let conn = conns.manager().get_sql(&handle_id).await?;
    let r = state.relations(&conn, &handle_id, &schema, false).await?;
    let key = state.key(&conns).await?;
    let read = reader(&conns, &handle_id).await?;
    let mut src = Source::open(&read, &schema).await?;
    let view = view(&mut src, &r, &selection, &masking(&settings), &key).await;
    src.close().await;
    view
}

async fn view(
    src: &mut Source<'_>,
    r: &Relations,
    selection: &Selection,
    cfg: &MaskSettings,
    key: &[u8],
) -> Result<PlanView, AppError> {
    let p = match plan(src, r, selection).await? {
        Outcome::Ready(p) => p,
        Outcome::Refused {
            error,
            matched,
            offered,
        } => {
            return Ok(PlanView {
                error: Some(error),
                matched,
                offered,
                ..Default::default()
            })
        }
    };
    let columns = inspect(src, r, &p, cfg, key).await?;
    let offered: Vec<Offered> = p.offered.clone();
    Ok(PlanView {
        error: None,
        matched: p.matched,
        approximate: p.approximate,
        unkeyed: p.unkeyed.clone(),
        tables: p
            .order
            .iter()
            .map(|n| {
                let h = &p.held[n];
                TablePlan {
                    table: n.clone(),
                    role: h.role,
                    via: h.via.clone(),
                    count: h.count,
                }
            })
            .collect(),
        offered,
        total: p.total,
        columns,
    })
}

/// Saved connections this source's rows may be copied into.
#[tauri::command]
pub async fn subset_destinations(
    conns: State<'_, ConnectionsState>,
    handle_id: ConnectionHandleId,
    schema: String,
) -> Result<Vec<Destination>, AppError> {
    let all = conns.repository().list()?;
    let from = origin(&conns, &handle_id, &schema, &all).await?;
    Ok(destinations(&from.as_ref(), &all))
}

/// Saved servers a new database can be made on.
#[tauri::command]
pub async fn subset_servers(
    conns: State<'_, ConnectionsState>,
    handle_id: ConnectionHandleId,
    schema: String,
) -> Result<Vec<Server>, AppError> {
    let all = conns.repository().list()?;
    let from = origin(&conns, &handle_id, &schema, &all).await?;
    Ok(servers(&from.as_ref(), &all))
}

/// Make a new, empty database and save a connection to it: `name` on the
/// server of a saved connection, or a SQLite file at `path`.
#[tauri::command]
pub async fn subset_new_database(
    conns: State<'_, ConnectionsState>,
    settings: State<'_, SettingsState>,
    server_id: Option<String>,
    path: Option<String>,
    name: String,
) -> Result<Destination, AppError> {
    let (repo, secrets) = (conns.repository(), conns.secret_store());
    match (server_id, path) {
        (Some(id), None) => {
            let all = repo.list()?;
            let (base, name, sql) = new_database(&id, &name, &all)?;
            let (opened, conn) = open_destination(&conns, &settings, &id).await?;
            let made = conn.run_query(&sql, QueryOptions::default()).await;
            let _ = connections::close_connection(conns.manager(), &opened).await;
            made?;
            save_new(repo, secrets, Some(base), &name, new_params(base, &name))
        }
        (None, Some(path)) => {
            new_file(&path)?;
            let params = ConnectionParams::Sqlite { path };
            save_new(repo, secrets, None, name.trim(), params)
        }
        _ => Err(AppError::Invalid("Choose a server or a file.".into())),
    }
}

/// What the destination already holds in the tables of the copy.
#[tauri::command]
pub async fn subset_destination(
    conns: State<'_, ConnectionsState>,
    settings: State<'_, SettingsState>,
    state: State<'_, SubsetState>,
    handle_id: ConnectionHandleId,
    schema: String,
    destination_id: String,
    tables: Vec<String>,
) -> Result<DestinationView, AppError> {
    let all = conns.repository().list()?;
    let from = origin(&conns, &handle_id, &schema, &all).await?;
    let (_, lands_in) = check_destination(&destination_id, &from.as_ref(), &all)?;
    let source = conns.manager().get_sql(&handle_id).await?;
    let r = state.relations(&source, &handle_id, &schema, false).await?;
    let (opened, dest) = open_destination(&conns, &settings, &destination_id).await?;
    let seen = look(dest.as_ref(), &lands_in, &r, &tables).await;
    let _ = connections::close_connection(conns.manager(), &opened).await;
    seen
}

/// Copy. `limits` present records the write in the destination's change
/// history. Stopping it (`subset_cancel`) changes nothing at the destination.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn subset_copy(
    conns: State<'_, ConnectionsState>,
    settings: State<'_, SettingsState>,
    history: State<'_, HistoryState>,
    state: State<'_, SubsetState>,
    handle_id: ConnectionHandleId,
    schema: String,
    destination_id: String,
    selection: Selection,
    choices: Choices,
    limits: Option<Limits>,
    run_id: String,
    on_progress: Channel<Progress>,
) -> Result<CopyResult, AppError> {
    let all = conns.repository().list()?;
    let from = origin(&conns, &handle_id, &schema, &all).await?;
    let (_, lands_in) = check_destination(&destination_id, &from.as_ref(), &all)?;
    let source = conns.manager().get_sql(&handle_id).await?;
    let r = state.relations(&source, &handle_id, &schema, false).await?;
    let key = state.key(&conns).await?;

    let cancel = Arc::new(AtomicBool::new(false));
    state
        .runs
        .lock()
        .unwrap()
        .insert(run_id.clone(), Arc::clone(&cancel));
    let progress = move |p: Progress| {
        let _ = on_progress.send(p);
    };
    let ctx = Ctx {
        cancel: &cancel,
        progress: &progress,
    };
    let run = async {
        let read = reader(&conns, &handle_id).await?;
        let Some(mut prepared) = prepare(
            &read,
            &schema,
            &r,
            &selection,
            &choices,
            from.production(),
            &masking(&settings),
            &key,
            &ctx,
        )
        .await?
        else {
            return Ok(None);
        };
        let (opened, dest) = match open_destination(&conns, &settings, &destination_id).await {
            Ok(o) => o,
            Err(e) => {
                prepared.close().await;
                return Err(e);
            }
        };
        let done = write(
            &dest,
            &lands_in,
            &r,
            &mut prepared,
            choices.mode,
            limits.map(|l| l.max_rows),
            &ctx,
        )
        .await;
        prepared.close().await;
        let _ = connections::close_connection(conns.manager(), &opened).await;
        done
    }
    .await;
    state.runs.lock().unwrap().remove(&run_id);

    let Some((mut result, copied)) = run? else {
        return Ok(CopyResult {
            cancelled: true,
            ..Default::default()
        });
    };
    if let Some(limits) = limits {
        // The copy is already committed: failing to log it is not a failed copy.
        result.entry = record_copy(&history.store, &destination_id, &lands_in, &copied, limits)
            .ok()
            .flatten();
    }
    Ok(result)
}

/// Stop a running copy. The transaction is rolled back.
#[tauri::command]
pub async fn subset_cancel(state: State<'_, SubsetState>, run_id: String) -> Result<(), AppError> {
    if let Some(flag) = state.runs.lock().unwrap().get(&run_id) {
        flag.store(true, Ordering::Relaxed);
    }
    Ok(())
}
