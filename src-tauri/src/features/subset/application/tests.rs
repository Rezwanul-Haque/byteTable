//! The copy end to end. SQLite runs in process; the same scenario runs across
//! every pair of live engines whose `BYTETABLE_TEST_*_URL` is set.

use std::sync::atomic::AtomicBool;
use std::sync::Arc;

use super::copy::*;
use super::plan::*;
use super::*;
use crate::engines::mssql::MssqlConnector;
use crate::engines::mysql::MysqlConnector;
use crate::engines::postgres::PostgresConnector;
use crate::engines::sqlite::SqliteConnector;
use crate::features::settings::domain::MaskSettings;
use crate::features::subset::domain::{Relations, Rule};
use crate::shared::engine::{
    ConnectSecret, ConnectionParams, Connector, EngineConnection, QueryOptions, TlsMode,
};

const KEY: &[u8] = b"0123456789abcdef0123456789abcdef";

type Conn = Arc<dyn EngineConnection>;

struct Db {
    conn: Conn,
    schema: String,
    _dir: Option<tempfile::TempDir>,
}

impl Db {
    fn t(&self, name: &str) -> String {
        crate::features::subset::domain::sql::table_ref(
            self.conn.engine_info().engine,
            &self.schema,
            name,
        )
    }

    async fn run(&self, sql: &str) {
        self.conn
            .run_query(sql, QueryOptions::default())
            .await
            .unwrap_or_else(|e| panic!("{e}\n{sql}"));
    }

    async fn rows(&self, sql: &str) -> Vec<Vec<String>> {
        self.conn
            .run_query(sql, QueryOptions::default())
            .await
            .unwrap_or_else(|e| panic!("{e}\n{sql}"))
            .rows
            .iter()
            .map(|r| {
                r.iter()
                    .map(|v| match v {
                        serde_json::Value::String(s) => s.clone(),
                        o => o.to_string(),
                    })
                    .collect()
            })
            .collect()
    }

    async fn count(&self, table: &str) -> usize {
        self.rows(&format!("SELECT COUNT(*) FROM {}", self.t(table)))
            .await[0][0]
            .parse()
            .unwrap()
    }
}

/// Drop a test schema. MySQL's own call refuses the database a pooled
/// connection was last pointed at, which is always this one.
async fn drop_schema(conn: &Conn, schema: &str) {
    if conn.engine_info().engine == Engine::Mysql {
        let sql = format!("DROP DATABASE IF EXISTS `{schema}`");
        let _ = conn.run_query(&sql, QueryOptions::default()).await;
    } else {
        let _ = conn.delete_schema(schema).await;
    }
}

async fn sqlite() -> Db {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("s.db");
    rusqlite::Connection::open(&path)
        .unwrap()
        .execute_batch("PRAGMA user_version = 1")
        .unwrap();
    let conn = SqliteConnector
        .open(&ConnectionParams::Sqlite {
            path: path.to_string_lossy().into_owned(),
        })
        .await
        .unwrap()
        .into_sql()
        .unwrap();
    Db {
        conn,
        schema: "main".into(),
        _dir: Some(dir),
    }
}

/// A live database with an empty schema of its own, or `None` when its
/// environment variable is not set.
async fn live(engine: Engine, schema: &str) -> Option<Db> {
    let (var, connector): (&str, Box<dyn Connector>) = match engine {
        Engine::Postgres => ("BYTETABLE_TEST_PG_URL", Box::new(PostgresConnector)),
        Engine::Mysql => ("BYTETABLE_TEST_MYSQL_URL", Box::new(MysqlConnector)),
        _ => ("BYTETABLE_TEST_MSSQL_URL", Box::new(MssqlConnector)),
    };
    let Some(url) = std::env::var(var).ok().filter(|u| !u.is_empty()) else {
        eprintln!("SKIP: {var} not set");
        return None;
    };
    let rest = url.split_once("://").unwrap().1;
    let (creds, rest) = rest.rsplit_once('@').unwrap();
    let (user, password) = creds.split_once(':').unwrap();
    let (host, db) = rest.split_once('/').unwrap();
    let (host, port) = host.split_once(':').unwrap();
    let (host, port, database, user) = (
        host.to_string(),
        port.parse().unwrap(),
        Some(db.to_string()),
        Some(user.to_string()),
    );
    let tls_mode = TlsMode::Disable;
    let ssh = None;
    let params = match engine {
        Engine::Postgres => ConnectionParams::Postgres {
            host,
            port,
            database,
            user,
            tls_mode,
            ssh,
        },
        Engine::Mysql => ConnectionParams::Mysql {
            host,
            port,
            database,
            user,
            tls_mode,
            ssh,
        },
        _ => ConnectionParams::Mssql {
            host,
            port,
            database,
            user,
            tls_mode,
            ssh,
        },
    };
    let conn = connector
        .open_with_secret(&params, Some(&ConnectSecret::new(password)))
        .await
        .unwrap()
        .into_sql()
        .unwrap();
    drop_schema(&conn, schema).await;
    conn.create_schema(schema).await.unwrap();
    Some(Db {
        conn,
        schema: schema.into(),
        _dir: None,
    })
}

async fn any(engine: Engine, schema: &str) -> Option<Db> {
    if engine == Engine::Sqlite {
        Some(sqlite().await)
    } else {
        live(engine, schema).await
    }
}

/// users ⟲ (boss_id), users ⇄ teams, orders → users, items → (orders,
/// products), notes (composite key) → orders, logs → users.
async fn seed(db: &Db) {
    let e = db.conn.engine_info().engine;
    let (auto, long, bin, tz, json, flag) = match e {
        Engine::Postgres => ("serial", "text", "bytea", "timestamptz", "jsonb", "boolean"),
        Engine::Mysql => (
            "int auto_increment",
            "text",
            "blob",
            "timestamp(6)",
            "json",
            "tinyint(1)",
        ),
        Engine::Mssql => (
            "int identity(1,1)",
            "nvarchar(max)",
            "varbinary(max)",
            "datetimeoffset",
            "nvarchar(max)",
            "bit",
        ),
        _ => ("integer", "text", "blob", "datetime", "json", "boolean"),
    };
    let s = if e == Engine::Mssql {
        "nvarchar"
    } else {
        "varchar"
    };
    let t = |n: &str| db.t(n);
    // SQLite resolves REFERENCES within its own schema, unqualified.
    let rf = |n: &str| {
        if e == Engine::Sqlite {
            n.to_string()
        } else {
            t(n)
        }
    };
    let mut sql = vec![
        format!("CREATE TABLE {} (id int NOT NULL PRIMARY KEY, name {s}(40), lead_id int)", t("teams")),
        format!(
            "CREATE TABLE {} (id {auto} PRIMARY KEY, email {s}(80) NOT NULL UNIQUE, full_name {s}(80), \
             phone {s}(30), active {flag}, balance decimal(12,2), avatar {bin}, prefs {json}, \
             bio {long}, created_at {tz}, dob date, team_id int, boss_id int, \
             FOREIGN KEY (team_id) REFERENCES {} (id), \
             FOREIGN KEY (boss_id) REFERENCES {} (id))",
            t("users"),
            rf("teams"),
            rf("users")
        ),
        format!("CREATE TABLE {} (sku {s}(20) NOT NULL PRIMARY KEY, price decimal(10,2))", t("products")),
        format!(
            "CREATE TABLE {} (id {auto} PRIMARY KEY, user_id int NOT NULL, status {s}(20) DEFAULT 'new', \
             FOREIGN KEY (user_id) REFERENCES {} (id))",
            t("orders"),
            rf("users")
        ),
        format!(
            "CREATE TABLE {} (order_id int NOT NULL, line int NOT NULL, sku {s}(20) NOT NULL, \
             PRIMARY KEY (order_id, line), \
             FOREIGN KEY (order_id) REFERENCES {} (id), \
             FOREIGN KEY (sku) REFERENCES {} (sku))",
            t("items"),
            rf("orders"),
            rf("products")
        ),
        format!(
            "CREATE TABLE {} (id int NOT NULL PRIMARY KEY, order_id int NOT NULL, line int NOT NULL, \
             contact {s}(80), FOREIGN KEY (order_id, line) REFERENCES {} (order_id, line))",
            t("notes"),
            rf("items")
        ),
        format!(
            "CREATE TABLE {} (id int NOT NULL PRIMARY KEY, order_id int, body {s}(80), \
             FOREIGN KEY (order_id) REFERENCES {} (id))",
            t("logs"),
            rf("orders")
        ),
        format!("INSERT INTO {} VALUES (1, 'Core', NULL), (2, 'Unused', NULL)", t("teams")),
    ];
    let ident = |on: bool, n: &str| match e {
        Engine::Mssql => format!(
            "SET IDENTITY_INSERT {} {};",
            t(n),
            if on { "ON" } else { "OFF" }
        ),
        _ => String::new(),
    };
    let blob = match e {
        Engine::Postgres => format!("'\\x{}'::bytea", "ab".repeat(100)),
        Engine::Mssql => format!("0x{}", "ab".repeat(100)),
        _ => format!("X'{}'", "ab".repeat(100)),
    };
    let when = match e {
        Engine::Postgres => "'2024-03-01 10:20:30.5+00'",
        Engine::Mssql => "'2024-03-01 10:20:30.5 +00:00'",
        _ => "'2024-03-01 10:20:30.500'",
    };
    let bio = match e {
        Engine::Mysql => r"'it''s \\ ü'",
        Engine::Mssql => r"N'it''s \ ü'",
        _ => r"'it''s \ ü'",
    };
    // 1 is the boss of 2, 2 of 3… so following keys climbs several levels.
    for i in 1..=8 {
        let boss = if i == 1 {
            "NULL".into()
        } else {
            (i - 1).to_string()
        };
        let on = if e == Engine::Postgres { "true" } else { "1" };
        sql.push(format!(
            "{}INSERT INTO {} (id, email, full_name, phone, active, balance, avatar, prefs, bio, \
             created_at, dob, team_id, boss_id) VALUES ({i}, 'real{i}@corp.io', 'Real Person{i}', \
             '+1 555 010 00{i}0', {on}, {i}.50, {blob}, '{{\"a\": {i}}}', {bio}, {when}, \
             '1990-01-0{i}', 1, {boss});{}",
            ident(true, "users"),
            t("users"),
            ident(false, "users")
        ));
    }
    sql.push(format!(
        "UPDATE {} SET lead_id = 8 WHERE id = 1",
        t("teams")
    ));
    if e != Engine::Sqlite {
        sql.push(format!(
            "ALTER TABLE {} ADD FOREIGN KEY (lead_id) REFERENCES {} (id)",
            t("teams"),
            t("users")
        ));
    }
    sql.push(format!(
        "INSERT INTO {} VALUES ('A-1', 1.10), ('B-2', 2.20), ('C-3', 3.30)",
        t("products")
    ));
    for i in 1..=30 {
        sql.push(format!(
            "{}INSERT INTO {} (id, user_id, status) VALUES ({i}, {}, 'open');{}",
            ident(true, "orders"),
            t("orders"),
            (i % 5) + 1,
            ident(false, "orders")
        ));
        sql.push(format!(
            "INSERT INTO {} VALUES ({i}, 1, 'A-1'), ({i}, 2, 'B-2')",
            t("items")
        ));
        sql.push(format!(
            "INSERT INTO {} VALUES ({i}, {i}, 'log')",
            t("logs")
        ));
    }
    sql.push(format!(
        "INSERT INTO {} VALUES (1, 30, 2, 'real1@corp.io')",
        t("notes")
    ));
    for s in sql {
        db.run(&s).await;
    }
}

fn newest(root: &str, n: u32) -> Selection {
    Selection {
        root: root.into(),
        take: Some(n),
        filter: None,
        skip: vec![],
        whole: false,
    }
}

fn choices(mode: Mode) -> Choices {
    Choices {
        mode,
        rules: Default::default(),
        kinds: Default::default(),
        acknowledged: false,
    }
}

async fn planned(db: &Db, r: &Relations, sel: &Selection) -> Outcome {
    let mut src = Source::open(&db.conn, &db.schema).await.unwrap();
    let p = plan(&mut src, r, sel).await;
    src.close().await;
    p.unwrap()
}

async fn ready(db: &Db, r: &Relations, sel: &Selection) -> Plan {
    match planned(db, r, sel).await {
        Outcome::Ready(p) => p,
        Outcome::Refused { error, .. } => panic!("refused: {error:?}"),
    }
}

fn sizes(p: &Plan) -> Vec<(String, usize)> {
    let mut v: Vec<_> = p
        .held
        .iter()
        .map(|(n, h)| (n.clone(), h.keys.len()))
        .collect();
    v.sort();
    v
}

async fn copy_with(
    from: &Db,
    to: &Db,
    sel: &Selection,
    ch: &Choices,
    production: bool,
    history: Option<usize>,
) -> Result<
    (
        CopyResult,
        Vec<crate::features::change_history::application::CopiedTable>,
    ),
    AppError,
> {
    let r = relations(&from.conn, &from.schema).await?;
    let cancel = AtomicBool::new(false);
    let ctx = Ctx {
        cancel: &cancel,
        progress: &|_| {},
    };
    let mut p = prepare(
        &from.conn,
        &from.schema,
        &r,
        sel,
        ch,
        production,
        &MaskSettings::default(),
        KEY,
        &ctx,
    )
    .await?
    .unwrap();
    let done = write(&to.conn, &to.schema, &r, &mut p, ch.mode, history, &ctx).await;
    p.close().await;
    Ok(done?.unwrap())
}

async fn copy(from: &Db, to: &Db, sel: &Selection, mode: Mode) -> Result<CopyResult, AppError> {
    copy_with(from, to, sel, &choices(mode), true, None)
        .await
        .map(|(r, _)| r)
}

#[tokio::test]
async fn the_plan_climbs_every_level_and_drops_what_only_a_left_out_table_needed() {
    let db = sqlite().await;
    seed(&db).await;
    let r = relations(&db.conn, &db.schema).await.unwrap();
    // Order 30 belongs to user 1; order 29 to user 5, whose bosses are 4…1.
    let p = ready(&db, &r, &newest("orders", 2)).await;
    assert_eq!(
        sizes(&p),
        [
            ("items", 4),
            ("logs", 2),
            ("orders", 2),
            ("products", 2),
            ("teams", 1),
            ("users", 5)
        ]
        .map(|(n, c)| (n.to_string(), c))
    );
    let at = |n: &str| p.order.iter().position(|o| o == n).unwrap();
    assert!(at("users") < at("orders") && at("orders") < at("items"));
    assert!(at("products") < at("items"));
    assert_eq!(p.held["users"].via, "orders.user_id");

    let mut sel = newest("orders", 2);
    sel.skip = vec!["items".into()];
    let p = ready(&db, &r, &sel).await;
    assert!(!p.held.contains_key("items") && !p.held.contains_key("products"));
    let off = p.offered.iter().find(|o| o.table == "items").unwrap();
    assert_eq!((off.on, off.count), (false, 4));

    // A composite key is followed as one.
    let p = ready(&db, &r, &newest("notes", 1)).await;
    assert_eq!(p.held["items"].keys.len(), 1);
}

#[tokio::test]
async fn a_condition_selects_and_a_statement_is_refused() {
    let db = sqlite().await;
    seed(&db).await;
    let r = relations(&db.conn, &db.schema).await.unwrap();
    let with = |text: &str| Selection {
        take: None,
        filter: Some(text.into()),
        ..newest("orders", 1)
    };
    let p = ready(&db, &r, &with("user_id = 1 -- mine")).await;
    assert_eq!(p.matched, 6);
    for (text, want) in [("DELETE FROM users", true), ("nope = 1", false)] {
        let Outcome::Refused { error, .. } = planned(&db, &r, &with(text)).await else {
            panic!("{text} was accepted");
        };
        assert_eq!(matches!(error, PlanError::Statement), want, "{error:?}");
        assert_eq!(matches!(error, PlanError::Condition { .. }), !want);
    }
}

#[tokio::test]
async fn too_many_rows_are_refused_before_any_are_read() {
    let db = sqlite().await;
    db.run("CREATE TABLE big (id INTEGER PRIMARY KEY, email TEXT)")
        .await;
    db.run(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 50001) \
         INSERT INTO big SELECT i, 'x' FROM n",
    )
    .await;
    let r = relations(&db.conn, "main").await.unwrap();
    let sel = Selection {
        take: None,
        filter: Some("1 = 1".into()),
        ..newest("big", 1)
    };
    let Outcome::Refused { error, .. } = planned(&db, &r, &sel).await else {
        panic!("accepted");
    };
    assert_eq!(
        error,
        PlanError::TooBig {
            total: 50_001,
            partial: false,
            max: 50_000,
        }
    );
}

#[tokio::test]
async fn the_source_session_cannot_write() {
    let db = sqlite().await;
    seed(&db).await;
    let src = Source::open(&db.conn, "main").await.unwrap();
    // The same connection, while it is held for reading.
    let e = db
        .conn
        .run_query("DELETE FROM logs", QueryOptions::default())
        .await
        .unwrap_err();
    assert!(e.to_string().to_lowercase().contains("read"), "{e}");
    src.close().await;
}

#[tokio::test]
async fn real_production_values_need_the_acknowledgement() {
    let (a, b) = (sqlite().await, sqlite().await);
    seed(&a).await;
    let mut ch = choices(Mode::Replace);
    ch.rules.insert("users.email".into(), Rule::Keep);
    let e = copy_with(&a, &b, &newest("orders", 2), &ch, true, None)
        .await
        .err()
        .unwrap();
    assert!(e.to_string().contains("users.email"), "{e}");
    ch.acknowledged = true;
    copy_with(&a, &b, &newest("orders", 2), &ch, true, None)
        .await
        .unwrap();
    let n = b
        .rows("SELECT COUNT(*) FROM users WHERE email LIKE 'real%@corp.io'")
        .await;
    assert_eq!(n[0][0], "5");
}

#[tokio::test]
async fn a_required_column_cannot_be_left_empty() {
    let (a, b) = (sqlite().await, sqlite().await);
    seed(&a).await;
    let mut ch = choices(Mode::Replace);
    ch.rules.insert("users.email".into(), Rule::Blank);
    let e = copy_with(&a, &b, &newest("orders", 2), &ch, false, None)
        .await
        .err()
        .unwrap();
    assert!(e.to_string().contains("needs a value"), "{e}");
}

#[tokio::test]
async fn unique_names_are_lengthened_until_they_differ() {
    let (a, b) = (sqlite().await, sqlite().await);
    a.run("CREATE TABLE people (id INTEGER PRIMARY KEY, full_name TEXT UNIQUE, phone TEXT UNIQUE)")
        .await;
    a.run(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3000) \
         INSERT INTO people SELECT i, 'P ' || i, '+1 ' || i FROM n",
    )
    .await;
    let sel = Selection {
        take: None,
        filter: Some("id > 0".into()),
        ..newest("people", 1)
    };
    let r = copy(&a, &b, &sel, Mode::Replace).await.unwrap();
    assert_eq!((r.total, r.masked), (3000, 2));
    let n = b
        .rows("SELECT COUNT(DISTINCT full_name), COUNT(DISTINCT phone) FROM people")
        .await;
    assert_eq!(n[0], ["3000", "3000"]);
}

#[tokio::test]
async fn rows_outside_the_copy_stop_a_replace_and_nothing_changes() {
    let (a, b) = (sqlite().await, sqlite().await);
    seed(&a).await;
    seed(&b).await;
    let mut sel = newest("orders", 2);
    sel.skip = vec!["logs".into()];
    let r = relations(&a.conn, "main").await.unwrap();
    let order = ready(&a, &r, &sel).await.order;
    let seen = look(b.conn.as_ref(), "main", &r, &order).await.unwrap();
    assert!(seen
        .blockers
        .iter()
        .any(|x| x.table == "logs" && x.rows == 30));
    let e = copy(&a, &b, &sel, Mode::Replace).await.unwrap_err();
    assert!(e.to_string().contains("\"logs\""), "{e}");
    assert_eq!((b.count("orders").await, b.count("logs").await), (30, 30));
}

#[tokio::test]
async fn a_failed_or_stopped_copy_leaves_the_destination_as_it_was() {
    let (a, b) = (sqlite().await, sqlite().await);
    seed(&a).await;
    b.run("CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT CHECK (email = 'never'))")
        .await;
    b.run("INSERT INTO users VALUES (99, 'never')").await;
    let e = copy(&a, &b, &newest("orders", 2), Mode::Replace)
        .await
        .unwrap_err();
    assert!(e.to_string().contains("\"users\""), "{e}");
    assert_eq!(b.rows("SELECT id FROM users").await, [["99"]]);
    assert_eq!(
        b.rows("SELECT COUNT(*) FROM sqlite_schema WHERE name = 'teams'")
            .await,
        [["0"]],
        "the table it created is gone again"
    );

    // Stopped once the first table is written.
    let c = sqlite().await;
    let r = relations(&a.conn, "main").await.unwrap();
    let cancel = AtomicBool::new(false);
    let quiet = Ctx {
        cancel: &cancel,
        progress: &|_| {},
    };
    let mut p = prepare(
        &a.conn,
        "main",
        &r,
        &newest("orders", 2),
        &choices(Mode::Replace),
        false,
        &MaskSettings::default(),
        KEY,
        &quiet,
    )
    .await
    .unwrap()
    .unwrap();
    let stop = Ctx {
        cancel: &cancel,
        progress: &|p| {
            if p.stage == Stage::Done {
                cancel.store(true, std::sync::atomic::Ordering::Relaxed);
            }
        },
    };
    let out = write(&c.conn, "main", &r, &mut p, Mode::Replace, None, &stop)
        .await
        .unwrap();
    assert!(out.is_none());
    assert_eq!(c.rows("SELECT COUNT(*) FROM sqlite_schema").await, [["0"]]);
}

#[tokio::test]
async fn a_replace_is_undone_and_redone_from_the_history() {
    use crate::features::change_history::application::{
        apply_entry, check_entry, record_copy, Limits,
    };
    use crate::features::change_history::store::HistoryStore;
    use crate::features::connections::application::ConnectionManager;
    use crate::shared::engine::OpenConnection;
    let (a, b) = (sqlite().await, sqlite().await);
    seed(&a).await;
    seed(&b).await;
    // The seed's 100-byte avatars are shown shortened, so they could not be
    // put back; without them the copy can be undone.
    for d in [&a, &b] {
        d.run("UPDATE users SET avatar = NULL").await;
        d.run("DELETE FROM notes").await;
    }
    let all = "SELECT group_concat(id || email) FROM users";
    let was = b.rows(all).await;
    let (_, copied) = copy_with(
        &a,
        &b,
        &newest("orders", 2),
        &choices(Mode::Replace),
        true,
        Some(10_000),
    )
    .await
    .unwrap();
    let copied_rows = b.rows(all).await;
    assert_ne!(copied_rows, was);

    let store = HistoryStore::in_memory();
    let limits = Limits {
        max_rows: 10_000,
        keep_days: 7,
        keep_entries: 50,
    };
    let id = record_copy(&store, "b", "main", &copied, limits)
        .unwrap()
        .unwrap();
    assert!(store.get(&id).unwrap().unwrap().cant.is_none());
    let m = ConnectionManager::new();
    let h = m.insert(OpenConnection::Sql(Arc::clone(&b.conn))).await;
    for want in [&was, &copied_rows] {
        let v = check_entry(&m, &store, &h, &id).await.unwrap();
        let states: Vec<_> = v.verdicts.iter().map(|x| x.state).collect();
        apply_entry(&m, &store, &h, &id, &states).await.unwrap();
        assert_eq!(&b.rows(all).await, want);
    }
}

/// The whole promise, for one pair of engines.
async fn scenario(from: &Db, to: &Db) {
    seed(from).await;
    let sel = newest("orders", 20);
    let r = copy(from, to, &sel, Mode::Replace).await.unwrap();
    assert_eq!(r.broken, 0);
    let written = |t: &str| r.tables.iter().find(|x| x.table == t).unwrap().written;
    assert_eq!(written("orders"), 20);
    assert_eq!(written("items"), 40);
    // Users 1-5 place orders; user 8 leads their team, whose bosses are 7, 6.
    assert_eq!(
        written("users"),
        if from.conn.engine_info().engine == Engine::Sqlite {
            5
        } else {
            8
        }
    );
    for t in ["orders", "items", "users", "logs", "products", "teams"] {
        assert_eq!(to.count(t).await, written(t), "{t}");
    }

    let users = to.t("users");
    let q =
        format!("SELECT email, full_name, phone, bio, balance, boss_id FROM {users} WHERE id = 2");
    let first = to.rows(&q).await;
    let row = &first[0];
    assert!(
        row[0].starts_with("user_") && row[0].ends_with("@example.test"),
        "{row:?}"
    );
    assert!(
        !row[1].contains("Real") && row[2].starts_with("+00 555"),
        "{row:?}"
    );
    assert_eq!(row[3], r"it's \ ü");
    assert_eq!(row[4].parse::<f64>().unwrap(), 2.5);
    assert_eq!(
        row[5], "1",
        "a key that points at its own table is filled in"
    );
    for t in &r.tables {
        for v in t.rows.iter().flatten().flatten() {
            assert!(!v.contains("@corp.io") && !v.contains("Real Person"), "{v}");
        }
    }
    let len = match to.conn.engine_info().engine {
        Engine::Mssql => "DATALENGTH",
        _ => "length",
    };
    let bytes = to
        .rows(&format!("SELECT {len}(avatar) FROM {users} WHERE id = 2"))
        .await;
    assert_eq!(bytes[0][0], "100", "long binary is copied whole");
    let when = to
        .rows(&format!("SELECT created_at FROM {users} WHERE id = 2"))
        .await;
    assert!(when[0][0].contains("10:20:30.5"), "{when:?}");

    // The next insert does not collide with a copied key.
    to.run(&format!(
        "INSERT INTO {} (user_id, status) VALUES (1, 'mine')",
        to.t("orders")
    ))
    .await;
    assert_eq!(to.count("orders").await, 21);

    // Adding again writes nothing; replacing again gives the same values.
    let again = copy(from, to, &sel, Mode::Add).await.unwrap();
    assert_eq!((again.total, again.broken), (0, 0));
    assert_eq!(to.count("orders").await, 21);
    copy(from, to, &sel, Mode::Replace).await.unwrap();
    assert_eq!(to.count("orders").await, 20);
    assert_eq!(to.rows(&q).await, first);

    // The same email in another table becomes the same made-up one.
    copy(from, to, &newest("notes", 1), Mode::Add)
        .await
        .unwrap();
    let same = to
        .rows(&format!(
            "SELECT COUNT(*) FROM {} n JOIN {users} u ON u.email = n.contact WHERE u.id = 1",
            to.t("notes")
        ))
        .await;
    assert_eq!(same[0][0], "1");

    // The source is untouched.
    assert_eq!(from.count("orders").await, 30);
}

/// One pair at a time: SQL Server deadlocks on its catalog when several
/// create and drop schemas in one database at once.
static LIVE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// The whole database, onto a destination that already holds a slice of it.
async fn whole_scenario(from: &Db, to: &Db) {
    let e = from.conn.engine_info().engine;
    let s = if e == Engine::Mssql {
        "nvarchar"
    } else {
        "varchar"
    };
    from.run(&format!(
        "CREATE TABLE {} (user_id int, note {s}(60))",
        from.t("loose")
    ))
    .await;
    from.run(&format!(
        "INSERT INTO {} VALUES (1, 'a'), (1, 'a'), (6, 'b')",
        from.t("loose")
    ))
    .await;
    from.run(&format!(
        "CREATE INDEX orders_by_status ON {} (status)",
        if e == Engine::Sqlite {
            "orders".into()
        } else {
            from.t("orders")
        }
    ))
    .await;
    // Longer than one page, to turn it.
    for chunk in (100..1400).collect::<Vec<_>>().chunks(650) {
        let rows: Vec<String> = chunk
            .iter()
            .map(|i| format!("({i}, 30, 'person{i}@corp.io')"))
            .collect();
        from.run(&format!(
            "INSERT INTO {} VALUES {}",
            from.t("logs"),
            rows.join(", ")
        ))
        .await;
    }
    let all = Selection {
        take: None,
        whole: true,
        ..newest("", 1)
    };
    let names = [
        "teams", "users", "products", "orders", "items", "notes", "logs", "loose",
    ];
    let r = copy(from, to, &all, Mode::Replace).await.unwrap();
    assert_eq!((r.broken, r.tables.len()), (0, names.len()));
    for t in names {
        assert_eq!(to.count(t).await, from.count(t).await, "{t}");
    }
    let leaked = to
        .rows(&format!(
            "SELECT COUNT(*) FROM {} WHERE body LIKE '%corp.io'",
            to.t("logs")
        ))
        .await;
    assert_eq!(
        leaked[0][0], "0",
        "a column found by its values is replaced"
    );
    let boss = to
        .rows(&format!(
            "SELECT boss_id FROM {} WHERE id = 8",
            to.t("users")
        ))
        .await;
    assert_eq!(boss[0][0], "7");
    // Adding again finds every row there, keyed or not.
    let again = copy(from, to, &all, Mode::Add).await.unwrap();
    assert_eq!(again.total, 0, "{:?}", again.tables);

    // Two rows of each table, and whatever those need.
    let some = Selection {
        take: Some(2),
        ..all
    };
    let r = copy(from, to, &some, Mode::Replace).await.unwrap();
    assert_eq!(r.broken, 0);
    let written = |t: &str| r.tables.iter().find(|x| x.table == t).unwrap().written;
    assert_eq!((written("logs"), written("loose")), (2, 2));
    assert!(written("users") > 2 && written("orders") >= 2);
    for t in names {
        assert_eq!(to.count(t).await, written(t), "{t}");
    }
}

#[tokio::test]
async fn a_whole_copy_locks_what_others_need() {
    let db = sqlite().await;
    seed(&db).await;
    let r = relations(&db.conn, "main").await.unwrap();
    let mut sel = Selection {
        whole: true,
        skip: vec!["users".into(), "logs".into()],
        ..newest("", 100)
    };
    let p = ready(&db, &r, &sel).await;
    assert!(p.held.contains_key("users"), "orders still need it");
    assert!(!p.held["users"].via.is_empty());
    assert!(!p.held.contains_key("logs"));
    assert!(p.offered.iter().all(|o| o.table != "users"));
    // With everything that points at products gone, it can go too.
    sel.skip = ["items", "notes", "products"].map(String::from).to_vec();
    let p = ready(&db, &r, &sel).await;
    assert!(!p.held.contains_key("products"));
}

#[tokio::test]
async fn a_whole_copy_that_is_stopped_changes_nothing() {
    let (a, b) = (sqlite().await, sqlite().await);
    seed(&a).await;
    let r = relations(&a.conn, "main").await.unwrap();
    let cancel = AtomicBool::new(false);
    let ctx = Ctx {
        cancel: &cancel,
        progress: &|p| {
            if p.stage == Stage::Done {
                cancel.store(true, std::sync::atomic::Ordering::Relaxed);
            }
        },
    };
    let sel = Selection {
        whole: true,
        take: None,
        ..newest("", 1)
    };
    let ch = choices(Mode::Replace);
    let cfg = MaskSettings::default();
    let mut p = prepare(&a.conn, "main", &r, &sel, &ch, true, &cfg, KEY, &ctx)
        .await
        .unwrap()
        .unwrap();
    let out = write(&b.conn, "main", &r, &mut p, Mode::Replace, None, &ctx)
        .await
        .unwrap();
    p.close().await;
    assert!(out.is_none());
    assert_eq!(b.rows("SELECT COUNT(*) FROM sqlite_schema").await, [["0"]]);
}

async fn pair(from: Engine, to: Engine) {
    let _one = LIVE.lock().await;
    let tag = format!("{from:?}_{to:?}").to_lowercase();
    let (Some(a), Some(b)) = (
        any(from, &format!("bt_sub_{tag}_a")).await,
        any(to, &format!("bt_sub_{tag}_b")).await,
    ) else {
        return;
    };
    scenario(&a, &b).await;
    whole_scenario(&a, &b).await;
    for d in [&a, &b] {
        drop_schema(&d.conn, &d.schema).await;
    }
}

macro_rules! pairs {
    ($($name:ident: $a:ident => $b:ident;)*) => {$(
        #[tokio::test(flavor = "multi_thread")]
        async fn $name() {
            pair(Engine::$a, Engine::$b).await;
        }
    )*};
}

pairs! {
    sqlite_to_sqlite: Sqlite => Sqlite;
    sqlite_to_postgres: Sqlite => Postgres;
    sqlite_to_mysql: Sqlite => Mysql;
    sqlite_to_mssql: Sqlite => Mssql;
    postgres_to_sqlite: Postgres => Sqlite;
    postgres_to_postgres: Postgres => Postgres;
    postgres_to_mysql: Postgres => Mysql;
    postgres_to_mssql: Postgres => Mssql;
    mysql_to_sqlite: Mysql => Sqlite;
    mysql_to_postgres: Mysql => Postgres;
    mysql_to_mysql: Mysql => Mysql;
    mysql_to_mssql: Mysql => Mssql;
    mssql_to_sqlite: Mssql => Sqlite;
    mssql_to_postgres: Mssql => Postgres;
    mssql_to_mysql: Mssql => Mysql;
    mssql_to_mssql: Mssql => Mssql;
}

#[test]
fn a_production_database_is_never_offered() {
    let pg = |id: &str, env: Env, db: &str, read_only: bool| SavedConnection {
        id: id.into(),
        name: id.into(),
        engine: Engine::Postgres,
        params: ConnectionParams::Postgres {
            host: "localhost".into(),
            port: 5432,
            database: Some(db.into()),
            user: None,
            tls_mode: TlsMode::Prefer,
            ssh: None,
        },
        env,
        color: None,
        project: None,
        read_only,
        created_at: None,
    };
    let all = [
        pg("prod", Env::Production, "shop", false),
        pg("staging", Env::Staging, "shop_stage", false),
        pg("dev", Env::Dev, "shop_dev", false),
        pg("prod-by-another-name", Env::Dev, "shop", false),
        pg("locked", Env::Dev, "other", true),
    ];
    let source = SourceRef {
        id: Some(&all[1].id),
        engine: Engine::Postgres,
        place: Some(place(&all[1].params, "public")),
    };
    let ids: Vec<String> = destinations(&source, &all)
        .into_iter()
        .map(|d| d.id)
        .collect();
    assert_eq!(ids, ["dev"]);
    // The source's own engine leads, so it is what the tab picks.
    let file = SavedConnection {
        id: "file".into(),
        engine: Engine::Sqlite,
        params: ConnectionParams::Sqlite {
            path: "/tmp/bt-none.db".into(),
        },
        ..all[2].clone()
    };
    let mixed = [file, all[2].clone()];
    let ids: Vec<String> = destinations(&source, &mixed)
        .into_iter()
        .map(|d| d.id)
        .collect();
    assert_eq!(ids, ["dev", "file"]);
    for id in ["prod", "prod-by-another-name", "staging", "locked"] {
        assert!(check_destination(id, &source, &all).is_err(), "{id}");
    }
}

#[test]
fn the_hash_key_is_made_once() {
    let store = crate::features::connections::secrets::InMemorySecretStore::default();
    let a = hash_key(&store).unwrap();
    assert_eq!(a.len(), 32);
    assert_eq!(a, hash_key(&store).unwrap());
    let other = crate::features::connections::secrets::InMemorySecretStore::default();
    assert_ne!(a, hash_key(&other).unwrap());
}

#[tokio::test]
async fn a_copy_lands_in_a_new_file_and_an_old_one_is_never_replaced() {
    let a = sqlite().await;
    seed(&a).await;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("new.db").to_string_lossy().into_owned();
    new_file(&path).unwrap();
    let e = new_file(&path).unwrap_err();
    assert!(e.to_string().contains("already exists"));
    let conn = SqliteConnector
        .open(&ConnectionParams::Sqlite { path })
        .await
        .unwrap()
        .into_sql()
        .unwrap();
    let b = Db {
        conn,
        schema: "main".into(),
        _dir: Some(dir),
    };
    let r = copy(&a, &b, &newest("orders", 2), Mode::Replace)
        .await
        .unwrap();
    assert_eq!((b.count("orders").await, r.broken), (2, 0));
}

#[tokio::test]
async fn a_new_database_is_made_only_on_a_server_that_is_not_production() {
    let saved = |id: &str, env: &str, host: &str, engine: &str| -> SavedConnection {
        serde_json::from_value(serde_json::json!({
            "id": id, "name": id, "engine": engine, "env": env, "project": "shop",
            "params": { "engine": engine, "host": host, "port": 1, "database": "x",
                        "tlsMode": "prefer" },
        }))
        .unwrap()
    };
    let all = [
        saved("prod", "production", "prod.host", "postgres"),
        saved("dev-on-prod", "dev", "PROD.host", "postgres"),
        saved("pg", "dev", "localhost", "postgres"),
        saved("my", "dev", "localhost", "mysql"),
        saved("ms", "dev", "localhost", "mssql"),
    ];
    let source = SourceRef {
        id: None,
        engine: Engine::Mysql,
        place: None,
    };
    let ids: Vec<String> = servers(&source, &all).into_iter().map(|s| s.id).collect();
    assert_eq!(ids, ["my", "pg", "ms"]);
    for id in ["prod", "dev-on-prod"] {
        assert!(new_database(id, "x", &all).is_err(), "{id}");
    }
    assert!(new_database("pg", "x; DROP", &all).is_err());
    assert_eq!(
        landing_schema(&new_params(&all[3], "fresh")).as_deref(),
        Some("fresh")
    );

    let _one = LIVE.lock().await;
    for (id, engine) in [
        ("pg", Engine::Postgres),
        ("my", Engine::Mysql),
        ("ms", Engine::Mssql),
    ] {
        let Some(db) = live(engine, "bt_new_db_base").await else {
            continue;
        };
        let (_, name, sql) = new_database(id, "bt-new_Db", &all).unwrap();
        db.run(&sql).await;
        let again = db.conn.run_query(&sql, QueryOptions::default()).await;
        let e = again.unwrap_err().to_string();
        assert!(e.contains("exists"), "{e}");
        let quoted = crate::features::subset::domain::sql::ident(engine, &name);
        db.run(&format!("DROP DATABASE {quoted}")).await;
        drop_schema(&db.conn, &db.schema).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn an_auto_increment_column_need_not_be_the_primary_key() {
    let _one = LIVE.lock().await;
    let (Some(a), Some(b)) = (
        live(Engine::Mysql, "bt_sub_auto_a").await,
        live(Engine::Mysql, "bt_sub_auto_b").await,
    ) else {
        return;
    };
    for sql in [
        "CREATE TABLE {} (id int NOT NULL AUTO_INCREMENT, day date NOT NULL, \
         PRIMARY KEY (day), KEY by_id (id))",
        "CREATE TABLE {} (day date NOT NULL, id int NOT NULL AUTO_INCREMENT, \
         PRIMARY KEY (id, day))",
        "CREATE TABLE {} (id int NOT NULL AUTO_INCREMENT, day date NOT NULL, \
         PRIMARY KEY (day), UNIQUE KEY one_id (id))",
    ]
    .iter()
    .enumerate()
    .map(|(i, sql)| sql.replace("{}", &a.t(&format!("r{i}"))))
    {
        a.run(&sql).await;
    }
    for i in 0..3 {
        let t = a.t(&format!("r{i}"));
        a.run(&format!(
            "INSERT INTO {t} (day) VALUES ('2024-01-01'), ('2024-01-02')"
        ))
        .await;
    }
    let sel = Selection {
        whole: true,
        take: None,
        ..newest("", 1)
    };
    let c = sqlite().await;
    let (pg, ms) = (
        live(Engine::Postgres, "bt_sub_auto_c").await,
        live(Engine::Mssql, "bt_sub_auto_c").await,
    );
    for to in [Some(&b), Some(&c), pg.as_ref(), ms.as_ref()]
        .into_iter()
        .flatten()
    {
        let r = copy(&a, to, &sel, Mode::Replace).await.unwrap();
        assert_eq!(r.total, 6);
        // The next number follows the copied ones.
        if to.conn.engine_info().engine != Engine::Sqlite {
            to.run(&format!(
                "INSERT INTO {} (day) VALUES ('2024-01-03')",
                to.t("r0")
            ))
            .await;
            let top = to
                .rows(&format!("SELECT MAX(id) FROM {}", to.t("r0")))
                .await;
            assert_eq!(top[0][0], "3");
        }
    }
    for d in [Some(&a), Some(&b), pg.as_ref(), ms.as_ref()]
        .into_iter()
        .flatten()
    {
        drop_schema(&d.conn, &d.schema).await;
    }
}
