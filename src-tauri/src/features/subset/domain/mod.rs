//! What a masked copy is made of: tables and how they point at each other,
//! which columns are sensitive, and the rule each column follows. Pure.

pub mod fake;
pub mod sql;
pub mod types;

use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::features::agent_access::domain::mask::{kind_of as mask_kind, MaskKind};
use crate::features::settings::domain::MaskSettings;
use crate::shared::engine::{ConnectionParams, Engine, TableMeta};

use sql::Cell;
use types::Ty;

/// The most rows one copy may hold.
pub const MAX_ROWS: usize = 50_000;

/// The same for a whole database at so many rows per table. Higher, because
/// its rows are streamed: only their keys are held.
pub const MAX_WHOLE_ROWS: usize = 500_000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Col {
    pub name: String,
    /// As the engine displays it.
    pub data_type: String,
    pub ty: Ty,
    pub pk: bool,
    pub nullable: bool,
    pub default: Option<String>,
    pub auto_increment: bool,
}

/// A foreign key: `cols[i]` points at `ref_cols[i]`. The tuple is the key.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Fk {
    pub cols: Vec<String>,
    pub ref_table: String,
    pub ref_cols: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct Table {
    pub name: String,
    pub columns: Vec<Col>,
    /// What tells its rows apart: the primary key, else a unique index. Empty
    /// when it has neither, and then the table cannot be copied.
    pub key: Vec<String>,
    pub fks: Vec<Fk>,
    /// Single columns with a unique index of their own.
    pub unique: Vec<String>,
    /// Columns of its other indexes, for a table the copy has to create.
    pub indexes: Vec<Vec<String>>,
    pub rows: Option<u64>,
}

impl Table {
    /// The primary key, in key order. Empty when the table has none.
    pub fn pk(&self) -> Vec<String> {
        if self.columns.iter().any(|c| c.pk) {
            self.key.clone()
        } else {
            Vec::new()
        }
    }

    pub fn col(&self, name: &str) -> Option<&Col> {
        self.columns.iter().find(|c| c.name == name)
    }

    pub fn is_key_col(&self, name: &str) -> bool {
        self.key.iter().any(|k| k == name)
            || self.columns.iter().any(|c| c.pk && c.name == name)
            || self.fks.iter().any(|f| f.cols.iter().any(|c| c == name))
    }

    /// The table's facts from its metadata. Foreign keys are resolved against
    /// the schema's other tables later, by [`Relations::new`].
    pub fn new(engine: Engine, name: &str, meta: &TableMeta, rows: Option<u64>) -> Self {
        let columns: Vec<Col> = meta
            .columns
            .iter()
            .map(|c| Col {
                name: c.name.clone(),
                data_type: c.data_type.clone(),
                ty: Ty::parse(engine, &c.data_type),
                pk: c.pk,
                nullable: c.nullable,
                default: c.default_value.clone(),
                auto_increment: c.auto_increment,
            })
            .collect();
        // In the key's own order, which need not be the columns' order.
        let mut key: Vec<String> = columns
            .iter()
            .filter(|c| c.pk)
            .map(|c| c.name.clone())
            .collect();
        if let Some(ix) = meta.indexes.iter().find(|ix| {
            ix.primary
                && ix.columns.len() == key.len()
                && ix.columns.iter().all(|c| key.contains(c))
        }) {
            key = ix.columns.clone();
        }
        if key.is_empty() {
            key = meta
                .indexes
                .iter()
                .find(|ix| {
                    ix.unique
                        && !ix.columns.is_empty()
                        && ix
                            .columns
                            .iter()
                            .all(|n| columns.iter().any(|c| &c.name == n && !c.nullable))
                })
                .map(|ix| ix.columns.clone())
                .unwrap_or_default();
        }
        Self {
            name: name.into(),
            key,
            fks: meta
                .foreign_keys
                .iter()
                .map(|f| Fk {
                    cols: f.columns.clone(),
                    ref_table: f.ref_table.clone(),
                    ref_cols: f.ref_columns.clone(),
                })
                .collect(),
            unique: meta
                .indexes
                .iter()
                .filter(|ix| ix.unique && ix.columns.len() == 1)
                .map(|ix| ix.columns[0].clone())
                .collect(),
            indexes: meta
                .indexes
                .iter()
                .filter(|ix| !ix.primary && !ix.columns.is_empty())
                .map(|ix| ix.columns.clone())
                .collect(),
            columns,
            rows,
        }
    }
}

/// Every table of a schema and how they point at each other.
#[derive(Debug, Clone)]
pub struct Relations {
    pub engine: Engine,
    pub tables: Vec<Table>,
}

impl Relations {
    /// Foreign keys are matched to their table by name, ignoring case where
    /// the exact name is absent (SQLite and MySQL both allow it). One that
    /// names columns the engine could not resolve is dropped.
    pub fn new(engine: Engine, mut tables: Vec<Table>) -> Self {
        let shapes: Vec<(String, Vec<String>)> = tables
            .iter()
            .map(|t| {
                (
                    t.name.clone(),
                    t.columns.iter().map(|c| c.name.clone()).collect(),
                )
            })
            .collect();
        let pick = |names: &mut dyn Iterator<Item = &String>, want: &str| {
            let all: Vec<&String> = names.collect();
            all.iter()
                .find(|n| n.as_str() == want)
                .or_else(|| all.iter().find(|n| n.eq_ignore_ascii_case(want)))
                .map(|n| n.to_string())
        };
        for t in &mut tables {
            let own = &t.columns;
            t.fks.retain_mut(|fk| {
                if fk.cols.is_empty() || fk.cols.len() != fk.ref_cols.len() {
                    return false;
                }
                for c in &mut fk.cols {
                    match pick(&mut own.iter().map(|c| &c.name), c) {
                        Some(n) => *c = n,
                        None => return false,
                    }
                }
                let Some(target) = pick(&mut shapes.iter().map(|(n, _)| n), &fk.ref_table) else {
                    // Another schema's table: kept, so the check can report it.
                    return fk.ref_cols.iter().all(|c| !c.is_empty());
                };
                let cols = &shapes.iter().find(|(n, _)| *n == target).expect("picked").1;
                fk.ref_table = target;
                for c in &mut fk.ref_cols {
                    match pick(&mut cols.iter(), c) {
                        Some(n) => *c = n,
                        None => return false,
                    }
                }
                true
            });
        }
        Self { engine, tables }
    }

    pub fn table(&self, name: &str) -> Option<&Table> {
        self.tables.iter().find(|t| t.name == name)
    }

    /// Columns that put a table without a key in a repeatable order. Rows equal
    /// in all of them are as good as each other.
    pub fn loose_order(&self, t: &Table) -> Vec<String> {
        t.columns
            .iter()
            .filter(|c| match c.ty {
                Ty::Json | Ty::Other | Ty::Binary { .. } => false,
                Ty::Text { max } => max.is_some() || self.engine != Engine::Mssql,
                _ => true,
            })
            .map(|c| c.name.clone())
            .collect()
    }

    /// The table, when its rows can be followed and copied.
    pub fn copyable(&self, name: &str) -> Option<&Table> {
        self.table(name).filter(|t| !t.key.is_empty())
    }

    /// Columns of `table` some foreign key points at. They are keys as much as
    /// the primary key is: changing one would break the join.
    pub fn referenced_cols(&self, table: &str) -> HashSet<String> {
        self.tables
            .iter()
            .flat_map(|t| &t.fks)
            .filter(|f| f.ref_table == table)
            .flat_map(|f| f.ref_cols.iter().cloned())
            .collect()
    }

    /// The tables in insert order, each after every table it points at, as far
    /// as cycles allow. A foreign key whose target comes later (or is its own
    /// table) is "late": see [`Relations::late`].
    pub fn order(&self, names: &[String]) -> Vec<String> {
        fn visit(
            r: &Relations,
            t: &str,
            names: &[String],
            seen: &mut HashSet<String>,
            out: &mut Vec<String>,
        ) {
            if !seen.insert(t.to_string()) {
                return;
            }
            for f in r.table(t).map(|x| x.fks.as_slice()).unwrap_or_default() {
                if f.ref_table != t && names.contains(&f.ref_table) {
                    visit(r, &f.ref_table, names, seen, out);
                }
            }
            out.push(t.to_string());
        }
        let mut seen = HashSet::new();
        let mut out = Vec::new();
        for n in names {
            visit(self, n, names, &mut seen, &mut out);
        }
        out
    }

    /// The foreign keys of `table` whose target is not in place yet when the
    /// table is filled.
    pub fn late<'a>(&'a self, table: &'a Table, order: &[String]) -> Vec<&'a Fk> {
        let at = |n: &str| order.iter().position(|o| o == n);
        let own = at(&table.name);
        table
            .fks
            .iter()
            .filter(|f| at(&f.ref_table).is_some() && at(&f.ref_table) >= own)
            .collect()
    }
}

// ---- sensitive columns ------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Email,
    Phone,
    Secret,
    Person,
    Custom,
}

impl From<MaskKind> for Kind {
    fn from(k: MaskKind) -> Self {
        match k {
            MaskKind::Email => Kind::Email,
            MaskKind::Phone => Kind::Phone,
            MaskKind::Secret => Kind::Secret,
            MaskKind::Person => Kind::Person,
            MaskKind::Custom => Kind::Custom,
        }
    }
}

static PERSON: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)(^|_)(full_?name|first_?name|last_?name|surname|address|street|postcode|zip_?code|birth_?date|dob)($|_)",
    )
    .expect("person pattern")
});

/// What a column was detected as: by its name (the user's masking rules, then
/// names and addresses, always on here), then by what its values look like.
///
/// A flag or a time is not made sensitive by a neighbour's name:
/// `email_verified` and `token_expires_at` hold no email and no token.
pub fn kind_of<'c>(
    col: &Col,
    sample: impl IntoIterator<Item = &'c Cell>,
    cfg: &MaskSettings,
) -> Option<Kind> {
    let by_name = mask_kind(&Value::Null, &col.name, cfg)
        .map(Kind::from)
        .or_else(|| {
            let cfg = MaskSettings {
                mask_person: true,
                ..cfg.clone()
            };
            mask_kind(&Value::Null, &col.name, &cfg).map(Kind::from)
        })
        .or_else(|| PERSON.is_match(&col.name).then_some(Kind::Person));
    match col.ty {
        Ty::Bool => return by_name.filter(|k| *k == Kind::Custom),
        Ty::Date | Ty::Time | Ty::Timestamp | Ty::TimestampTz => {
            return by_name.filter(|k| matches!(k, Kind::Custom | Kind::Person))
        }
        _ => {}
    }
    by_name.or_else(|| {
        if !matches!(col.ty, Ty::Text { .. }) {
            return None;
        }
        sample.into_iter().find_map(|c| match c {
            Cell::Text(s) => mask_kind(&Value::String(s.clone()), "", cfg).map(Kind::from),
            _ => None,
        })
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Rule {
    /// A made-up value.
    Fake,
    /// NULL.
    Blank,
    /// The real value.
    Keep,
}

/// One column of the copy that can be given a rule, for step 3.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ColumnView {
    pub table: String,
    pub col: String,
    #[serde(rename = "type")]
    pub data_type: String,
    pub kind: Option<Kind>,
    /// The column needs a value, so it cannot be left empty.
    pub required: bool,
    /// Nothing made up would be accepted by this type (an enum, an array).
    pub fakeable: bool,
    pub default_rule: Rule,
    /// One real value, and what it would become.
    pub sample: Option<String>,
    pub fake: Option<String>,
}

pub fn can_fake(col: &Col) -> bool {
    col.ty != Ty::Other
}

/// Sensitive columns are replaced; everything else is copied. A sensitive
/// column that cannot take a made-up value is left empty where it may be.
pub fn default_rule(col: &Col, kind: Option<Kind>) -> Rule {
    match kind {
        None => Rule::Keep,
        Some(_) if can_fake(col) => Rule::Fake,
        Some(_) if col.nullable => Rule::Blank,
        Some(_) => Rule::Keep,
    }
}

/// `"table.column"` → rule, as chosen in step 3.
pub type Rules = HashMap<String, Rule>;

// ---- destinations -----------------------------------------------------------

/// Engines a copy can be written to. ClickHouse is not one: it has no
/// transactions, so a copy that failed halfway could not be taken back.
pub fn can_receive(engine: Engine) -> bool {
    matches!(
        engine,
        Engine::Sqlite | Engine::Postgres | Engine::Mysql | Engine::Mssql
    )
}

/// The schema a copy lands in. `None` for a MySQL connection saved without a
/// database: guessing one could empty the wrong tables.
pub fn landing_schema(params: &ConnectionParams) -> Option<String> {
    match params {
        ConnectionParams::Sqlite { .. } => Some("main".into()),
        ConnectionParams::Postgres { .. } => Some("public".into()),
        ConnectionParams::Mssql { .. } => Some("dbo".into()),
        ConnectionParams::Mysql { database, .. } => database.clone().filter(|d| !d.is_empty()),
        _ => None,
    }
}

/// Where a connection's data really lives, so two saved connections to the
/// same place are recognised as one. A whole database counts as one place
/// (a schema is not enough distance); for MySQL the schema is the database.
pub fn place(params: &ConnectionParams, schema: &str) -> String {
    let server = |engine: &str,
                  host: &str,
                  port: u16,
                  db: &Option<String>,
                  ssh: &Option<crate::shared::engine::SshConfig>| {
        let host = match host.to_ascii_lowercase().as_str() {
            "localhost" | "::1" => "127.0.0.1".to_string(),
            h => h.to_string(),
        };
        let via = ssh
            .as_ref()
            .map(|s| s.host.to_ascii_lowercase())
            .unwrap_or_default();
        let db = db.clone().unwrap_or_default().to_ascii_lowercase();
        let db = if engine == "mysql" {
            schema.to_ascii_lowercase()
        } else {
            db
        };
        format!("{engine}|{via}|{host}|{port}|{db}")
    };
    match params {
        ConnectionParams::Sqlite { path } => format!(
            "sqlite|{}",
            std::fs::canonicalize(path)
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_else(|_| path.clone())
        ),
        ConnectionParams::Mysql {
            host,
            port,
            database,
            ssh,
            ..
        } => server("mysql", host, *port, database, ssh),
        ConnectionParams::Postgres {
            host,
            port,
            database,
            ssh,
            ..
        } => server("postgres", host, *port, database, ssh),
        ConnectionParams::Mssql {
            host,
            port,
            database,
            ssh,
            ..
        } => server("mssql", host, *port, database, ssh),
        other => format!("{other:?}"),
    }
}

/// The server a connection reaches, whichever database it opens there. `None`
/// for a file.
pub fn server(params: &ConnectionParams) -> Option<String> {
    let mut p = params.clone();
    match &mut p {
        ConnectionParams::Mysql { database, .. }
        | ConnectionParams::Postgres { database, .. }
        | ConnectionParams::Mssql { database, .. } => *database = None,
        _ => return None,
    }
    Some(place(&p, ""))
}

/// `params`, opening another database on the same server.
pub fn with_database(params: &ConnectionParams, name: &str) -> ConnectionParams {
    let mut p = params.clone();
    if let ConnectionParams::Mysql { database, .. }
    | ConnectionParams::Postgres { database, .. }
    | ConnectionParams::Mssql { database, .. } = &mut p
    {
        *database = Some(name.to_string());
    }
    p
}

/// A database name every engine takes as it is, so what is typed is what is
/// made (Postgres and MySQL disagree on case and length otherwise).
pub fn database_name(name: &str) -> Option<&str> {
    let name = name.trim();
    let ok = name.len() <= 60
        && name.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
    ok.then_some(name)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn col(name: &str, ty: &str) -> Col {
        Col {
            name: name.into(),
            data_type: ty.into(),
            ty: Ty::parse(Engine::Postgres, ty),
            pk: false,
            nullable: true,
            default: None,
            auto_increment: false,
        }
    }

    fn table(name: &str, fks: &[(&str, &str)]) -> Table {
        let mut columns = vec![Col {
            pk: true,
            ..col("id", "integer")
        }];
        columns.extend(fks.iter().map(|(c, _)| col(c, "integer")));
        Table {
            name: name.into(),
            columns,
            key: vec!["id".into()],
            fks: fks
                .iter()
                .map(|(c, t)| Fk {
                    cols: vec![c.to_string()],
                    ref_table: t.to_string(),
                    ref_cols: vec!["id".into()],
                })
                .collect(),
            unique: vec![],
            indexes: vec![],
            rows: None,
        }
    }

    #[test]
    fn a_name_or_a_value_makes_a_column_sensitive() {
        let cfg = MaskSettings::default();
        assert!(!cfg.mask_person, "names are off on screen by default");
        let k = |name: &str, ty: &str, sample: &[&str]| {
            let cells: Vec<Cell> = sample.iter().map(|s| Cell::Text(s.to_string())).collect();
            kind_of(&col(name, ty), &cells, &cfg)
        };
        assert_eq!(k("email", "text", &[]), Some(Kind::Email));
        assert_eq!(
            k("note", "text", &["", "ada@byteshop.io"]),
            Some(Kind::Email)
        );
        assert_eq!(k("full_name", "text", &[]), Some(Kind::Person));
        assert_eq!(k("street", "text", &[]), Some(Kind::Person));
        assert_eq!(k("dob", "date", &[]), Some(Kind::Person));
        assert_eq!(k("status", "text", &["pending"]), None);
        assert_eq!(k("email_verified", "boolean", &[]), None);
        assert_eq!(k("token_expires_at", "timestamptz", &[]), None);
    }

    #[test]
    fn the_custom_list_is_honoured_and_a_switched_off_rule_is_not() {
        let cfg = MaskSettings {
            mask_email: false,
            mask_custom: "salary*".into(),
            ..Default::default()
        };
        assert_eq!(
            kind_of(&col("salary_usd", "numeric"), [], &cfg),
            Some(Kind::Custom)
        );
        assert_eq!(kind_of(&col("email", "text"), [], &cfg), None);
    }

    #[test]
    fn a_column_that_cannot_be_faked_is_blanked_or_flagged() {
        let mut c = col("phone_type", "phone_kind");
        assert_eq!(default_rule(&c, Some(Kind::Phone)), Rule::Blank);
        c.nullable = false;
        assert_eq!(default_rule(&c, Some(Kind::Phone)), Rule::Keep);
        assert_eq!(
            default_rule(&col("email", "text"), Some(Kind::Email)),
            Rule::Fake
        );
    }

    #[test]
    fn parents_come_first_and_cycles_are_marked_late() {
        let r = Relations::new(
            Engine::Postgres,
            vec![
                table("orders", &[("user_id", "users")]),
                table("users", &[("team_id", "teams"), ("boss_id", "users")]),
                table("teams", &[("lead_id", "users")]),
            ],
        );
        let names: Vec<String> = ["orders", "users", "teams"].map(String::from).to_vec();
        let order = r.order(&names);
        assert_eq!(order, ["teams", "users", "orders"]);
        let late = |t: &str| -> Vec<String> {
            r.late(r.table(t).unwrap(), &order)
                .iter()
                .map(|f| f.cols[0].clone())
                .collect()
        };
        assert_eq!(late("teams"), ["lead_id"]);
        assert_eq!(late("users"), ["boss_id"]);
        assert!(late("orders").is_empty());
    }

    #[test]
    fn database_names_are_plain() {
        assert_eq!(database_name(" shop_local "), Some("shop_local"));
        for bad in ["", "1shop", "a b", "a`b", "a;b", "a\"b"] {
            assert_eq!(database_name(bad), None, "{bad}");
        }
    }

    #[test]
    fn two_saved_connections_to_one_place_are_the_same_place() {
        let pg = |host: &str, db: &str| ConnectionParams::Postgres {
            host: host.into(),
            port: 5432,
            database: Some(db.into()),
            user: None,
            tls_mode: crate::shared::engine::TlsMode::Prefer,
            ssh: None,
        };
        assert_eq!(
            place(&pg("localhost", "shop"), "public"),
            place(&pg("127.0.0.1", "shop"), "public")
        );
        assert_ne!(
            place(&pg("localhost", "shop"), "public"),
            place(&pg("localhost", "dev"), "public")
        );
    }
}
