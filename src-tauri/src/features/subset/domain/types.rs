//! Column types, reduced to what a copy needs to know: how to read a value
//! exactly, how to write it back as a literal, what a made-up value must look
//! like to fit, and the nearest type on another engine.

use crate::shared::engine::Engine;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Ty {
    Bool,
    /// `digits`: how many decimal digits always fit.
    Int {
        digits: u8,
    },
    Decimal(Option<(u32, u32)>),
    Float,
    /// `max`: length limit in characters, when declared.
    Text {
        max: Option<u32>,
    },
    Binary {
        max: Option<u32>,
    },
    Uuid,
    Date,
    Time,
    Timestamp,
    /// A point in time: read and written as UTC.
    TimestampTz,
    Json,
    /// Enums, arrays, ranges, network types… Copied through their text form;
    /// never given a made-up value, because nothing made up would be accepted.
    Other,
}

impl Ty {
    pub fn is_number(self) -> bool {
        matches!(self, Ty::Int { .. } | Ty::Decimal(_) | Ty::Float)
    }

    pub fn parse(engine: Engine, raw: &str) -> Ty {
        let lower = raw.trim().to_ascii_lowercase();
        let mut t = lower.as_str();
        // ClickHouse wrappers.
        for wrapper in ["lowcardinality(", "nullable("] {
            if let Some(inner) = t.strip_prefix(wrapper).and_then(|s| s.strip_suffix(')')) {
                t = inner;
            }
        }
        if t.ends_with("[]") {
            return Ty::Other;
        }
        let (base, args) = match (t.find('('), t.rfind(')')) {
            (Some(open), Some(close)) if close > open => (
                format!("{} {}", &t[..open], &t[close + 1..]),
                t[open + 1..close]
                    .split(',')
                    .filter_map(|n| n.trim().parse::<u32>().ok())
                    .collect::<Vec<_>>(),
            ),
            _ => (t.to_string(), Vec::new()),
        };
        let words: Vec<&str> = base
            .split_whitespace()
            .filter(|w| !matches!(*w, "unsigned" | "signed" | "zerofill" | "identity"))
            .collect();
        let base = words.join(" ");
        let first = args.first().copied();
        let int = |digits| Ty::Int { digits };
        match base.as_str() {
            "bool" | "boolean" => Ty::Bool,
            "tinyint" if engine == Engine::Mysql && first == Some(1) => Ty::Bool,
            "bit" => match engine {
                Engine::Mssql => Ty::Bool,
                Engine::Mysql if first.unwrap_or(1) == 1 => Ty::Bool,
                Engine::Mysql => int(18),
                _ => Ty::Other,
            },
            "tinyint" | "uint8" => int(2),
            "int8" if engine == Engine::Clickhouse => int(2),
            "smallint" | "int2" | "smallserial" | "int16" | "uint16" => int(4),
            "mediumint" => int(6),
            // SQLite integers are 64-bit whatever the declared name says.
            "int" | "integer" if engine == Engine::Sqlite => int(18),
            "int" | "integer" | "int4" | "serial" | "int32" | "uint32" => int(9),
            "bigint" | "int8" | "bigserial" | "int64" | "uint64" | "oid" => int(18),
            "decimal" | "numeric" | "dec" | "number" => {
                Ty::Decimal(first.map(|p| (p, args.get(1).copied().unwrap_or(0))))
            }
            "money" | "smallmoney" => Ty::Decimal(Some((19, 4))),
            "float" | "double" | "double precision" | "real" | "float4" | "float8" | "float32"
            | "float64" => Ty::Float,
            "char" | "character" | "bpchar" | "varchar" | "character varying" | "nchar"
            | "nvarchar" | "varchar2" | "fixedstring" => Ty::Text { max: first },
            "tinytext" => Ty::Text { max: Some(255) },
            "text" | "mediumtext" | "longtext" | "ntext" | "string" | "clob" | "citext" => {
                Ty::Text { max: None }
            }
            "binary" | "varbinary" => Ty::Binary { max: first },
            "bytea" | "blob" | "tinyblob" | "mediumblob" | "longblob" | "image" => {
                Ty::Binary { max: None }
            }
            // MySQL's spatial types travel in their internal binary form.
            "geometry" | "point" | "linestring" | "polygon" | "multipoint" | "multilinestring"
            | "multipolygon" | "geometrycollection"
                if engine == Engine::Mysql =>
            {
                Ty::Binary { max: None }
            }
            "uuid" | "uniqueidentifier" => Ty::Uuid,
            "date" | "date32" => Ty::Date,
            "time" => Ty::Time,
            "timestamp" if engine == Engine::Mssql => Ty::Other,
            "timestamp" | "datetime" | "datetime2" | "smalldatetime" | "datetime64" => {
                Ty::Timestamp
            }
            "timestamptz" | "datetimeoffset" | "timestamp with time zone" => Ty::TimestampTz,
            "json" | "jsonb" => Ty::Json,
            // SQLite lets a column declare anything, or nothing.
            _ if engine == Engine::Sqlite => {
                if base.contains("int") {
                    int(18)
                } else {
                    Ty::Text { max: None }
                }
            }
            _ => Ty::Other,
        }
    }

    /// The nearest type on `dest`. `in_key`: the column is part of a key or a
    /// foreign key, where MySQL and SQL Server refuse unbounded types.
    pub fn nearest(self, dest: Engine, in_key: bool) -> String {
        use Engine::{Mssql, Mysql, Postgres};
        let s = |s: &str| s.to_string();
        match (self, dest) {
            (Ty::Bool, Postgres) => s("boolean"),
            (Ty::Bool, Mysql) => s("tinyint(1)"),
            (Ty::Bool, Mssql) => s("bit"),
            (Ty::Bool, _) => s("BOOLEAN"),
            (Ty::Int { digits }, Postgres | Mysql | Mssql) => match digits {
                0..=4 => s("smallint"),
                5..=9 => s("int"),
                _ => s("bigint"),
            },
            (Ty::Int { .. }, _) => s("INTEGER"),
            (Ty::Decimal(Some((p, sc))), Postgres) => format!("numeric({p},{sc})"),
            (Ty::Decimal(None), Postgres) => s("numeric"),
            (Ty::Decimal(Some((p, sc))), Mysql | Mssql) => {
                let p = p.min(if dest == Mysql { 65 } else { 38 });
                format!("decimal({p},{})", sc.min(30).min(p))
            }
            (Ty::Decimal(None), Mysql | Mssql) => s("decimal(38,10)"),
            (Ty::Decimal(_), _) => s("NUMERIC"),
            (Ty::Float, Postgres) => s("double precision"),
            (Ty::Float, Mysql) => s("double"),
            (Ty::Float, Mssql) => s("float"),
            (Ty::Float, _) => s("REAL"),
            (Ty::Text { max }, Postgres) => match max {
                Some(n) => format!("varchar({n})"),
                None => s("text"),
            },
            (Ty::Text { max }, Mysql) => match (max, in_key) {
                (Some(n), _) if n <= 8000 && !(in_key && n > 255) => format!("varchar({n})"),
                (_, true) => s("varchar(255)"),
                _ => s("longtext"),
            },
            (Ty::Text { max }, Mssql) => match (max, in_key) {
                (Some(n), _) if n <= 4000 && !(in_key && n > 450) => format!("nvarchar({n})"),
                (_, true) => s("nvarchar(450)"),
                _ => s("nvarchar(max)"),
            },
            (Ty::Text { .. }, _) => s("TEXT"),
            (Ty::Binary { .. }, Postgres) => s("bytea"),
            (Ty::Binary { max }, Mysql) => match (max, in_key) {
                (Some(n), _) if n <= 8000 && !(in_key && n > 255) => format!("varbinary({n})"),
                (_, true) => s("varbinary(255)"),
                _ => s("longblob"),
            },
            (Ty::Binary { max }, Mssql) => match (max, in_key) {
                (Some(n), _) if n <= 8000 && !(in_key && n > 900) => format!("varbinary({n})"),
                (_, true) => s("varbinary(900)"),
                _ => s("varbinary(max)"),
            },
            (Ty::Binary { .. }, _) => s("BLOB"),
            (Ty::Uuid, Postgres) => s("uuid"),
            (Ty::Uuid, Mysql) => s("char(36)"),
            (Ty::Uuid, Mssql) => s("uniqueidentifier"),
            (Ty::Uuid, _) => s("TEXT"),
            (Ty::Date, _) => s("date"),
            (Ty::Time, Mysql) => s("time(6)"),
            (Ty::Time, _) => s("time"),
            (Ty::Timestamp, Postgres) => s("timestamp"),
            (Ty::Timestamp | Ty::TimestampTz, Mysql) => s("datetime(6)"),
            (Ty::Timestamp, Mssql) => s("datetime2"),
            (Ty::TimestampTz, Postgres) => s("timestamptz"),
            (Ty::TimestampTz, Mssql) => s("datetimeoffset"),
            (Ty::Timestamp | Ty::TimestampTz, _) => s("datetime"),
            (Ty::Json, Postgres) => s("jsonb"),
            (Ty::Json, Mysql) => s("json"),
            (Ty::Json | Ty::Other, _) => Ty::Text { max: None }.nearest(dest, in_key),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_same_name_means_what_its_engine_says() {
        use Engine::*;
        assert_eq!(Ty::parse(Mysql, "tinyint(1)"), Ty::Bool);
        assert_eq!(Ty::parse(Mysql, "int unsigned"), Ty::Int { digits: 9 });
        assert_eq!(Ty::parse(Postgres, "int8"), Ty::Int { digits: 18 });
        assert_eq!(Ty::parse(Clickhouse, "Int8"), Ty::Int { digits: 2 });
        assert_eq!(Ty::parse(Mssql, "TIMESTAMP"), Ty::Other);
        assert_eq!(Ty::parse(Postgres, "timestamptz(3)"), Ty::TimestampTz);
        assert_eq!(Ty::parse(Postgres, "text[]"), Ty::Other);
        assert_eq!(
            Ty::parse(Postgres, "varchar(50)"),
            Ty::Text { max: Some(50) }
        );
        assert_eq!(Ty::parse(Mssql, "NVARCHAR(MAX)"), Ty::Text { max: None });
        assert_eq!(
            Ty::parse(Clickhouse, "LowCardinality(Nullable(String))"),
            Ty::Text { max: None }
        );
        assert_eq!(Ty::parse(Mysql, "enum('a','b')"), Ty::Other);
        assert_eq!(Ty::parse(Sqlite, ""), Ty::Text { max: None });
    }

    #[test]
    fn a_key_column_never_maps_to_an_unbounded_type() {
        let text = Ty::Text { max: None };
        assert_eq!(text.nearest(Engine::Mysql, true), "varchar(255)");
        assert_eq!(text.nearest(Engine::Mssql, true), "nvarchar(450)");
        assert_eq!(text.nearest(Engine::Mysql, false), "longtext");
        assert_eq!(text.nearest(Engine::Postgres, true), "text");
    }
}
