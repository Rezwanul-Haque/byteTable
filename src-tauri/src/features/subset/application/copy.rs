//! The copy itself: read the planned rows, replace values in memory, then
//! write everything to the destination in one transaction.
//!
//! A real value of a replaced column never leaves memory. A slice is read and
//! replaced whole before the first statement is sent to the destination. A
//! whole database may not fit in memory, so it is streamed: a few hundred rows
//! at a time are read, replaced, then written, inside one transaction on each
//! side.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use serde::{Deserialize, Serialize};

use crate::features::change_history::application::CopiedTable;
use crate::features::settings::domain::MaskSettings;
use crate::shared::engine::{Engine, EngineConnection, PinnedSession, QueryOptions, QueryResult};
use crate::shared::error::AppError;

use super::super::domain::fake::{fake, MAX_LEVEL};
use super::super::domain::sql::{
    after_key, cell, create_indexes, create_table, ident, idents, key_in, key_string, lit,
    string_lit, table_ref, Cell,
};
use super::super::domain::types::Ty;
use super::super::domain::{
    can_fake, default_rule, kind_of, Col, Fk, Kind, Relations, Rule, Rules, Table,
};
use super::plan::{
    base_levels, column_id, count_of, free_cols, sample, select_keys, typed, Extent, Kinds,
    Outcome, Page, Plan, PlanError, Selection, Source, KEY_BATCH,
};

/// One INSERT holds at most this many rows, and about this much text.
const INSERT_ROWS: usize = 200;
const INSERT_BYTES: usize = 512 * 1024;
/// Rows read at a time when streaming a whole table.
const PAGE_ROWS: usize = 500;
/// Rows looked at per table to recognise sensitive columns when streaming.
const STREAM_SAMPLE: usize = 300;
/// Rows of each table sent back to show what was written.
const PEEK_ROWS: usize = 5;
const PEEK_CHARS: usize = 200;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    /// Empty each table of the copy first.
    Replace,
    /// Skip rows whose key is already there.
    Add,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Choices {
    pub mode: Mode,
    /// Rules the user changed. Every other column follows its default.
    #[serde(default)]
    pub rules: Rules,
    /// What each column was detected as when the user looked at it, so its
    /// made-up values keep the shape they were shown.
    #[serde(default)]
    pub kinds: Kinds,
    /// "I understand real production values will be written to this machine".
    #[serde(default)]
    pub acknowledged: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Stage {
    Reading,
    Writing,
    Done,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub stage: Stage,
    pub table: String,
    pub written: usize,
    pub skipped: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TableResult {
    pub table: String,
    pub written: usize,
    pub skipped: usize,
    pub columns: Vec<String>,
    /// Columns whose values are not the real ones.
    pub replaced: Vec<String>,
    /// The first few rows, as written.
    pub rows: Vec<Vec<Option<String>>>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CopyResult {
    pub cancelled: bool,
    pub tables: Vec<TableResult>,
    pub total: usize,
    pub masked: usize,
    /// Foreign keys in the copied tables that point at no row.
    pub broken: usize,
    /// The change-history entry, when the copy was recorded.
    pub entry: Option<String>,
}

pub struct Ctx<'a> {
    pub cancel: &'a AtomicBool,
    pub progress: &'a (dyn Fn(Progress) + Send + Sync),
}

impl Ctx<'_> {
    fn stopped(&self) -> bool {
        self.cancel.load(Ordering::Relaxed)
    }

    fn say(&self, stage: Stage, table: &str, written: usize, skipped: usize) {
        (self.progress)(Progress {
            stage,
            table: table.into(),
            written,
            skipped,
        });
    }
}

/// `Ok(None)`: the user stopped it.
type Step<T> = Result<Option<T>, AppError>;

// ---- reading and replacing --------------------------------------------------

/// One table's rows on their way, already safe to write.
pub struct Load {
    pub table: String,
    pub cols: Vec<Col>,
    pub rows: Vec<Vec<Cell>>,
}

pub struct Prepared<'a> {
    pub order: Vec<String>,
    pub masked: usize,
    treat: Treatment,
    feed: Feed<'a>,
}

/// What happens to each column's values.
struct Treatment {
    rules: HashMap<String, Rule>,
    kinds: Kinds,
    levels: HashMap<Option<Kind>, u8>,
    key: Vec<u8>,
}

enum Feed<'a> {
    /// Everything, already replaced.
    Loaded(HashMap<String, Load>),
    Stream {
        src: Source<'a>,
        plan: Plan,
    },
}

/// Where reading a table has got to.
#[derive(Default)]
struct Cursor {
    at: usize,
    last: Option<Vec<Cell>>,
    done: bool,
}

impl Prepared<'_> {
    /// Release the source. Must be called whatever became of the copy.
    pub async fn close(self) {
        if let Feed::Stream { src, .. } = self.feed {
            src.close().await;
        }
    }

    /// The next rows of a table, already replaced. `None` when there are no
    /// more.
    async fn next(
        &mut self,
        r: &Relations,
        name: &str,
        cur: &mut Cursor,
    ) -> Result<Option<Load>, AppError> {
        let (src, plan) = match &mut self.feed {
            Feed::Loaded(all) => return Ok(all.remove(name)),
            Feed::Stream { src, plan } => (src, plan),
        };
        if cur.done {
            return Ok(None);
        }
        let t = r.table(name).expect("planned tables are known");
        let cols: Vec<&Col> = t.columns.iter().collect();
        let key_at: Vec<usize> = t
            .key
            .iter()
            .filter_map(|k| cols.iter().position(|c| &c.name == k))
            .collect();
        let key_of =
            |row: &Vec<Cell>| -> Vec<Cell> { key_at.iter().map(|i| row[*i].clone()).collect() };
        let types = typed(t, &t.key);
        let rows = if t.key.is_empty() {
            // Nothing to page by, so in one go. The plan keeps these short, or
            // takes the first so many in the order it followed them.
            cur.done = true;
            let by = r.loose_order(t);
            let page = match plan.extent {
                Extent::Newest(n) => Some(Page {
                    by: &by,
                    newest: true,
                    n,
                }),
                _ => None,
            };
            src.read(name, &cols, None, page).await?
        } else if plan.extent == Extent::All {
            let cond = cur.last.as_ref().map(|k| after_key(r.engine, &types, k));
            let page = Page {
                by: &t.key,
                newest: false,
                n: PAGE_ROWS,
            };
            let mut rows = src.read(name, &cols, cond.as_deref(), Some(page)).await?;
            cur.done = rows.len() < PAGE_ROWS;
            // Some engines compare a time with its own printed form and call it
            // later, which would read the last row again.
            let mut seen: HashSet<String> = cur.last.iter().map(|k| key_string(k)).collect();
            rows.retain(|row| seen.insert(key_string(&key_of(row))));
            match rows.last() {
                Some(row) => cur.last = Some(key_of(row)),
                None => cur.done = true,
            }
            rows
        } else {
            let keys = &plan.held[name].keys;
            let chunk = &keys[cur.at..keys.len().min(cur.at + KEY_BATCH)];
            cur.at += chunk.len();
            cur.done = cur.at >= keys.len();
            if chunk.is_empty() {
                return Ok(None);
            }
            src.read(name, &cols, Some(&key_in(r.engine, &types, chunk)), None)
                .await?
        };
        if rows.is_empty() {
            return Ok(None);
        }
        let mut load = Load {
            table: name.to_string(),
            cols: t.columns.clone(),
            rows,
        };
        self.treat.apply(&mut load);
        Ok(Some(load))
    }

    fn replaced(&self, t: &Table) -> Vec<String> {
        t.columns
            .iter()
            .filter(|c| {
                self.treat
                    .rules
                    .get(&column_id(&t.name, &c.name))
                    .is_some_and(|r| *r != Rule::Keep)
            })
            .map(|c| c.name.clone())
            .collect()
    }
}

impl Treatment {
    fn apply(&self, load: &mut Load) {
        for i in 0..load.cols.len() {
            let id = column_id(&load.table, &load.cols[i].name);
            match self.rules.get(&id) {
                Some(Rule::Fake) => {
                    let k = self.kinds.get(&id).copied();
                    let level = self.levels.get(&k).copied().unwrap_or(0);
                    let c = load.cols[i].clone();
                    for row in &mut load.rows {
                        row[i] = fake(&self.key, &row[i], k, &c, level);
                    }
                }
                Some(Rule::Blank) => {
                    for row in &mut load.rows {
                        row[i] = Cell::Null;
                    }
                }
                _ => {}
            }
        }
    }
}

fn refusal(e: PlanError) -> AppError {
    AppError::Invalid(match e {
        PlanError::Statement => "Only a condition goes here, not a statement.".into(),
        PlanError::Condition { message } => return AppError::Database(message),
        PlanError::TooBig { total, max, .. } => format!(
            "This copy would be {total} rows. The limit is {max}. Take fewer rows or leave a table \
             out."
        ),
    })
}

/// Work out the plan and what happens to each column, and read the rows: all
/// of them for a slice, as they are written for a whole database.
#[allow(clippy::too_many_arguments)]
pub async fn prepare<'a>(
    conn: &'a Arc<dyn EngineConnection>,
    schema: &str,
    r: &Relations,
    sel: &Selection,
    choices: &Choices,
    production: bool,
    cfg: &MaskSettings,
    key: &[u8],
    ctx: &Ctx<'_>,
) -> Step<Prepared<'a>> {
    let mut src = Source::open(conn, schema).await?;
    if !sel.whole {
        let read = read_all(&mut src, r, sel, ctx).await;
        src.close().await;
        let Some((plan, mut loads)) = read? else {
            return Ok(None);
        };
        // Every row is here, so detection sees more than the sample did: a
        // column that turns out to hold emails is replaced even if step 3
        // missed it.
        let (rules, kinds) = settle(r, &loads, choices, production, cfg)?;
        let mut treat = Treatment {
            levels: base_levels(r, &plan.order, &kinds),
            rules,
            kinds,
            key: key.to_vec(),
        };
        separate(r, &loads, &mut treat)?;
        for load in &mut loads {
            treat.apply(load);
        }
        return Ok(Some(Prepared {
            masked: treat.masked(),
            order: plan.order,
            treat,
            feed: Feed::Loaded(loads.into_iter().map(|l| (l.table.clone(), l)).collect()),
        }));
    }
    match start_stream(&mut src, r, sel, choices, production, cfg, key).await {
        Ok((plan, treat)) => Ok(Some(Prepared {
            masked: treat.masked(),
            order: plan.order.clone(),
            treat,
            feed: Feed::Stream { src, plan },
        })),
        Err(e) => {
            src.close().await;
            Err(e)
        }
    }
}

async fn start_stream(
    src: &mut Source<'_>,
    r: &Relations,
    sel: &Selection,
    choices: &Choices,
    production: bool,
    cfg: &MaskSettings,
    key: &[u8],
) -> Result<(Plan, Treatment), AppError> {
    let plan = match super::plan::plan(src, r, sel).await? {
        Outcome::Ready(p) => p,
        Outcome::Refused { error, .. } => return Err(refusal(error)),
    };
    let mut looks = Vec::new();
    for name in &plan.order {
        let t = r.table(name).expect("planned tables are known");
        let cols: Vec<&Col> = t.columns.iter().collect();
        looks.push(Load {
            table: name.clone(),
            rows: sample(src, &plan, t, &cols, STREAM_SAMPLE).await?,
            cols: t.columns.clone(),
        });
    }
    let (rules, kinds) = settle(r, &looks, choices, production, cfg)?;
    let treat = Treatment {
        levels: base_levels(r, &plan.order, &kinds),
        rules,
        kinds,
        key: key.to_vec(),
    };
    Ok((plan, treat))
}

impl Treatment {
    fn masked(&self) -> usize {
        self.rules.values().filter(|r| **r != Rule::Keep).count()
    }
}

/// The rule each column follows, and what it was detected as.
fn settle(
    r: &Relations,
    loads: &[Load],
    choices: &Choices,
    production: bool,
    cfg: &MaskSettings,
) -> Result<(HashMap<String, Rule>, Kinds), AppError> {
    let mut kinds: Kinds = HashMap::new();
    let mut rules: HashMap<String, Rule> = HashMap::new();
    let mut kept = Vec::new();
    for load in loads {
        let t = r.table(&load.table).expect("planned tables are known");
        for c in free_cols(r, t) {
            let id = column_id(&load.table, &c.name);
            let at = load.cols.iter().position(|x| x.name == c.name);
            let kind = choices
                .kinds
                .get(&id)
                .copied()
                .or_else(|| kind_of(c, load.rows.iter().filter_map(|row| row.get(at?)), cfg));
            let rule = choices
                .rules
                .get(&id)
                .copied()
                .unwrap_or_else(|| default_rule(c, kind));
            match rule {
                Rule::Blank if !c.nullable => {
                    return Err(AppError::Invalid(format!(
                        "{id} needs a value, so it cannot be left empty."
                    )))
                }
                Rule::Fake if !can_fake(c) => {
                    return Err(AppError::Invalid(format!(
                        "{id} is of type {}, which takes no made-up value. Leave it empty or \
                         copy it as it is.",
                        c.data_type
                    )))
                }
                Rule::Keep if kind.is_some() => kept.push(id.clone()),
                _ => {}
            }
            if let Some(k) = kind {
                kinds.insert(id.clone(), k);
            }
            rules.insert(id, rule);
        }
    }
    if production && !kept.is_empty() && !choices.acknowledged {
        return Err(AppError::Invalid(format!(
            "{} would be copied with real production values. Confirm that first.",
            kept.join(", ")
        )));
    }
    Ok((rules, kinds))
}

async fn read_all(
    src: &mut Source<'_>,
    r: &Relations,
    sel: &Selection,
    ctx: &Ctx<'_>,
) -> Step<(Plan, Vec<Load>)> {
    let plan = match super::plan::plan(src, r, sel).await? {
        Outcome::Ready(p) => p,
        Outcome::Refused { error, .. } => return Err(refusal(error)),
    };
    let mut loads = Vec::new();
    for name in &plan.order {
        ctx.say(Stage::Reading, name, 0, 0);
        let t = r.table(name).expect("planned tables are known");
        let cols: Vec<&Col> = t.columns.iter().collect();
        let key_at: Vec<usize> = t
            .key
            .iter()
            .filter_map(|k| cols.iter().position(|c| &c.name == k))
            .collect();
        let keys = &plan.held[name].keys;
        let mut by_key: HashMap<String, Vec<Cell>> = HashMap::with_capacity(keys.len());
        for chunk in keys.chunks(KEY_BATCH) {
            if ctx.stopped() {
                return Ok(None);
            }
            let cond = key_in(r.engine, &typed(t, &t.key), chunk);
            for row in src.read(name, &cols, Some(&cond), None).await? {
                let k: Vec<Cell> = key_at.iter().map(|i| row[*i].clone()).collect();
                by_key.insert(key_string(&k), row);
            }
        }
        loads.push(Load {
            table: name.clone(),
            cols: t.columns.clone(),
            // In the plan's order: newest first.
            rows: keys
                .iter()
                .filter_map(|k| by_key.remove(&key_string(k)))
                .collect(),
        });
    }
    Ok(Some((plan, loads)))
}

/// When two different values in a unique column would become the same one,
/// every column of that kind gets a longer code: the same value must still
/// match itself in other tables.
fn separate(r: &Relations, loads: &[Load], treat: &mut Treatment) -> Result<(), AppError> {
    let Treatment {
        rules,
        kinds,
        levels,
        key,
    } = treat;
    let faked = |load: &Load, i: usize| {
        let id = column_id(&load.table, &load.cols[i].name);
        rules.get(&id) == Some(&Rule::Fake)
    };
    let kind = |load: &Load, i: usize| {
        kinds
            .get(&column_id(&load.table, &load.cols[i].name))
            .copied()
    };
    // Settle the levels before touching a row.
    for load in loads.iter() {
        let t = r.table(&load.table).expect("planned tables are known");
        for (i, c) in load.cols.iter().enumerate() {
            if !faked(load, i) || !t.unique.contains(&c.name) {
                continue;
            }
            let k = kind(load, i);
            loop {
                let level = levels.get(&k).copied().unwrap_or(0);
                let made: HashMap<&str, String> = load
                    .rows
                    .iter()
                    .filter_map(|row| Some((row[i].text().filter(|v| !v.is_empty())?, &row[i])))
                    .map(|(text, v)| {
                        let out = fake(key, v, k, c, level);
                        (text, out.text().unwrap_or("").to_lowercase())
                    })
                    .collect();
                let distinct: HashSet<&String> = made.values().collect();
                if distinct.len() == made.len() {
                    break;
                }
                if level >= MAX_LEVEL {
                    return Err(AppError::Invalid(format!(
                        "{} must stay unique, and this type has too few made-up values for {} \
                         rows. Copy it as it is, or leave it empty.",
                        column_id(&load.table, &c.name),
                        made.len()
                    )));
                }
                levels.insert(k, level + 1);
            }
        }
    }
    Ok(())
}

// ---- the destination --------------------------------------------------------

/// A table of the copy as the destination has it, or will.
pub struct Target {
    /// Its name there.
    pub name: String,
    pub exists: bool,
    pub table: Table,
    /// Source columns the destination has no place for.
    pub missing: Vec<String>,
    /// Foreign keys of tables outside the copy that point at this one.
    pub outside: Vec<(String, Vec<String>)>,
}

fn catalog_schema(engine: Engine) -> &'static str {
    match engine {
        Engine::Mssql => "sys",
        _ => "information_schema",
    }
}

/// Columns the destination computes itself, which refuse a value.
async fn generated(
    conn: &dyn EngineConnection,
    schema: &str,
    table: &str,
) -> Result<HashSet<String>, AppError> {
    let e = conn.engine_info().engine;
    let (s, t) = (string_lit(e, schema), string_lit(e, table));
    let cat = catalog_schema(e);
    let sql = match e {
        Engine::Postgres => format!(
            "SELECT column_name::text FROM {cat}.columns WHERE table_schema = {s} \
             AND table_name = {t} AND is_generated = 'ALWAYS'"
        ),
        Engine::Mysql => format!(
            "SELECT CAST(column_name AS CHAR) FROM {cat}.columns WHERE table_schema = {s} \
             AND table_name = {t} AND generation_expression <> ''"
        ),
        // 189 is rowversion.
        Engine::Mssql => format!(
            "SELECT name FROM {cat}.columns WHERE object_id = OBJECT_ID({}) \
             AND (is_computed = 1 OR system_type_id = 189 OR generated_always_type <> 0)",
            string_lit(e, &table_ref(e, schema, table))
        ),
        // SQLite leaves generated columns out of the metadata.
        _ => return Ok(HashSet::new()),
    };
    let r = conn
        .run_query(
            &sql,
            QueryOptions {
                row_limit: 2000,
                schema: None,
            },
        )
        .await?;
    Ok(r.rows
        .iter()
        .filter_map(|row| row.first()?.as_str().map(str::to_string))
        .collect())
}

/// How each table of the copy looks at the destination. Read before a session
/// is pinned: SQL Server's session holds its connection's only client.
pub async fn targets(
    conn: &dyn EngineConnection,
    schema: &str,
    r: &Relations,
    order: &[String],
) -> Result<Vec<Target>, AppError> {
    let engine = conn.engine_info().engine;
    let there: Vec<String> = conn
        .list_tables(schema)
        .await?
        .into_iter()
        .map(|t| t.name)
        .collect();
    let find = |want: &str| {
        there
            .iter()
            .find(|n| *n == want)
            .or_else(|| there.iter().find(|n| n.eq_ignore_ascii_case(want)))
            .cloned()
    };
    let mut out = Vec::new();
    for name in order {
        let src = r
            .table(name)
            .ok_or_else(|| AppError::NotFound(format!("table '{name}'")))?;
        let Some(at) = find(name) else {
            let referenced = r.referenced_cols(name);
            let mut table = src.clone();
            if r.engine != engine {
                for c in &mut table.columns {
                    let in_key = src.is_key_col(&c.name) || referenced.contains(&c.name);
                    c.ty = Ty::parse(engine, &c.ty.nearest(engine, in_key));
                }
            }
            out.push(Target {
                name: name.clone(),
                exists: false,
                table,
                missing: Vec::new(),
                outside: Vec::new(),
            });
            continue;
        };
        let meta = conn.table_meta(schema, &at).await?;
        let mut table = Table::new(engine, &at, &meta, None);
        let skip = generated(conn, schema, &at).await?;
        table.columns.retain(|c| !skip.contains(&c.name));
        let has = |c: &str| table.columns.iter().any(|x| x.name.eq_ignore_ascii_case(c));
        let missing: Vec<String> = src
            .columns
            .iter()
            .filter(|c| !has(&c.name) && !skip.contains(&c.name))
            .map(|c| c.name.clone())
            .collect();
        if let Some(k) = src.key.iter().find(|k| missing.contains(k)) {
            return Err(AppError::Invalid(format!(
                "\"{at}\" at the destination has no column {k}, which the copy needs to tell \
                 rows apart."
            )));
        }
        let inside = |t: &str| order.iter().any(|o| o.eq_ignore_ascii_case(t));
        out.push(Target {
            name: at,
            exists: true,
            missing,
            outside: meta
                .referenced_by
                .iter()
                .filter(|f| !inside(&f.table))
                .map(|f| (f.table.clone(), f.columns.clone()))
                .collect(),
            table,
        });
    }
    Ok(out)
}

/// `SELECT COUNT(*)` of the rows outside the copy that point into a table.
fn outside_sql(engine: Engine, schema: &str, table: &str, cols: &[String]) -> String {
    let set = cols
        .iter()
        .map(|c| format!("{} IS NOT NULL", ident(engine, c)))
        .collect::<Vec<_>>()
        .join(" AND ");
    format!(
        "SELECT COUNT(*) FROM {} WHERE {set}",
        table_ref(engine, schema, table)
    )
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Existing {
    pub table: String,
    pub exists: bool,
    pub rows: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Blocker {
    /// The table outside the copy.
    pub table: String,
    /// The copied table it points at.
    pub points_at: String,
    pub rows: usize,
}

/// What the destination holds now, for step 4's notes.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DestinationView {
    pub tables: Vec<Existing>,
    /// `table.column` with no place at the destination.
    pub missing: Vec<String>,
    /// Rows outside the copy that stop a Replace: emptying the tables they
    /// point at would break them, or delete them too.
    pub blockers: Vec<Blocker>,
}

pub async fn look(
    conn: &dyn EngineConnection,
    schema: &str,
    r: &Relations,
    order: &[String],
) -> Result<DestinationView, AppError> {
    let e = conn.engine_info().engine;
    let count = |sql: String| async move {
        conn.run_query(
            &sql,
            QueryOptions {
                row_limit: 1,
                schema: Some(schema.to_string()),
            },
        )
        .await
        .map(|r| count_of(&r))
    };
    let mut view = DestinationView {
        tables: Vec::new(),
        missing: Vec::new(),
        blockers: Vec::new(),
    };
    for (t, name) in targets(conn, schema, r, order).await?.iter().zip(order) {
        let rows = if t.exists {
            count(format!(
                "SELECT COUNT(*) FROM {}",
                table_ref(e, schema, &t.name)
            ))
            .await?
        } else {
            0
        };
        view.missing
            .extend(t.missing.iter().map(|c| column_id(&t.name, c)));
        if rows > 0 {
            for (outside, cols) in &t.outside {
                let n = count(outside_sql(e, schema, outside, cols)).await?;
                if n > 0 {
                    view.blockers.push(Blocker {
                        table: outside.clone(),
                        points_at: t.name.clone(),
                        rows: n,
                    });
                }
            }
        }
        view.tables.push(Existing {
            table: name.clone(),
            exists: t.exists,
            rows,
        });
    }
    Ok(view)
}

// ---- writing ----------------------------------------------------------------

/// Up to `max` rows and one more, which says there were too many to keep.
fn some_rows(e: Engine, table: &str, max: usize) -> String {
    if e == Engine::Mssql {
        format!("SELECT TOP ({}) * FROM {table}", max + 1)
    } else {
        format!("SELECT * FROM {table} LIMIT {}", max + 1)
    }
}

fn nothing() -> QueryResult {
    QueryResult {
        columns: vec![],
        rows: vec![],
        row_count: 0,
        truncated: false,
        elapsed_ms: 0,
    }
}

struct Writer<'a, 'c> {
    s: Box<dyn PinnedSession + 'c>,
    e: Engine,
    schema: &'a str,
    ctx: &'a Ctx<'a>,
    /// Every table already at the destination.
    there: Vec<String>,
    /// Tables created outside the transaction, to drop if it fails.
    created: Vec<String>,
}

fn at_table(table: &str, e: AppError) -> AppError {
    AppError::Database(format!(
        "Copying into \"{table}\" failed, so nothing was changed. {e}"
    ))
}

impl Writer<'_, '_> {
    async fn run(&mut self, sql: &str) -> Result<QueryResult, AppError> {
        self.s.query(sql, 1).await
    }

    fn tref(&self, table: &str) -> String {
        table_ref(self.e, self.schema, table)
    }

    async fn undo(&mut self) {
        let _ = self
            .run(if self.e == Engine::Mssql {
                "IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION"
            } else {
                "ROLLBACK"
            })
            .await;
        // MySQL commits a CREATE TABLE on the spot, so it is taken back here.
        if !self.created.is_empty() {
            let _ = self.run("SET foreign_key_checks = 0").await;
            for t in std::mem::take(&mut self.created) {
                let sql = format!("DROP TABLE {}", self.tref(&t));
                let _ = self.run(&sql).await;
            }
        }
    }
}

/// Write the prepared rows. All or nothing: any error, or the user stopping
/// it, leaves the destination as it was.
#[allow(clippy::too_many_arguments)]
pub async fn write(
    conn: &Arc<dyn EngineConnection>,
    schema: &str,
    r: &Relations,
    prepared: &mut Prepared<'_>,
    mode: Mode,
    history_rows: Option<usize>,
    ctx: &Ctx<'_>,
) -> Step<(CopyResult, Vec<CopiedTable>)> {
    let targets = targets(conn.as_ref(), schema, r, &prepared.order).await?;
    let there = conn.list_tables(schema).await?;
    let e = conn.engine_info().engine;
    let mut w = Writer {
        s: conn.pin(Some(schema.to_string())).await?,
        e,
        schema,
        ctx,
        there: there.into_iter().map(|t| t.name).collect(),
        created: Vec::new(),
    };
    let done = fill(&mut w, r, prepared, &targets, mode, history_rows).await;
    if !matches!(done, Ok(Some(_))) {
        w.undo().await;
    }
    done
}

async fn fill(
    w: &mut Writer<'_, '_>,
    r: &Relations,
    prepared: &mut Prepared<'_>,
    targets: &[Target],
    mode: Mode,
    history_rows: Option<usize>,
) -> Step<(CopyResult, Vec<CopiedTable>)> {
    let e = w.e;
    let order = &prepared.order.clone();
    let begin = match e {
        Engine::Mssql => "BEGIN TRANSACTION",
        Engine::Sqlite => "BEGIN IMMEDIATE",
        _ => "BEGIN",
    };
    // MySQL's CREATE TABLE would commit the transaction, so it goes before.
    if e == Engine::Mysql {
        create(w, r, order, targets).await?;
    }
    w.run(begin).await?;
    if e != Engine::Mysql {
        create(w, r, order, targets).await?;
    }
    // Let a row point at one that is still to come, where the engine can. Safe
    // because every foreign key is checked again below.
    match e {
        Engine::Mysql => w.run("SET foreign_key_checks = 0").await?,
        Engine::Sqlite => w.run("PRAGMA defer_foreign_keys = ON").await?,
        Engine::Postgres => w.run("SET CONSTRAINTS ALL DEFERRED").await?,
        _ => nothing(),
    };
    let fills_later = matches!(e, Engine::Postgres | Engine::Mssql);

    let mut history = Vec::new();
    if let Some(max) = history_rows {
        for t in targets {
            let before = if t.exists {
                w.s.query(&some_rows(e, &w.tref(&t.name), max), max).await?
            } else {
                nothing()
            };
            history.push(CopiedTable {
                table: t.name.clone(),
                key: t.table.key.clone(),
                inexact: t.table.key.is_empty() || inexact(e, &t.table, &before),
                after: before.clone(),
                before,
            });
        }
    }

    // The foreign keys of a table whose target is filled after it.
    let late: Vec<Vec<&Fk>> = order
        .iter()
        .map(|n| {
            r.late(r.table(n).expect("planned tables are known"), order)
                .into_iter()
                .filter(|_| fills_later)
                .collect()
        })
        .collect();

    if mode == Mode::Replace {
        for t in targets.iter().filter(|t| t.exists) {
            let sql = format!("SELECT COUNT(*) FROM {}", w.tref(&t.name));
            if count_of(&w.run(&sql).await?) == 0 {
                continue;
            }
            for (outside, cols) in &t.outside {
                let n = count_of(&w.run(&outside_sql(e, w.schema, outside, cols)).await?);
                if n > 0 {
                    return Err(AppError::Invalid(format!(
                        "{n} rows in \"{outside}\", which is not part of this copy, point at \
                         \"{}\". Emptying it would break them, so nothing was changed. Empty \
                         \"{outside}\" first, or choose \"Add to it\".",
                        t.name
                    )));
                }
            }
        }
        // Break the cycles, then empty the tables children first.
        for (t, fks) in targets.iter().zip(&late).filter(|(t, _)| t.exists) {
            for fk in fks {
                let cols: Vec<String> = fk
                    .cols
                    .iter()
                    .filter_map(|c| dest_col(&t.table, c))
                    .filter(|c| c.nullable)
                    .map(|c| format!("{} = NULL", ident(e, &c.name)))
                    .collect();
                if !cols.is_empty() {
                    let sql = format!("UPDATE {} SET {}", w.tref(&t.name), cols.join(", "));
                    w.run(&sql).await.map_err(|x| at_table(&t.name, x))?;
                }
            }
        }
        for t in targets.iter().rev().filter(|t| t.exists) {
            let sql = format!("DELETE FROM {}", w.tref(&t.name));
            w.run(&sql).await.map_err(|x| at_table(&t.name, x))?;
        }
    }

    let mut result = CopyResult {
        masked: prepared.masked,
        ..Default::default()
    };
    let mut waiting = Vec::new();
    for ((name, t), late) in order.iter().zip(targets).zip(&late) {
        w.ctx.say(Stage::Writing, name, 0, 0);
        let src = r.table(name).expect("planned tables are known");
        let pairs = pairs(&src.columns, t);
        let mut out = TableResult {
            table: name.to_string(),
            written: 0,
            skipped: 0,
            columns: pairs
                .iter()
                .map(|(i, _)| src.columns[*i].name.clone())
                .collect(),
            replaced: prepared.replaced(src),
            rows: Vec::new(),
        };
        // The keys of rows whose foreign keys had to wait, and those keys.
        let mut later = Load {
            table: name.to_string(),
            cols: Vec::new(),
            rows: Vec::new(),
        };
        let mut cur = Cursor::default();
        while let Some(load) = prepared.next(r, name, &mut cur).await? {
            if w.ctx.stopped() {
                return Ok(None);
            }
            let Some(fresh) = insert(w, &load, t, &pairs, late, mode, out.written)
                .await
                .map_err(|x| at_table(&t.name, x))?
            else {
                return Ok(None);
            };
            out.written += fresh.len();
            out.skipped += load.rows.len() - fresh.len();
            for at in fresh.iter().take(PEEK_ROWS.saturating_sub(out.rows.len())) {
                out.rows.push(
                    pairs
                        .iter()
                        .map(|(i, _)| {
                            load.rows[*at][*i]
                                .display()
                                .map(|s| s.chars().take(PEEK_CHARS).collect())
                        })
                        .collect(),
                );
            }
            if !late.is_empty() {
                keep_waiting(&mut later, &load, t, late, &fresh);
            }
        }
        w.ctx.say(Stage::Done, name, out.written, out.skipped);
        result.total += out.written;
        result.tables.push(out);
        waiting.push(later);
    }
    for ((later, t), late) in waiting.iter().zip(targets).zip(&late) {
        if !point_back(w, later, t, late)
            .await
            .map_err(|x| at_table(&t.name, x))?
        {
            return Ok(None);
        }
    }

    result.broken = broken(w, r, order, targets).await?;
    if e == Engine::Postgres {
        for t in targets {
            sequences(w, t).await.map_err(|x| at_table(&t.name, x))?;
        }
    }
    if let Some(max) = history_rows {
        for h in &mut history {
            h.after =
                w.s.query(&some_rows(e, &w.tref(&h.table), max), max)
                    .await?;
        }
    }
    if w.ctx.stopped() {
        return Ok(None);
    }
    if e == Engine::Mysql {
        w.run("SET foreign_key_checks = 1").await?;
    }
    w.run(if e == Engine::Mssql {
        "COMMIT TRANSACTION"
    } else {
        "COMMIT"
    })
    .await?;
    w.created.clear();
    Ok(Some((result, history)))
}

/// Values the history reads back shortened or not at all, so an undo could not
/// restore them: long binary, and Postgres types it has no decoder for.
fn inexact(e: Engine, t: &Table, before: &QueryResult) -> bool {
    before.columns.iter().enumerate().any(|(i, m)| {
        let Some(c) = t.col(&m.name) else {
            return false;
        };
        if before.rows.is_empty() {
            return false;
        }
        match c.ty {
            Ty::Other => e == Engine::Postgres,
            _ => before
                .rows
                .iter()
                .filter_map(|row| row.get(i)?.as_str())
                .any(|s| {
                    s.starts_with('[') && s.ends_with(" bytes]") && !matches!(c.ty, Ty::Text { .. })
                }),
        }
    })
}

fn dest_col<'t>(t: &'t Table, name: &str) -> Option<&'t Col> {
    t.col(name)
        .or_else(|| t.columns.iter().find(|c| c.name.eq_ignore_ascii_case(name)))
}

async fn create(
    w: &mut Writer<'_, '_>,
    r: &Relations,
    order: &[String],
    targets: &[Target],
) -> Result<(), AppError> {
    let e = w.e;
    if targets.iter().all(|t| t.exists) {
        return Ok(());
    }
    // A Postgres enum or extension type the destination has never heard of
    // becomes text.
    let mut unknown = Vec::new();
    if e == Engine::Postgres && r.engine == e {
        let mut names: Vec<&String> = targets
            .iter()
            .filter(|t| !t.exists)
            .flat_map(|t| &t.table.columns)
            .filter(|c| c.ty == Ty::Other || c.data_type.eq_ignore_ascii_case("citext"))
            .map(|c| &c.data_type)
            .collect();
        names.sort();
        names.dedup();
        for n in names {
            let sql = format!(
                "SELECT COUNT(*) FROM (SELECT to_regtype({}) AS t) x WHERE t IS NOT NULL",
                string_lit(e, n)
            );
            if count_of(&w.run(&sql).await?) == 0 {
                unknown.push(n.clone());
            }
        }
    }
    let reachable = |n: &str| order.iter().any(|o| o == n);
    let mut later = Vec::new();
    for (t, name) in targets.iter().zip(order).filter(|(t, _)| !t.exists) {
        let src = r.table(name).expect("planned tables are known");
        let (sql, mut fks) = create_table(r, src, e, w.schema, &unknown, &reachable);
        fks.extend(create_indexes(r, src, e, w.schema));
        w.run(&sql).await.map_err(|x| at_table(&t.name, x))?;
        if e == Engine::Mysql {
            w.created.push(t.name.clone());
        }
        later.extend(fks.into_iter().map(|s| (t.name.clone(), s)));
    }
    for (name, sql) in later {
        w.run(&sql).await.map_err(|x| at_table(&name, x))?;
    }
    Ok(())
}

/// Source columns the destination has a place for, by position.
fn pairs<'t>(cols: &[Col], t: &'t Target) -> Vec<(usize, &'t Col)> {
    cols.iter()
        .enumerate()
        .filter_map(|(i, c)| dest_col(&t.table, &c.name).map(|d| (i, d)))
        .collect()
}

/// Remember, for the rows just written, the foreign keys left empty.
fn keep_waiting(later: &mut Load, load: &Load, t: &Target, late: &[&Fk], fresh: &[usize]) {
    let links: Vec<usize> = (0..load.cols.len())
        .filter(|i| late.iter().any(|f| f.cols.contains(&load.cols[*i].name)))
        .collect();
    let mut at = key_columns(load, t);
    at.extend(
        links
            .iter()
            .filter(|i| !at.contains(i))
            .copied()
            .collect::<Vec<_>>(),
    );
    if later.cols.is_empty() {
        later.cols = at.iter().map(|i| load.cols[*i].clone()).collect();
    }
    later.rows.extend(
        fresh
            .iter()
            .map(|n| &load.rows[*n])
            .filter(|row| links.iter().any(|i| row[*i] != Cell::Null))
            .map(|row| at.iter().map(|i| row[*i].clone()).collect()),
    );
}

/// Insert some of a table's rows. Returns which were written: all but those
/// already there, in Add mode.
async fn insert(
    w: &mut Writer<'_, '_>,
    load: &Load,
    t: &Target,
    pairs: &[(usize, &Col)],
    late: &[&Fk],
    mode: Mode,
    before: usize,
) -> Step<Vec<usize>> {
    let e = w.e;
    let mut fresh: Vec<usize> = (0..load.rows.len()).collect();
    if mode == Mode::Add && t.exists {
        // By the source's key: the destination may be keyed differently, and
        // then its own constraints have the last word.
        let src_key: Vec<usize> = key_columns(load, t);
        if src_key.is_empty() {
            // Nothing says which rows are already there, and adding them all
            // would double the table: only an empty one is filled.
            let sql = format!("SELECT COUNT(*) FROM {}", w.tref(&t.name));
            if count_of(&w.run(&sql).await?) > 0 {
                return Ok(Some(Vec::new()));
            }
        }
        let mut there = HashSet::new();
        let mut probe = t.table.clone();
        probe.key = src_key
            .iter()
            .filter_map(|i| dest_col(&t.table, &load.cols[*i].name))
            .map(|c| c.name.clone())
            .collect();
        let key_types: Vec<Ty> = typed(&probe, &probe.key)
            .iter()
            .map(|(_, ty)| *ty)
            .collect();
        for chunk in fresh.chunks(KEY_BATCH).filter(|_| !src_key.is_empty()) {
            let keys: Vec<Vec<Cell>> = chunk
                .iter()
                .map(|at| src_key.iter().map(|i| load.rows[*at][*i].clone()).collect())
                .collect();
            let sql = select_keys(e, w.schema, &probe, &keys);
            for row in w.s.query(&sql, KEY_BATCH * 2).await?.rows {
                let k: Vec<Cell> = row
                    .iter()
                    .zip(&key_types)
                    .map(|(v, ty)| cell(e, *ty, v))
                    .collect();
                there.insert(key_string(&k));
            }
        }
        fresh.retain(|at| {
            if src_key.is_empty() {
                return true;
            }
            let k: Vec<Cell> = src_key.iter().map(|i| load.rows[*at][*i].clone()).collect();
            !there.contains(&key_string(&k))
        });
    }

    let held_back: HashSet<&str> = late
        .iter()
        .flat_map(|f| &f.cols)
        .filter(|c| dest_col(&t.table, c).is_some_and(|d| d.nullable))
        .map(String::as_str)
        .collect();
    let names: Vec<String> = pairs.iter().map(|(_, d)| d.name.clone()).collect();
    let auto = pairs.iter().any(|(_, d)| d.auto_increment);
    let identity = e == Engine::Mssql && auto && !fresh.is_empty();
    let tref = w.tref(&t.name);
    let head = format!(
        "INSERT INTO {tref} ({}){} VALUES ",
        idents(e, &names),
        if e == Engine::Postgres && auto {
            " OVERRIDING SYSTEM VALUE"
        } else {
            ""
        }
    );
    if identity {
        w.run(&format!("SET IDENTITY_INSERT {tref} ON")).await?;
    }
    let mut sql = String::new();
    let mut n = 0;
    for (i, at) in fresh.iter().enumerate() {
        let vals = pairs
            .iter()
            .map(|(c, d)| {
                if held_back.contains(load.cols[*c].name.as_str()) {
                    "NULL".to_string()
                } else {
                    lit(e, &load.rows[*at][*c], d.ty)
                }
            })
            .collect::<Vec<_>>()
            .join(", ");
        sql.push_str(if n == 0 { &head } else { ", " });
        sql.push_str(&format!("({vals})"));
        n += 1;
        if n >= INSERT_ROWS || sql.len() >= INSERT_BYTES || i + 1 == fresh.len() {
            if w.ctx.stopped() {
                return Ok(None);
            }
            w.run(&sql).await?;
            sql.clear();
            n = 0;
            w.ctx.say(Stage::Writing, &load.table, before + i + 1, 0);
        }
    }
    if identity {
        w.run(&format!("SET IDENTITY_INSERT {tref} OFF")).await?;
    }
    Ok(Some(fresh))
}

/// Positions of the columns that tell the source's rows apart.
fn key_columns(load: &Load, t: &Target) -> Vec<usize> {
    let pk: Vec<usize> = (0..load.cols.len()).filter(|i| load.cols[*i].pk).collect();
    if !pk.is_empty() {
        return pk;
    }
    t.table
        .key
        .iter()
        .filter_map(|k| {
            load.cols
                .iter()
                .position(|c| c.name.eq_ignore_ascii_case(k))
        })
        .collect()
}

/// Fill the foreign keys that had to wait. One UPDATE per distinct target.
async fn point_back(
    w: &mut Writer<'_, '_>,
    load: &Load,
    t: &Target,
    late: &[&Fk],
) -> Result<bool, AppError> {
    if load.rows.is_empty() {
        return Ok(true);
    }
    let e = w.e;
    let key: Vec<usize> = key_columns(load, t);
    let key_cols: Vec<(&str, Ty)> = key
        .iter()
        .filter_map(|i| dest_col(&t.table, &load.cols[*i].name))
        .map(|c| (c.name.as_str(), c.ty))
        .collect();
    for fk in late {
        let cols: Vec<(usize, &Col)> = fk
            .cols
            .iter()
            .filter_map(|c| {
                let d = dest_col(&t.table, c).filter(|d| d.nullable)?;
                Some((load.cols.iter().position(|x| &x.name == c)?, d))
            })
            .collect();
        if cols.is_empty() {
            continue;
        }
        let mut by_value: HashMap<String, (Vec<Cell>, Vec<Vec<Cell>>)> = HashMap::new();
        for row in &load.rows {
            let v: Vec<Cell> = cols.iter().map(|(i, _)| row[*i].clone()).collect();
            if v.iter().all(|c| *c == Cell::Null) {
                continue;
            }
            by_value
                .entry(key_string(&v))
                .or_insert_with(|| (v, Vec::new()))
                .1
                .push(key.iter().map(|i| row[*i].clone()).collect());
        }
        for (v, keys) in by_value.into_values() {
            let set = cols
                .iter()
                .zip(&v)
                .map(|((_, d), v)| format!("{} = {}", ident(e, &d.name), lit(e, v, d.ty)))
                .collect::<Vec<_>>()
                .join(", ");
            for chunk in keys.chunks(KEY_BATCH) {
                if w.ctx.stopped() {
                    return Ok(false);
                }
                let sql = format!(
                    "UPDATE {} SET {set} WHERE {}",
                    w.tref(&t.name),
                    key_in(e, &key_cols, chunk)
                );
                w.run(&sql).await?;
            }
        }
    }
    Ok(true)
}

/// How many foreign keys in the copied tables point at no row. Asked of the
/// destination itself, so it is what a join there would find.
async fn broken(
    w: &mut Writer<'_, '_>,
    r: &Relations,
    order: &[String],
    targets: &[Target],
) -> Result<usize, AppError> {
    let e = w.e;
    let mut total = 0;
    for (t, name) in targets.iter().zip(order) {
        for fk in &r.table(name).expect("planned tables are known").fks {
            let cols: Vec<&Col> = fk
                .cols
                .iter()
                .filter_map(|c| dest_col(&t.table, c))
                .collect();
            if cols.len() != fk.cols.len() {
                continue;
            }
            let c = |n: &str| format!("c.{}", ident(e, n));
            let set = cols
                .iter()
                .map(|x| format!("{} IS NOT NULL", c(&x.name)))
                .collect::<Vec<_>>()
                .join(" AND ");
            let mut sql = format!("SELECT COUNT(*) FROM {} c WHERE {set}", w.tref(&t.name));
            // The target may be a table the copy did not touch: an added row's
            // neighbour can point there. No such table means nothing is there.
            let copied = order
                .iter()
                .position(|o| *o == fk.ref_table)
                .map(|p| &targets[p]);
            let parent = copied.map(|p| p.name.clone()).or_else(|| {
                w.there
                    .iter()
                    .find(|n| n.eq_ignore_ascii_case(&fk.ref_table))
                    .cloned()
            });
            if let Some(parent) = parent {
                let join = cols
                    .iter()
                    .zip(&fk.ref_cols)
                    .map(|(x, k)| {
                        let k = copied
                            .and_then(|p| dest_col(&p.table, k))
                            .map_or(k.as_str(), |d| &d.name);
                        format!("p.{} = {}", ident(e, k), c(&x.name))
                    })
                    .collect::<Vec<_>>()
                    .join(" AND ");
                sql.push_str(&format!(
                    " AND NOT EXISTS (SELECT 1 FROM {} p WHERE {join})",
                    w.tref(&parent)
                ));
            }
            total += count_of(&w.run(&sql).await?);
        }
    }
    Ok(total)
}

/// Move a Postgres table's sequences past the highest key it now holds, so the
/// next insert there does not collide. The other engines do this themselves
/// when a key is given. A sequence does not roll back, so this runs last; one
/// moved on by a copy that then failed only skips numbers.
async fn sequences(w: &mut Writer<'_, '_>, t: &Target) -> Result<(), AppError> {
    let e = w.e;
    let tref = w.tref(&t.name);
    for c in t.table.columns.iter().filter(|c| c.auto_increment) {
        let owned = format!(
            "pg_get_serial_sequence({}, {})",
            string_lit(e, &tref),
            string_lit(e, &c.name)
        );
        // `nextval('orders_id_seq'::regclass)` names a sequence the column
        // may not own.
        let named = c
            .default
            .as_deref()
            .and_then(|d| d.trim().strip_prefix("nextval('"))
            .and_then(|d| d.split_once("'::"))
            .map(|(s, _)| s.to_string());
        let seq = match named {
            Some(s) if t.exists => format!("COALESCE({owned}, '{s}')"),
            _ => owned,
        };
        let col = ident(e, &c.name);
        // `setval` only when there is a key to move past; never backwards.
        let sql = format!(
            "SELECT setval(s.q::regclass, GREATEST(m.top, nextval(s.q::regclass)))::text \
             FROM (SELECT {seq} AS q) s, (SELECT MAX({col})::bigint AS top FROM {tref}) m \
             WHERE s.q IS NOT NULL AND m.top IS NOT NULL"
        );
        w.run(&sql).await?;
    }
    Ok(())
}
