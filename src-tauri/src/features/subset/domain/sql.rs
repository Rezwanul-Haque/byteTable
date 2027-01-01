//! The SQL a copy is made of. Values cross engines as text the source printed
//! exactly ([`read_expr`]) and are written as literals the destination parses
//! exactly ([`lit`]), so nothing is rounded or cut on the way: the grid's own
//! decoding shortens long binary values, which would be wrong here.

use regex::Regex;
use std::sync::LazyLock;

use serde_json::Value;

use crate::shared::engine::{postgres_string_literal, Engine};
use crate::shared::sql_lex::{lex, Tok};

use super::types::Ty;
use super::{Col, Fk, Relations, Table};

/// One value in transit.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Cell {
    Null,
    /// A number, as printed.
    Num(String),
    Text(String),
    /// Hex digits, no prefix.
    Bytes(String),
}

impl Cell {
    pub fn text(&self) -> Option<&str> {
        match self {
            Cell::Null => None,
            Cell::Num(s) | Cell::Text(s) | Cell::Bytes(s) => Some(s),
        }
    }

    /// For showing: binary gets its `0x` back.
    pub fn display(&self) -> Option<String> {
        match self {
            Cell::Bytes(h) => Some(format!("0x{}", h.to_ascii_lowercase())),
            other => other.text().map(str::to_string),
        }
    }

    /// A form two databases agree on for the same key: UUID case, trailing
    /// zeros and CHAR padding differ between engines.
    pub fn key_part(&self) -> String {
        match self {
            Cell::Null => "\u{0}".into(),
            Cell::Num(s) if s.contains('.') && !s.contains(['e', 'E']) => {
                s.trim_end_matches('0').trim_end_matches('.').to_string()
            }
            Cell::Num(s) => s.clone(),
            Cell::Text(s) => {
                let s = s.trim_end();
                if s.len() == 36 && UUID.is_match(s) {
                    s.to_ascii_lowercase()
                } else {
                    s.to_string()
                }
            }
            Cell::Bytes(h) => h.to_ascii_lowercase(),
        }
    }
}

static UUID: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
        .expect("uuid pattern")
});
static NUMBER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^-?\d+(\.\d+)?([eE][+-]?\d+)?$").expect("number pattern"));

pub fn key_string(cells: &[Cell]) -> String {
    cells
        .iter()
        .map(Cell::key_part)
        .collect::<Vec<_>>()
        .join("\u{1}")
}

pub fn ident(engine: Engine, name: &str) -> String {
    match engine {
        Engine::Mysql | Engine::Clickhouse => format!("`{}`", name.replace('`', "``")),
        Engine::Mssql => format!("[{}]", name.replace(']', "]]")),
        _ => format!("\"{}\"", name.replace('"', "\"\"")),
    }
}

pub fn idents(engine: Engine, names: &[String]) -> String {
    names
        .iter()
        .map(|n| ident(engine, n))
        .collect::<Vec<_>>()
        .join(", ")
}

pub fn table_ref(engine: Engine, schema: &str, table: &str) -> String {
    format!("{}.{}", ident(engine, schema), ident(engine, table))
}

/// A SELECT expression printing the column exactly, as text.
pub fn read_expr(engine: Engine, col: &Col) -> String {
    let c = ident(engine, &col.name);
    let binary = matches!(col.ty, Ty::Binary { .. });
    match engine {
        // A SQLite value carries its own type, whatever the column declares:
        // the first letter says which.
        Engine::Sqlite => format!(
            "CASE typeof({c}) WHEN 'integer' THEN 'n' || {c} \
             WHEN 'real' THEN 'n' || CASE WHEN CAST(printf('%!.15g', {c}) AS REAL) = {c} \
             THEN printf('%!.15g', {c}) ELSE printf('%!.17g', {c}) END \
             WHEN 'text' THEN 't' || {c} WHEN 'blob' THEN 'b' || hex({c}) END"
        ),
        Engine::Postgres => match col.ty {
            Ty::Binary { .. } => format!("encode({c}, 'hex')"),
            Ty::TimestampTz => format!("({c} AT TIME ZONE 'UTC')::text"),
            Ty::Decimal(_) => format!("{c}::numeric::text"),
            _ => format!("{c}::text"),
        },
        Engine::Mysql => match col.ty {
            _ if binary => format!("HEX({c})"),
            Ty::Float => format!("CAST({c} + 0e0 AS CHAR)"),
            Ty::Bool | Ty::Int { .. } => format!("CAST({c} + 0 AS CHAR)"),
            _ => format!("CAST({c} AS CHAR)"),
        },
        Engine::Mssql => match col.ty {
            Ty::Binary { .. } => {
                format!("CONVERT(varchar(max), CAST({c} AS varbinary(max)), 2)")
            }
            Ty::Date | Ty::Time | Ty::Timestamp => {
                format!("REPLACE(CONVERT(varchar(40), {c}, 126), 'T', ' ')")
            }
            Ty::TimestampTz => format!(
                "REPLACE(CONVERT(varchar(40), \
                 CAST(SWITCHOFFSET({c}, '+00:00') AS datetime2(7)), 126), 'T', ' ')"
            ),
            Ty::Float => format!("CONVERT(varchar(40), CAST({c} AS float), 3)"),
            Ty::Decimal(_) => format!("CONVERT(varchar(60), {c}, 2)"),
            _ => format!("CAST({c} AS nvarchar(max))"),
        },
        _ => format!("toString({c})"),
    }
}

/// What came back for [`read_expr`].
pub fn cell(engine: Engine, ty: Ty, v: &Value) -> Cell {
    let text = match v {
        Value::Null => return Cell::Null,
        Value::String(s) => s.clone(),
        other => other.to_string(),
    };
    if engine == Engine::Sqlite {
        let body = text.get(1..).unwrap_or("").to_string();
        return match text.as_bytes().first() {
            Some(b'n') => Cell::Num(body),
            Some(b'b') => Cell::Bytes(body),
            _ => Cell::Text(body),
        };
    }
    match ty {
        Ty::Binary { .. } => Cell::Bytes(text),
        Ty::Bool => Cell::Num(match text.as_str() {
            "true" | "t" => "1".into(),
            "false" | "f" => "0".into(),
            _ => text,
        }),
        _ if ty.is_number() => Cell::Num(text.trim().to_string()),
        _ => Cell::Text(text),
    }
}

pub fn string_lit(engine: Engine, s: &str) -> String {
    let standard = || format!("'{}'", s.replace('\'', "''"));
    match engine {
        Engine::Postgres => postgres_string_literal(s),
        // Hex, because whether `\` escapes depends on the server's sql_mode.
        Engine::Mysql if s.contains('\\') => format!("_utf8mb4 X'{}'", hex(s.as_bytes())),
        Engine::Clickhouse => crate::shared::engine::backslash_escaped_string_literal(s),
        // N'…' only when needed: on a varchar key it would defeat the index.
        Engine::Mssql if !s.is_ascii() => format!("N{}", standard()),
        _ => standard(),
    }
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn unhex(s: &str) -> Option<Vec<u8>> {
    (s.len() % 2 == 0 && s.is_ascii()).then_some(())?;
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).ok())
        .collect()
}

/// A value as a literal for a column of type `ty` on `engine`.
pub fn lit(engine: Engine, v: &Cell, ty: Ty) -> String {
    match v {
        Cell::Null => "NULL".into(),
        Cell::Bytes(h) => {
            // Bytes bound for a text column: their text, when they are text.
            if !matches!(ty, Ty::Binary { .. }) && engine != Engine::Sqlite {
                if let Some(s) = unhex(h).and_then(|b| String::from_utf8(b).ok()) {
                    return string_lit(engine, &s);
                }
            }
            match engine {
                Engine::Postgres => format!("'\\x{h}'::bytea"),
                Engine::Mssql => format!("0x{h}"),
                Engine::Clickhouse => format!("unhex('{h}')"),
                _ => format!("X'{h}'"),
            }
        }
        Cell::Num(s) => {
            if engine == Engine::Postgres && ty == Ty::Bool {
                return if NUMBER.is_match(s) && s.trim_start_matches(['-', '0', '.']).is_empty() {
                    "FALSE".into()
                } else {
                    "TRUE".into()
                };
            }
            if engine == Engine::Sqlite && s.to_ascii_lowercase().contains("inf") {
                return if s.starts_with('-') {
                    "-9e999".into()
                } else {
                    "9e999".into()
                };
            }
            // A number bound for a text column stays text on a strict engine.
            let bare = ty.is_number() || ty == Ty::Bool || engine == Engine::Sqlite;
            if bare && NUMBER.is_match(s) {
                s.clone()
            } else {
                string_lit(engine, s)
            }
        }
        Cell::Text(s) => match (engine, ty) {
            (Engine::Postgres, Ty::TimestampTz)
                if s.starts_with(|c: char| c.is_ascii_digit())
                    && !s.ends_with("BC")
                    && !s.contains('+') =>
            {
                string_lit(engine, &format!("{s}+00"))
            }
            (Engine::Mssql, Ty::Timestamp) => {
                format!("CAST({} AS datetime2(7))", string_lit(engine, s))
            }
            (Engine::Mssql, Ty::TimestampTz) if !s.contains('+') => format!(
                "CAST({} AS datetimeoffset)",
                string_lit(engine, &format!("{s} +00:00"))
            ),
            _ => string_lit(engine, s),
        },
    }
}

/// `(a, b) IN …`, spelled the way every engine accepts.
pub fn key_in(engine: Engine, cols: &[(&str, Ty)], keys: &[Vec<Cell>]) -> String {
    if keys.is_empty() {
        return "1 = 0".into();
    }
    if let [(name, ty)] = cols {
        let vals = keys
            .iter()
            .map(|k| lit(engine, &k[0], *ty))
            .collect::<Vec<_>>()
            .join(", ");
        return format!("{} IN ({vals})", ident(engine, name));
    }
    keys.iter()
        .map(|k| {
            let ands = cols
                .iter()
                .zip(k)
                .map(|((name, ty), v)| format!("{} = {}", ident(engine, name), lit(engine, v, *ty)))
                .collect::<Vec<_>>()
                .join(" AND ");
            format!("({ands})")
        })
        .collect::<Vec<_>>()
        .join(" OR ")
}

/// The user's WHERE text, checked to be one condition and nothing else. `None`
/// when it is a statement, or could end the condition and start another.
pub fn condition(text: &str) -> Option<String> {
    let text = text.trim().trim_end_matches(';').trim_end();
    let mut depth = 0i32;
    for t in lex(text) {
        match t.tok {
            Tok::Word(w) => {
                if matches!(
                    w.to_ascii_lowercase().as_str(),
                    "insert"
                        | "update"
                        | "delete"
                        | "drop"
                        | "alter"
                        | "truncate"
                        | "create"
                        | "merge"
                        | "exec"
                        | "execute"
                        | "grant"
                ) {
                    return None;
                }
            }
            Tok::Punct('(') => depth += 1,
            Tok::Punct(')') => {
                depth -= 1;
                if depth < 0 {
                    return None;
                }
            }
            Tok::Punct(';') => return None,
            _ => {}
        }
    }
    (depth == 0).then(|| text.to_string())
}

/// A default worth carrying over: a constant, or "now". Anything else (a
/// sequence, a function of the source) is left out of a created table.
fn default_sql(src: Engine, dest: Engine, col: &Col) -> Option<String> {
    static QUOTED: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?s)^N?'((?:[^']|'')*)'(?:::[a-z ]+(?:\(\d+\))?)?$").expect("default pattern")
    });
    let raw = col.default.as_deref()?.trim();
    let raw = raw
        .strip_prefix('(')
        .and_then(|r| r.strip_suffix(')'))
        .unwrap_or(raw);
    let lower = raw.to_ascii_lowercase();
    let is_time = matches!(col.ty, Ty::Timestamp | Ty::TimestampTz);
    if is_time {
        let now = lower.starts_with("current_timestamp")
            || matches!(lower.as_str(), "now()" | "getdate()" | "sysdatetime()");
        return now.then(|| match dest {
            Engine::Mysql => match precision(&col.data_type, src, dest) {
                Some(p) => format!("CURRENT_TIMESTAMP({p})"),
                None => "CURRENT_TIMESTAMP".into(),
            },
            _ => "CURRENT_TIMESTAMP".into(),
        });
    }
    if dest == Engine::Mysql && matches!(col.ty, Ty::Text { max: None } | Ty::Json) {
        return None;
    }
    match col.ty {
        Ty::Bool => {
            let v = match lower.trim_matches('\'') {
                "true" | "1" | "b'1" => "1",
                "false" | "0" | "b'0" => "0",
                _ => return None,
            };
            Some(lit(dest, &Cell::Num(v.into()), Ty::Bool))
        }
        t if t.is_number() => {
            let n = raw.trim_matches(['(', ')', '\'']);
            NUMBER.is_match(n).then(|| n.to_string())
        }
        Ty::Text { .. } => match QUOTED.captures(raw) {
            Some(c) => Some(string_lit(dest, &c[1].replace("''", "'"))),
            // MySQL reports a text default without its quotes.
            None if src == Engine::Mysql => Some(string_lit(dest, raw)),
            None => None,
        },
        _ => None,
    }
}

/// MySQL wants CURRENT_TIMESTAMP's precision to match the column's.
fn precision(raw: &str, src: Engine, dest: Engine) -> Option<u32> {
    if src != dest {
        return Some(6);
    }
    let open = raw.find('(')?;
    raw[open + 1..].trim_end_matches(')').parse().ok()
}

/// `CREATE TABLE`, then the statements that add its foreign keys once every
/// table exists. SQLite can only declare them inline, and lets them point at a
/// table that comes later. `reachable`: the tables that will exist by then.
pub fn create_table(
    rel: &Relations,
    t: &Table,
    dest: Engine,
    schema: &str,
    unknown_types: &[String],
    reachable: &dyn Fn(&str) -> bool,
) -> (String, Vec<String>) {
    let same = rel.engine == dest;
    let referenced = rel.referenced_cols(&t.name);
    let mut lines: Vec<String> = Vec::new();
    for c in &t.columns {
        let in_key = t.is_key_col(&c.name) || referenced.contains(&c.name);
        let ty = if same && !unknown_types.contains(&c.data_type) {
            c.data_type.clone()
        } else {
            c.ty.nearest(dest, in_key)
        };
        let auto = c.auto_increment && matches!(c.ty, Ty::Int { .. });
        let mut line = format!("{} {ty}", ident(dest, &c.name));
        match dest {
            Engine::Postgres if auto => line.push_str(" GENERATED BY DEFAULT AS IDENTITY"),
            Engine::Mssql if auto => line.push_str(" IDENTITY(1,1)"),
            _ => {
                if let Some(d) = default_sql(rel.engine, dest, c) {
                    line.push_str(&format!(" DEFAULT {d}"));
                }
            }
        }
        if !c.nullable || (c.pk && dest != Engine::Sqlite) {
            line.push_str(" NOT NULL");
        } else if dest == Engine::Mysql && c.data_type.eq_ignore_ascii_case("timestamp") {
            // A bare TIMESTAMP is NOT NULL on older MySQL.
            line.push_str(" NULL");
        }
        if dest == Engine::Mysql && auto {
            line.push_str(" AUTO_INCREMENT");
        }
        lines.push(line);
    }
    let pk = t.pk();
    if pk.is_empty() && t.key.is_empty() {
        // Nothing tells its rows apart at the source either.
    } else if pk.is_empty() {
        lines.push(format!("UNIQUE ({})", idents(dest, &t.key)));
    } else {
        lines.push(format!("PRIMARY KEY ({})", idents(dest, &pk)));
    }
    // What another table's foreign key points at must be unique.
    let mut seen: Vec<Vec<String>> = vec![if pk.is_empty() { t.key.clone() } else { pk }];
    for fk in rel.tables.iter().flat_map(|x| &x.fks) {
        if fk.ref_table == t.name && !seen.contains(&fk.ref_cols) {
            lines.push(format!("UNIQUE ({})", idents(dest, &fk.ref_cols)));
            seen.push(fk.ref_cols.clone());
        }
    }
    // MySQL wants an auto-increment column to lead some key, and it need not be
    // the primary one.
    if dest == Engine::Mysql {
        for c in t
            .columns
            .iter()
            .filter(|c| c.auto_increment && matches!(c.ty, Ty::Int { .. }))
        {
            if !seen.iter().any(|k| k.first() == Some(&c.name)) {
                lines.push(format!("KEY ({})", ident(dest, &c.name)));
            }
        }
    }
    let name = table_ref(dest, schema, &t.name);
    let fk_sql = |fk: &Fk, target: String| {
        format!(
            "FOREIGN KEY ({}) REFERENCES {target} ({})",
            idents(dest, &fk.cols),
            idents(dest, &fk.ref_cols)
        )
    };
    let fks = t.fks.iter().filter(|f| reachable(&f.ref_table));
    let mut later = Vec::new();
    for fk in fks {
        if dest == Engine::Sqlite {
            lines.push(fk_sql(fk, ident(dest, &fk.ref_table)));
        } else {
            later.push(format!(
                "ALTER TABLE {name} ADD {}",
                fk_sql(fk, table_ref(dest, schema, &fk.ref_table))
            ));
        }
    }
    (
        format!("CREATE TABLE {name} (\n  {}\n)", lines.join(",\n  ")),
        later,
    )
}

/// The rows that come after `key` in key order, for reading a table a page at
/// a time without counting past what was already read.
pub fn after_key(engine: Engine, cols: &[(&str, Ty)], key: &[Cell]) -> String {
    (0..cols.len())
        .map(|i| {
            let part = |j: usize, op: &str| {
                let (name, ty) = cols[j];
                format!("{} {op} {}", ident(engine, name), lit(engine, &key[j], ty))
            };
            let mut ands: Vec<String> = (0..i).map(|j| part(j, "=")).collect();
            ands.push(part(i, ">"));
            format!("({})", ands.join(" AND "))
        })
        .collect::<Vec<_>>()
        .join(" OR ")
}

/// The source's other indexes, for a table the copy creates. Never UNIQUE: the
/// metadata does not say when a unique index covers only some rows, and one
/// that claimed too much would refuse the copy. An index over a column too wide
/// for the engine to index is left out.
pub fn create_indexes(rel: &Relations, t: &Table, dest: Engine, schema: &str) -> Vec<String> {
    let referenced = rel.referenced_cols(&t.name);
    let mut seen: Vec<&Vec<String>> = Vec::new();
    let mut out = Vec::new();
    for cols in &t.indexes {
        let mut width = 0;
        let fits = cols.iter().all(|n| {
            let Some(c) = t.col(n) else { return false };
            let in_key = t.is_key_col(n) || referenced.contains(n);
            let ty = if rel.engine == dest {
                c.ty
            } else {
                Ty::parse(dest, &c.ty.nearest(dest, in_key))
            };
            match ty {
                Ty::Json | Ty::Other | Ty::Binary { .. } => false,
                Ty::Text { max } if matches!(dest, Engine::Mysql | Engine::Mssql) => {
                    width += max.unwrap_or(u32::MAX / 4);
                    width <= 700
                }
                _ => true,
            }
        });
        if !fits || *cols == t.key || seen.contains(&cols) {
            continue;
        }
        seen.push(cols);
        let table = table_ref(dest, schema, &t.name);
        let list = idents(dest, cols);
        let name = format!("{}_{}_idx", t.name, cols.join("_"));
        out.push(match dest {
            // Postgres and MySQL pick a free name themselves.
            Engine::Postgres => format!("CREATE INDEX ON {table} ({list})"),
            Engine::Mysql => format!("ALTER TABLE {table} ADD INDEX ({list})"),
            Engine::Sqlite => format!(
                "CREATE INDEX IF NOT EXISTS {}.{} ON {} ({list})",
                ident(dest, schema),
                ident(dest, &name),
                ident(dest, &t.name)
            ),
            _ => {
                let short: String = name.chars().take(120).collect();
                format!("CREATE INDEX {} ON {table} ({list})", ident(dest, &short))
            }
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_page_starts_after_the_last_key() {
        let int = Ty::Int { digits: 9 };
        let k = [Cell::Num("3".into()), Cell::Num("7".into())];
        assert_eq!(
            after_key(Engine::Sqlite, &[("a", int), ("b", int)], &k),
            r#"("a" > 3) OR ("a" = 3 AND "b" > 7)"#
        );
    }

    #[test]
    fn a_condition_is_only_ever_a_condition() {
        assert_eq!(condition("status = 'x';").as_deref(), Some("status = 'x'"));
        // The word inside a value is not a statement.
        assert!(condition("action = 'delete'").is_some());
        assert!(condition("DELETE FROM t").is_none());
        assert!(condition("1=1; SELECT 1").is_none());
        // Closing the wrapper early would let a second T-SQL statement run.
        assert!(condition("1=1) EXEC foo --").is_none());
        assert!(condition("1=1) SELECT (2").is_none());
        assert!(condition("(a = 1 OR b = 2) AND c = ')'").is_some());
    }

    #[test]
    fn literals_survive_quotes_backslashes_and_time_zones() {
        let t = |s: &str| Cell::Text(s.into());
        let text = Ty::Text { max: None };
        assert_eq!(lit(Engine::Sqlite, &t("O'B"), text), "'O''B'");
        assert_eq!(lit(Engine::Mysql, &t(r"a\"), text), "_utf8mb4 X'615c'");
        assert_eq!(lit(Engine::Postgres, &t(r"a\"), text), r"E'a\\'");
        assert_eq!(
            lit(Engine::Postgres, &t("2024-01-01 10:00:00"), Ty::TimestampTz),
            "'2024-01-01 10:00:00+00'"
        );
        assert_eq!(
            lit(Engine::Postgres, &t("infinity"), Ty::TimestampTz),
            "'infinity'"
        );
        let n = |s: &str| Cell::Num(s.into());
        assert_eq!(lit(Engine::Postgres, &n("0"), Ty::Bool), "FALSE");
        assert_eq!(lit(Engine::Postgres, &n("1"), Ty::Bool), "TRUE");
        assert_eq!(lit(Engine::Postgres, &n("NaN"), Ty::Float), "'NaN'");
        assert_eq!(lit(Engine::Postgres, &n("5"), text), "'5'");
        assert_eq!(lit(Engine::Sqlite, &n("5"), text), "5");
    }

    #[test]
    fn keys_match_across_engines() {
        let a = [Cell::Text("6F9619FF-8B86-D011-B42D-00C04FC964FF".into())];
        let b = [Cell::Text("6f9619ff-8b86-d011-b42d-00c04fc964ff".into())];
        assert_eq!(key_string(&a), key_string(&b));
        assert_eq!(
            key_string(&[Cell::Num("1.50".into())]),
            key_string(&[Cell::Num("1.5".into())])
        );
    }
}
