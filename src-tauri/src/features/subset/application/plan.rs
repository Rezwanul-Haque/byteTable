//! Which rows come along, worked out against the live source.
//!
//! Only key columns are read here: the chosen rows' keys, then the keys of the
//! rows that point at them, then, level by level, the keys of every row those
//! point at. No other value leaves the source until the copy itself, apart
//! from the few rows [`inspect`] samples to recognise sensitive columns.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::Arc;

use serde::{Deserialize, Serialize};

use crate::features::settings::domain::MaskSettings;
use crate::shared::engine::{Engine, EngineConnection, PinnedSession, QueryOptions, QueryResult};
use crate::shared::error::AppError;

use super::super::domain::fake::fake;
use super::super::domain::sql::{
    cell, condition, ident, key_in, key_string, read_expr, table_ref, Cell,
};
use super::super::domain::{
    can_fake, default_rule, kind_of, Col, ColumnView, Fk, Kind, Relations, Table, MAX_ROWS,
    MAX_WHOLE_ROWS,
};

/// Keys per `IN (…)`.
pub const KEY_BATCH: usize = 400;
/// Rows looked at per table to recognise a sensitive column by its values.
const SAMPLE_ROWS: usize = 30;
const SAMPLE_CHARS: usize = 160;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Selection {
    pub root: String,
    /// Take this many of the newest rows…
    pub take: Option<u32>,
    /// …or every row this condition matches.
    pub filter: Option<String>,
    /// Related tables switched off.
    #[serde(default)]
    pub skip: Vec<String>,
    /// Every table instead of one starting table: `take` rows of each, or all
    /// of them when there is no `take`. `root` and `filter` are ignored.
    #[serde(default)]
    pub whole: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Root,
    Parent,
    Child,
    /// One of the tables of a whole-database copy.
    Table,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TablePlan {
    pub table: String,
    pub role: Role,
    /// The foreign key behind it: `orders.user_id` for a parent, the child's
    /// own column for a related table, and what needs it in a whole-database
    /// copy. Empty when nothing does.
    pub via: String,
    pub count: usize,
}

/// A related table, switched on or off.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Offered {
    pub table: String,
    pub via: String,
    pub count: usize,
    pub on: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "code", rename_all = "camelCase")]
pub enum PlanError {
    /// A statement was typed where a condition goes.
    Statement,
    /// The database refused the condition.
    Condition { message: String },
    /// Over the limit. `partial`: counting stopped there, so it is a minimum.
    TooBig {
        total: usize,
        partial: bool,
        max: usize,
    },
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanView {
    pub error: Option<PlanError>,
    /// Rows the condition matches (or the newest rows taken).
    pub matched: usize,
    pub tables: Vec<TablePlan>,
    pub offered: Vec<Offered>,
    pub total: usize,
    /// The counts are the engine's own estimates.
    pub approximate: bool,
    /// Tables left out because they have no key and are too long to read in
    /// one go.
    pub unkeyed: Vec<String>,
    pub columns: Vec<ColumnView>,
}

/// The rows of one table that will be copied, by key.
#[derive(Debug, Clone)]
pub struct Held {
    pub role: Role,
    pub via: String,
    pub keys: Vec<Vec<Cell>>,
    /// Rows to copy. More than `keys` when the rows are not picked by key.
    pub count: usize,
    seen: HashSet<String>,
}

/// How much of each table a plan takes, and so how its rows are read.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Extent {
    /// The rows around one starting table, held by key.
    Slice,
    /// Every table, this many of its newest rows and what they need.
    Newest(usize),
    /// Every row of every table.
    All,
}

#[derive(Debug, Clone)]
pub struct Plan {
    pub extent: Extent,
    pub approximate: bool,
    pub unkeyed: Vec<String>,
    pub matched: usize,
    /// In insert order.
    pub order: Vec<String>,
    pub held: HashMap<String, Held>,
    pub offered: Vec<Offered>,
    pub total: usize,
}

pub enum Outcome {
    Ready(Plan),
    Refused {
        error: PlanError,
        matched: usize,
        offered: Vec<Offered>,
    },
}

/// The source, open for reading and nothing else: one session inside one
/// read-only transaction, so every row comes from the same moment.
pub struct Source<'a> {
    engine: Engine,
    schema: String,
    session: Session<'a>,
}

enum Session<'a> {
    Pinned(Box<dyn PinnedSession + 'a>),
    /// ClickHouse has no transactions (and no foreign keys to keep in step).
    Loose(Arc<dyn EngineConnection>),
}

impl<'a> Source<'a> {
    pub async fn open(
        conn: &'a Arc<dyn EngineConnection>,
        schema: &str,
    ) -> Result<Source<'a>, AppError> {
        let engine = conn.engine_info().engine;
        let session = if engine == Engine::Clickhouse {
            Session::Loose(Arc::clone(conn))
        } else {
            Session::Pinned(conn.pin(Some(schema.to_string())).await?)
        };
        let mut source = Source {
            engine,
            schema: schema.to_string(),
            session,
        };
        if let Err(e) = source.begin().await {
            source.close().await;
            return Err(e);
        }
        Ok(source)
    }

    async fn begin(&mut self) -> Result<(), AppError> {
        let statements: &[&str] = match self.engine {
            Engine::Postgres => &["BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY"],
            Engine::Mysql => &[
                "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ",
                "START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY",
            ],
            Engine::Sqlite => &["PRAGMA query_only = ON", "BEGIN"],
            Engine::Mssql => {
                // SQL Server has no read-only transaction. A snapshot where the
                // database allows one; otherwise plain committed reads, which
                // take no lasting locks on a busy server.
                let on = self
                    .rows(
                        "SELECT CAST(snapshot_isolation_state AS int) FROM sys.databases \
                         WHERE database_id = DB_ID()",
                        1,
                    )
                    .await?
                    .rows
                    .first()
                    .and_then(|r| r.first())
                    .and_then(serde_json::Value::as_i64)
                    == Some(1);
                if on {
                    &[
                        "SET TRANSACTION ISOLATION LEVEL SNAPSHOT",
                        "BEGIN TRANSACTION",
                    ]
                } else {
                    &["BEGIN TRANSACTION"]
                }
            }
            _ => &[],
        };
        for s in statements {
            self.rows(s, 1).await?;
        }
        Ok(())
    }

    /// End the transaction. Nothing was written, so it is always rolled back.
    pub async fn close(mut self) {
        if matches!(self.session, Session::Pinned(_)) {
            let _ = self.rows("ROLLBACK", 1).await;
        }
        let after = match self.engine {
            Engine::Mssql => "SET TRANSACTION ISOLATION LEVEL READ COMMITTED",
            Engine::Sqlite => "PRAGMA query_only = OFF",
            _ => return,
        };
        let _ = self.rows(after, 1).await;
    }

    async fn rows(&mut self, sql: &str, limit: usize) -> Result<QueryResult, AppError> {
        match &mut self.session {
            Session::Pinned(s) => s.query(sql, limit).await,
            Session::Loose(c) => {
                c.run_query(
                    sql,
                    QueryOptions {
                        row_limit: limit,
                        schema: Some(self.schema.clone()),
                    },
                )
                .await
            }
        }
    }

    async fn count(&mut self, table: &str, cond: &str) -> Result<usize, AppError> {
        let sql = format!(
            "SELECT COUNT(*) FROM {} WHERE {cond}",
            table_ref(self.engine, &self.schema, table)
        );
        let r = self.rows(&sql, 1).await?;
        Ok(count_of(&r))
    }

    /// `cols` of the rows matching `cond`, printed exactly.
    pub async fn read(
        &mut self,
        table: &str,
        cols: &[&Col],
        cond: Option<&str>,
        page: Option<Page<'_>>,
    ) -> Result<Vec<Vec<Cell>>, AppError> {
        let e = self.engine;
        let list = cols
            .iter()
            .enumerate()
            .map(|(i, c)| format!("{} AS c{i}", read_expr(e, c)))
            .collect::<Vec<_>>()
            .join(", ");
        let mut sql = String::from("SELECT ");
        let limit = page.map(|p| p.n);
        if let (Engine::Mssql, Some(n)) = (e, limit) {
            sql.push_str(&format!("TOP ({n}) "));
        }
        sql.push_str(&format!(
            "{list} FROM {}",
            table_ref(e, &self.schema, table)
        ));
        if let Some(c) = cond {
            sql.push_str(&format!(" WHERE {c}"));
        }
        if let Some(p) = page {
            let way = if p.newest { "DESC" } else { "ASC" };
            let order =
                p.by.iter()
                    .map(|k| format!("{} {way}", ident(e, k)))
                    .collect::<Vec<_>>()
                    .join(", ");
            if !order.is_empty() {
                sql.push_str(&format!(" ORDER BY {order}"));
            }
            if e != Engine::Mssql {
                sql.push_str(&format!(" LIMIT {}", p.n));
            }
        }
        let r = self.rows(&sql, MAX_ROWS + 1).await?;
        Ok(r.rows
            .iter()
            .map(|row| {
                cols.iter()
                    .zip(row)
                    .map(|(c, v)| cell(e, c.ty, v))
                    .collect()
            })
            .collect())
    }
}

/// Which rows of a table to read first, and how many.
#[derive(Clone, Copy)]
pub struct Page<'k> {
    pub by: &'k [String],
    pub newest: bool,
    pub n: usize,
}

pub fn count_of(r: &QueryResult) -> usize {
    match r.rows.first().and_then(|row| row.first()) {
        Some(serde_json::Value::Number(n)) => n.as_u64().unwrap_or(0) as usize,
        Some(serde_json::Value::String(s)) => s.parse().unwrap_or(0),
        _ => 0,
    }
}

/// A condition on its own lines, so a trailing `--` comment cannot swallow the
/// closing parenthesis.
fn wrapped(cond: &str) -> String {
    format!("(\n{cond}\n)")
}

/// The columns planning reads: the key, every foreign key, and whatever other
/// tables point at.
struct Shape<'r> {
    table: &'r Table,
    cols: Vec<&'r Col>,
    /// Each foreign key that can be followed, with its columns' positions.
    fks: Vec<(&'r Fk, Vec<usize>)>,
    key: Vec<usize>,
    /// Distinct column tuples other tables point at.
    targets: Vec<(Vec<String>, Vec<usize>)>,
}

fn shape<'r>(r: &'r Relations, t: &'r Table) -> Shape<'r> {
    let referenced = r.referenced_cols(&t.name);
    let cols: Vec<&Col> = t
        .columns
        .iter()
        .filter(|c| t.is_key_col(&c.name) || referenced.contains(&c.name))
        .collect();
    let at = |names: &[String]| -> Vec<usize> {
        names
            .iter()
            .filter_map(|n| cols.iter().position(|c| &c.name == n))
            .collect()
    };
    let mut targets: Vec<(Vec<String>, Vec<usize>)> = Vec::new();
    for fk in r.tables.iter().flat_map(|x| &x.fks) {
        if fk.ref_table == t.name && !targets.iter().any(|(c, _)| *c == fk.ref_cols) {
            targets.push((fk.ref_cols.clone(), at(&fk.ref_cols)));
        }
    }
    Shape {
        table: t,
        key: at(&t.key),
        fks: t
            .fks
            .iter()
            .filter(|f| r.copyable(&f.ref_table).is_some())
            .map(|f| (f, at(&f.cols)))
            .collect(),
        targets,
        cols,
    }
}

fn pick(row: &[Cell], at: &[usize]) -> Vec<Cell> {
    at.iter().map(|i| row[*i].clone()).collect()
}

/// Rows still to be followed upwards, and the values already looked up.
struct Walk<'r> {
    r: &'r Relations,
    held: BTreeMap<String, Held>,
    /// (table, target columns) → values that are held, or were asked for.
    known: HashMap<(String, Vec<String>), HashSet<String>>,
    frontier: Vec<(String, Vec<Vec<Cell>>)>,
    total: usize,
}

impl Walk<'_> {
    /// Make room for a table of a whole-database copy, even an empty one, with
    /// `count` rows that are not held by key.
    fn hold(&mut self, name: &str, via: &str, count: usize) {
        self.total += count;
        self.held.insert(
            name.to_string(),
            Held {
                role: Role::Table,
                via: via.to_string(),
                keys: Vec::new(),
                count,
                seen: HashSet::new(),
            },
        );
    }

    fn add(&mut self, sh: &Shape<'_>, rows: Vec<Vec<Cell>>, role: Role, via: &str) {
        let name = &sh.table.name;
        let held = self.held.entry(name.clone()).or_insert_with(|| Held {
            role,
            via: via.to_string(),
            keys: Vec::new(),
            count: 0,
            seen: HashSet::new(),
        });
        let mut fresh = Vec::new();
        for row in rows {
            let key = pick(&row, &sh.key);
            if held.seen.insert(key_string(&key)) {
                held.keys.push(key);
                held.count += 1;
                self.total += 1;
                fresh.push(row);
            }
        }
        for (cols, at) in &sh.targets {
            let known = self.known.entry((name.clone(), cols.clone())).or_default();
            known.extend(fresh.iter().map(|r| key_string(&pick(r, at))));
        }
        if !fresh.is_empty() {
            self.frontier.push((name.clone(), fresh));
        }
    }
}

/// Work out the rows of a copy.
pub async fn plan(
    src: &mut Source<'_>,
    r: &Relations,
    sel: &Selection,
) -> Result<Outcome, AppError> {
    if sel.whole {
        return plan_whole(src, r, sel).await;
    }
    let engine = src.engine;
    let root = r
        .copyable(&sel.root)
        .filter(|t| !t.pk().is_empty())
        .ok_or_else(|| AppError::NotFound(format!("table '{}' with a primary key", sel.root)))?;
    let sh = shape(r, root);
    let refuse = |error, matched, offered| {
        Ok(Outcome::Refused {
            error,
            matched,
            offered,
        })
    };

    let (cond, limit, mut matched) = match &sel.filter {
        Some(text) => {
            let Some(c) = condition(text).filter(|c| !c.is_empty()) else {
                return refuse(PlanError::Statement, 0, vec![]);
            };
            let c = wrapped(&c);
            let n = match src.count(&root.name, &c).await {
                Ok(n) => n,
                Err(e) => {
                    return refuse(
                        PlanError::Condition {
                            message: e.to_string(),
                        },
                        0,
                        vec![],
                    )
                }
            };
            if n > MAX_ROWS {
                return refuse(
                    PlanError::TooBig {
                        total: n,
                        partial: false,
                        max: MAX_ROWS,
                    },
                    n,
                    vec![],
                );
            }
            (Some(c), MAX_ROWS + 1, n)
        }
        None => (None, sel.take.unwrap_or(20) as usize, 0),
    };
    let rows = src
        .read(
            &root.name,
            &sh.cols,
            cond.as_deref(),
            Some(Page {
                by: &root.pk(),
                newest: true,
                n: limit,
            }),
        )
        .await?;
    if sel.filter.is_none() {
        matched = rows.len();
    }
    let start = rows.clone();
    let mut w = Walk {
        r,
        held: BTreeMap::new(),
        known: HashMap::new(),
        frontier: Vec::new(),
        total: 0,
    };
    w.add(&sh, rows, Role::Root, "");

    // Related: one step down, counted before any of their keys are read.
    let mut offered = Vec::new();
    let mut wanted: Vec<(Shape<'_>, String, Vec<String>)> = Vec::new();
    for child in &r.tables {
        if child.name == root.name || child.key.is_empty() {
            continue;
        }
        let links: Vec<&Fk> = child
            .fks
            .iter()
            .filter(|f| f.ref_table == root.name)
            .collect();
        if links.is_empty() {
            continue;
        }
        let via = links
            .iter()
            .map(|f| f.cols.join(", "))
            .collect::<Vec<_>>()
            .join(", ");
        let mut conds = Vec::new();
        let mut count = 0;
        for chunk in start.chunks(KEY_BATCH) {
            let ors = links
                .iter()
                .filter_map(|f| {
                    let at: Vec<usize> = f
                        .ref_cols
                        .iter()
                        .filter_map(|c| sh.cols.iter().position(|x| &x.name == c))
                        .collect();
                    let keys: Vec<Vec<Cell>> = chunk
                        .iter()
                        .map(|row| pick(row, &at))
                        .filter(|k| k.iter().all(|c| *c != Cell::Null))
                        .collect();
                    (!keys.is_empty()).then(|| key_in(engine, &typed(child, &f.cols), &keys))
                })
                .collect::<Vec<_>>()
                .join(" OR ");
            if ors.is_empty() {
                continue;
            }
            count += src.count(&child.name, &ors).await?;
            conds.push(ors);
        }
        let on = !sel.skip.contains(&child.name);
        offered.push(Offered {
            table: child.name.clone(),
            via: via.clone(),
            count,
            on,
        });
        if on && count > 0 {
            wanted.push((shape(r, child), via, conds));
        }
    }
    let expected = w.total
        + offered
            .iter()
            .filter(|o| o.on)
            .map(|o| o.count)
            .sum::<usize>();
    if expected > MAX_ROWS {
        return refuse(
            PlanError::TooBig {
                total: expected,
                partial: false,
                max: MAX_ROWS,
            },
            matched,
            offered,
        );
    }
    for (csh, via, conds) in &wanted {
        for c in conds {
            let rows = src.read(&csh.table.name, &csh.cols, Some(c), None).await?;
            w.add(csh, rows, Role::Child, via);
        }
    }

    if let Some(total) = climb(src, &mut w, MAX_ROWS).await? {
        return refuse(
            PlanError::TooBig {
                total,
                partial: true,
                max: MAX_ROWS,
            },
            matched,
            offered,
        );
    }

    // The starting table first, so ties in the order follow the user's choice.
    let mut names: Vec<String> = vec![root.name.clone()];
    names.extend(w.held.keys().filter(|n| **n != root.name).cloned());
    Ok(Outcome::Ready(Plan {
        extent: Extent::Slice,
        approximate: false,
        unkeyed: Vec::new(),
        matched,
        order: r.order(&names),
        held: w.held.into_iter().collect(),
        offered,
        total: w.total,
    }))
}

/// Needed: add every row the held rows point at, all the way up. Returns the
/// running total when it passes `max`, having stopped there.
async fn climb(
    src: &mut Source<'_>,
    w: &mut Walk<'_>,
    max: usize,
) -> Result<Option<usize>, AppError> {
    while let Some((name, rows)) = w.frontier.pop() {
        let table = w.r.table(&name).expect("held tables are known");
        let tsh = shape(w.r, table);
        for (fk, at) in &tsh.fks {
            let known = w
                .known
                .entry((fk.ref_table.clone(), fk.ref_cols.clone()))
                .or_default();
            let mut missing = Vec::new();
            for row in &rows {
                let v = pick(row, at);
                if v.contains(&Cell::Null) {
                    continue;
                }
                if known.insert(key_string(&v)) {
                    missing.push(v);
                }
            }
            if missing.is_empty() {
                continue;
            }
            let parent =
                w.r.table(&fk.ref_table)
                    .expect("followed keys are copyable");
            let psh = shape(w.r, parent);
            let via = format!("{name}.{}", fk.cols.join(", "));
            for chunk in missing.chunks(KEY_BATCH) {
                let c = key_in(src.engine, &typed(parent, &fk.ref_cols), chunk);
                let found = src.read(&parent.name, &psh.cols, Some(&c), None).await?;
                w.add(&psh, found, Role::Parent, &via);
                if w.total > max {
                    return Ok(Some(w.total));
                }
            }
        }
    }
    Ok(None)
}

/// Every table of the schema. One another included table points at cannot be
/// left out, or rows here would point at nothing.
async fn plan_whole(
    src: &mut Source<'_>,
    r: &Relations,
    sel: &Selection,
) -> Result<Outcome, AppError> {
    let mut on: BTreeSet<String> = r
        .tables
        .iter()
        .map(|t| t.name.clone())
        .filter(|n| !sel.skip.contains(n))
        .collect();
    let mut needed: HashMap<String, String> = HashMap::new();
    let mut todo: Vec<String> = on.iter().cloned().collect();
    while let Some(name) = todo.pop() {
        for fk in &r.table(&name).expect("listed tables are known").fks {
            if fk.ref_table == name || r.table(&fk.ref_table).is_none() {
                continue;
            }
            needed
                .entry(fk.ref_table.clone())
                .or_insert_with(|| format!("{name}.{}", fk.cols.join(", ")));
            if on.insert(fk.ref_table.clone()) {
                todo.push(fk.ref_table.clone());
            }
        }
    }

    let mut offered = Vec::new();
    let mut unkeyed = Vec::new();
    let mut w = Walk {
        r,
        held: BTreeMap::new(),
        known: HashMap::new(),
        frontier: Vec::new(),
        total: 0,
    };
    let mut approximate = false;
    for t in &r.tables {
        let included = on.contains(&t.name);
        // The engine's estimate where it has one: counting a large table reads
        // all of it. An estimate of none is worth checking.
        let whole = match t.rows {
            Some(n) if n > 0 => {
                approximate |= sel.take.is_none() && included && src.engine != Engine::Sqlite;
                n as usize
            }
            _ => src.count(&t.name, "1 = 1").await?,
        };
        let via = needed.get(&t.name).cloned().unwrap_or_default();
        let mut count = whole;
        if included {
            if let Some(n) = sel.take {
                let n = n as usize;
                let sh = shape(r, t);
                if t.key.is_empty() {
                    // With no key column to read, there is nothing to follow.
                    count = whole.min(n);
                    if !sh.cols.is_empty() {
                        let by = r.loose_order(t);
                        let page = Page {
                            by: &by,
                            newest: true,
                            n,
                        };
                        let rows = src.read(&t.name, &sh.cols, None, Some(page)).await?;
                        count = rows.len();
                        w.frontier.push((t.name.clone(), rows));
                    }
                    w.hold(&t.name, &via, count);
                } else {
                    let page = Page {
                        by: &t.key,
                        newest: true,
                        n,
                    };
                    let rows = src.read(&t.name, &sh.cols, None, Some(page)).await?;
                    w.hold(&t.name, &via, 0);
                    w.add(&sh, rows, Role::Table, &via);
                    count = w.held[&t.name].count;
                }
            } else if t.key.is_empty() && whole > MAX_ROWS {
                unkeyed.push(t.name.clone());
                continue;
            } else {
                w.hold(&t.name, &via, whole);
            }
        }
        if via.is_empty() {
            offered.push(Offered {
                table: t.name.clone(),
                via: String::new(),
                count,
                on: included,
            });
        }
        if sel.take.is_some() && w.total > MAX_WHOLE_ROWS {
            break;
        }
    }
    let over = if sel.take.is_none() {
        None
    } else if w.total > MAX_WHOLE_ROWS {
        Some(w.total)
    } else {
        climb(src, &mut w, MAX_WHOLE_ROWS).await?
    };
    if let Some(total) = over {
        return Ok(Outcome::Refused {
            error: PlanError::TooBig {
                total,
                partial: true,
                max: MAX_WHOLE_ROWS,
            },
            matched: 0,
            offered,
        });
    }
    let names: Vec<String> = w.held.keys().cloned().collect();
    Ok(Outcome::Ready(Plan {
        extent: match sel.take {
            Some(n) => Extent::Newest(n as usize),
            None => Extent::All,
        },
        approximate,
        unkeyed,
        matched: 0,
        order: r.order(&names),
        held: w.held.into_iter().collect(),
        offered,
        total: w.total,
    }))
}

/// Columns with the types their literals need.
pub fn typed<'t>(
    t: &'t Table,
    names: &[String],
) -> Vec<(&'t str, super::super::domain::types::Ty)> {
    names
        .iter()
        .filter_map(|n| t.col(n))
        .map(|c| (c.name.as_str(), c.ty))
        .collect()
}

/// Columns of the plan that can be given a rule, with what each was detected
/// as, one real value and what it would become.
pub async fn inspect(
    src: &mut Source<'_>,
    r: &Relations,
    plan: &Plan,
    cfg: &MaskSettings,
    key: &[u8],
) -> Result<Vec<ColumnView>, AppError> {
    let mut sampled = Vec::new();
    let mut kinds: Kinds = HashMap::new();
    for name in &plan.order {
        let t = r.table(name).expect("planned tables are known");
        let cols = free_cols(r, t);
        if cols.is_empty() {
            continue;
        }
        let rows = sample(src, plan, t, &cols, SAMPLE_ROWS).await?;
        for (i, c) in cols.iter().enumerate() {
            let sample: Vec<&Cell> = rows.iter().map(|row| &row[i]).collect();
            if let Some(k) = kind_of(c, sample, cfg) {
                kinds.insert(column_id(name, &c.name), k);
            }
        }
        sampled.push((name, cols, rows));
    }
    let levels = base_levels(r, &plan.order, &kinds);
    let short = |v: &Cell| {
        v.display()
            .map(|s| s.chars().take(SAMPLE_CHARS).collect::<String>())
    };
    let mut out = Vec::new();
    for (name, cols, rows) in sampled {
        for (i, c) in cols.iter().enumerate() {
            let kind = kinds.get(&column_id(name, &c.name)).copied();
            let level = levels.get(&kind).copied().unwrap_or(0);
            let sample = rows
                .iter()
                .map(|row| &row[i])
                .find(|v| v.text().is_some_and(|t| !t.is_empty()));
            let can = can_fake(c);
            out.push(ColumnView {
                table: name.clone(),
                col: c.name.clone(),
                data_type: c.data_type.clone(),
                kind,
                required: !c.nullable,
                fakeable: can,
                default_rule: default_rule(c, kind),
                sample: sample.and_then(short),
                fake: sample
                    .filter(|_| can)
                    .and_then(|v| short(&fake(key, v, kind, c, level))),
            });
        }
    }
    Ok(out)
}

/// A few of the rows a plan takes from a table.
pub async fn sample(
    src: &mut Source<'_>,
    plan: &Plan,
    t: &Table,
    cols: &[&Col],
    n: usize,
) -> Result<Vec<Vec<Cell>>, AppError> {
    let keys = &plan.held[&t.name].keys;
    if !keys.is_empty() {
        let cond = key_in(src.engine, &typed(t, &t.key), &keys[..keys.len().min(n)]);
        return src.read(&t.name, cols, Some(&cond), None).await;
    }
    // Any rows will do where they are not picked by key; sorting a long table
    // for a sample would be a cost to the source for nothing.
    let page = Page {
        by: if t.key.is_empty() { &[] } else { &t.key },
        newest: true,
        n,
    };
    src.read(&t.name, cols, None, Some(page)).await
}

/// `table.column` → what it was detected as.
pub type Kinds = HashMap<String, Kind>;

pub fn column_id(table: &str, col: &str) -> String {
    format!("{table}.{col}")
}

/// The columns of `t` that are not part of any key.
pub fn free_cols<'t>(r: &Relations, t: &'t Table) -> Vec<&'t Col> {
    let referenced = r.referenced_cols(&t.name);
    t.columns
        .iter()
        .filter(|c| !t.is_key_col(&c.name) && !referenced.contains(&c.name))
        .collect()
}

/// Kinds that start with a longer code, because a column of that kind is unique
/// somewhere in the plan: a name or a phone number has few made-up values. The
/// level belongs to the kind, not the column, so the same value still becomes
/// the same made-up value in every table, and a slice and a whole copy agree.
/// Two levels, because a streamed copy cannot look back for a clash.
pub fn base_levels(r: &Relations, order: &[String], kinds: &Kinds) -> HashMap<Option<Kind>, u8> {
    order
        .iter()
        .filter_map(|n| r.table(n))
        .flat_map(|t| t.unique.iter().map(|u| column_id(&t.name, u)))
        .filter_map(|id| kinds.get(&id).copied())
        .filter(|k| matches!(k, Kind::Phone | Kind::Person))
        .map(|k| (Some(k), 2))
        .collect()
}

/// Every table of the schema with its keys, one catalog read per table.
pub async fn relations(
    conn: &Arc<dyn EngineConnection>,
    schema: &str,
) -> Result<Relations, AppError> {
    let engine = conn.engine_info().engine;
    let mut tables = Vec::new();
    for info in conn.list_tables(schema).await? {
        let meta = conn.table_meta(schema, &info.name).await?;
        tables.push(Table::new(engine, &info.name, &meta, info.approx_row_count));
    }
    Ok(Relations::new(engine, tables))
}

/// `SELECT key FROM dest WHERE key IN (…)`, for the "already there" test.
pub fn select_keys(engine: Engine, schema: &str, t: &Table, keys: &[Vec<Cell>]) -> String {
    let list = t
        .key
        .iter()
        .filter_map(|k| t.col(k))
        .map(|c| read_expr(engine, c))
        .collect::<Vec<_>>()
        .join(", ");
    format!(
        "SELECT {list} FROM {} WHERE {}",
        table_ref(engine, schema, &t.name),
        key_in(engine, &typed(t, &t.key), keys)
    )
}
