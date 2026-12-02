//! Live tests for the change history's Cassandra, Redis and Typesense undo
//! writes: each one goes ahead while the row (key, document) is as reviewed,
//! and is refused — writing nothing — once it has changed.
//!
//! Each engine is gated behind its own env var and skipped without it:
//!
//! ```sh
//! BYTETABLE_TEST_CASSANDRA_URL='localhost:9042' \
//! BYTETABLE_TEST_REDIS_URL='redis://:bytetable@127.0.0.1:63790' \
//! BYTETABLE_TEST_TYPESENSE_URL='http://localhost:8108' \
//!   cargo test --test nosql_change_history -- --nocapture
//! ```
//!
//! Scratch objects only (a table in `byteshop`, `bttest:` keys, a collection),
//! removed at the end.

use std::sync::Arc;

use serde_json::{json, Map, Value};

use bytetable_lib::engines::cassandra::CassandraConnector;
use bytetable_lib::engines::redis::RedisConnector;
use bytetable_lib::engines::typesense::TypesenseConnector;
use bytetable_lib::features::change_history::domain::document::{
    doc_change, undo_op, DocOp, Expect,
};
use bytetable_lib::features::change_history::domain::flip;
use bytetable_lib::shared::engine::{
    ConnectSecret, ConnectionParams, Connector, Protocol, TlsMode,
};
use bytetable_lib::shared::keyvalue::{key_doc, KeyValueConnection};
use bytetable_lib::shared::search::SearchConnection;
use bytetable_lib::shared::widecolumn::{
    CassCondOp, CassInsertRow, CassUpdateRow, WideColumnConnection,
};

fn env(name: &str) -> Option<String> {
    match std::env::var(name) {
        Ok(v) if !v.is_empty() => Some(v),
        _ => {
            eprintln!("SKIP: {name} not set");
            None
        }
    }
}

fn obj(v: Value) -> Map<String, Value> {
    v.as_object().cloned().unwrap_or_default()
}

fn run_id() -> String {
    format!(
        "{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
            % 1_000_000_000
    )
}

// ---------------------------------------------------------------- Cassandra

async fn cassandra() -> Option<Arc<dyn WideColumnConnection>> {
    let url = env("BYTETABLE_TEST_CASSANDRA_URL")?;
    let (host, port) = url.split_once(':').unwrap_or((&url, "9042"));
    let params = ConnectionParams::Cassandra {
        contact_points: host.into(),
        port: port.parse().unwrap_or(9042),
        keyspace: Some("byteshop".into()),
        local_datacenter: None,
        user: None,
        tls_mode: TlsMode::Disable,
    };
    Some(
        CassandraConnector
            .open_with_secret(&params, None)
            .await
            .expect("open cassandra")
            .into_wide_column()
            .expect("wide column"),
    )
}

/// The conditional write an undo of `c` sends.
fn cass_op(c: &bytetable_lib::features::change_history::domain::Change) -> CassCondOp {
    match undo_op(c).expect("undoable") {
        DocOp::Put {
            item,
            expect: Expect::Absent,
            ..
        } => CassCondOp::Insert(obj(item)),
        DocOp::Put {
            item,
            expect: Expect::Holds(holds),
            ..
        } => CassCondOp::Replace {
            row: obj(item),
            holds,
        },
        DocOp::Delete {
            key,
            expect: Expect::Holds(holds),
            ..
        } => CassCondOp::Delete {
            key: obj(key),
            holds,
        },
        DocOp::Delete { .. } => unreachable!(),
    }
}

#[tokio::test]
async fn cassandra_undo_is_a_lightweight_transaction() {
    let Some(conn) = cassandra().await else {
        return;
    };
    let ks = "byteshop";
    let table = format!("bt_history_{}", run_id());
    conn.run_cql(
        ks,
        &format!(
            "CREATE TABLE {ks}.{table} (id int, at int, status text, tags set<text>, \
             PRIMARY KEY (id, at))"
        ),
        None,
    )
    .await
    .expect("create table");
    let pk = vec!["id".to_string(), "at".to_string()];
    let key = obj(json!({"id": 1, "at": 2}));
    let read = |conn: Arc<dyn WideColumnConnection>, table: String| {
        let key = key.clone();
        async move {
            conn.get_rows("byteshop", &table, vec![key])
                .await
                .unwrap()
                .into_iter()
                .next()
        }
    };

    conn.insert_row(CassInsertRow {
        keyspace: ks.into(),
        table: table.clone(),
        row: obj(json!({"id": 1, "at": 2, "status": "NEW", "tags": ["a"]})),
    })
    .await
    .unwrap();
    let before = read(conn.clone(), table.clone()).await.expect("row");
    assert_eq!(before["status"], json!("NEW"));
    conn.update_row(CassUpdateRow {
        keyspace: ks.into(),
        table: table.clone(),
        key: key.clone(),
        set: obj(json!({"status": "PAID", "tags": ["a", "b"]})),
    })
    .await
    .unwrap();
    let after = read(conn.clone(), table.clone()).await.expect("row");
    let edit = doc_change(ks, &table, &pk, Some(&before), Some(&after)).expect("a change");

    // ---- undo the edit while the row is as it was left ----
    assert!(conn
        .conditional_write(ks, &table, cass_op(&edit))
        .await
        .unwrap());
    let now = read(conn.clone(), table.clone()).await.unwrap();
    assert_eq!(now["status"], json!("NEW"));
    assert_eq!(now["tags"], json!(["a"]));

    // ---- redo refused after someone else changed it ----
    conn.update_row(CassUpdateRow {
        keyspace: ks.into(),
        table: table.clone(),
        key: key.clone(),
        set: obj(json!({"status": "SHIPPED"})),
    })
    .await
    .unwrap();
    assert!(!conn
        .conditional_write(ks, &table, cass_op(&flip(&edit)))
        .await
        .unwrap());
    assert_eq!(
        read(conn.clone(), table.clone()).await.unwrap()["status"],
        json!("SHIPPED")
    );

    // ---- a delete is put back only while the key is free ----
    let gone = read(conn.clone(), table.clone()).await.unwrap();
    conn.run_cql(
        ks,
        &format!("DELETE FROM {ks}.{table} WHERE id = 1 AND at = 2"),
        None,
    )
    .await
    .unwrap();
    let delete = doc_change(ks, &table, &pk, Some(&gone), None).expect("a delete");
    assert!(conn
        .conditional_write(ks, &table, cass_op(&delete))
        .await
        .unwrap());
    assert!(!conn
        .conditional_write(ks, &table, cass_op(&delete))
        .await
        .unwrap());

    // ---- undo an add: removed only while exactly as added ----
    let added = read(conn.clone(), table.clone()).await.unwrap();
    let add = doc_change(ks, &table, &pk, None, Some(&added)).expect("an insert");
    assert!(conn
        .conditional_write(ks, &table, cass_op(&add))
        .await
        .unwrap());
    assert!(read(conn.clone(), table.clone()).await.is_none());

    let _ = conn
        .run_cql(ks, &format!("DROP TABLE {ks}.{table}"), None)
        .await;
}

// -------------------------------------------------------------------- Redis

async fn redis() -> Option<Arc<dyn KeyValueConnection>> {
    let url = env("BYTETABLE_TEST_REDIS_URL")?;
    let rest = url.strip_prefix("redis://").expect("redis://");
    let (auth, hostport) = rest
        .split_once('@')
        .map_or((None, rest), |(a, h)| (Some(a), h));
    let password = auth.and_then(|a| a.split_once(':').map(|(_, p)| p.to_string()));
    let (host, port) = hostport.split_once(':').expect("host:port");
    let params = ConnectionParams::Redis {
        host: host.into(),
        port: port.parse().unwrap(),
        db_index: 0,
        user: None,
        tls_mode: TlsMode::Disable,
        ssh: None,
    };
    let secret = password.map(ConnectSecret::new);
    Some(
        RedisConnector
            .open_with_secret(&params, secret.as_ref())
            .await
            .expect("open redis")
            .into_kv()
            .expect("kv"),
    )
}

async fn redis_doc(conn: &Arc<dyn KeyValueConnection>, key: &str) -> Option<Value> {
    let view = conn.get_key(0, key).await.unwrap();
    key_doc(key, &view, conn.expires_at(0, key).await.unwrap())
}

#[tokio::test]
async fn redis_undo_restores_a_key_under_watch() {
    let Some(conn) = redis().await else { return };
    let key = format!("bttest:history:{}", run_id());
    conn.hash_set(0, &key, "b", "2").await.unwrap();
    conn.hash_set(0, &key, "a", "1").await.unwrap();
    conn.expire(0, &key, 3600).await.unwrap();

    // A snapshot reads the same twice (sorted fields, whole-second expiry).
    let before = redis_doc(&conn, &key).await.expect("key");
    assert_eq!(redis_doc(&conn, &key).await, Some(before.clone()));
    assert_eq!(before["value"], json!({"a": "1", "b": "2"}));
    let dump = conn.dump_key(0, &key).await.unwrap().expect("dump");
    assert!(dump.expires_at_ms.is_some());

    conn.hash_set(0, &key, "a", "changed").await.unwrap();
    let after = redis_doc(&conn, &key).await.unwrap();

    // ---- refused while the key is not as expected ----
    assert!(!conn
        .restore_watched(0, &key, Some(before.clone()), Some(dump.clone()))
        .await
        .unwrap());
    // ---- restored, TTL included, while it is ----
    assert!(conn
        .restore_watched(0, &key, Some(after), Some(dump))
        .await
        .unwrap());
    assert_eq!(redis_doc(&conn, &key).await, Some(before.clone()));

    // ---- a key that should be gone is deleted only as expected ----
    assert!(conn
        .restore_watched(0, &key, Some(before), None)
        .await
        .unwrap());
    assert_eq!(redis_doc(&conn, &key).await, None);
    assert_eq!(conn.dump_key(0, &key).await.unwrap(), None);
}

// ---------------------------------------------------------------- Typesense

async fn typesense() -> Option<Arc<dyn SearchConnection>> {
    let url = env("BYTETABLE_TEST_TYPESENSE_URL")?;
    let rest = url.trim_start_matches("http://").trim_end_matches('/');
    let (host, port) = rest.split_once(':').unwrap_or((rest, "8108"));
    let params = ConnectionParams::Typesense {
        protocol: Protocol::Http,
        host: host.into(),
        port: port.parse().unwrap_or(8108),
        default_collection: Some("products".into()),
        nodes: None,
        ssh: None,
    };
    let key = std::env::var("BYTETABLE_TEST_TYPESENSE_KEY").unwrap_or_else(|_| "bytetable".into());
    Some(
        TypesenseConnector
            .open_with_secret(&params, Some(&ConnectSecret::new(key)))
            .await
            .expect("open typesense")
            .into_search()
            .expect("search"),
    )
}

#[tokio::test]
async fn typesense_create_is_refused_once_the_id_is_taken() {
    let Some(conn) = typesense().await else {
        return;
    };
    let id = format!("bt-history-{}", run_id());
    // `products` is seeded; a document needs its required fields.
    let sample = conn
        .documents("products", 1, 1)
        .await
        .ok()
        .and_then(|p| p.documents.into_iter().next());
    let Some(mut doc) = sample else {
        eprintln!("SKIP: no seeded products document to copy");
        return;
    };
    doc["id"] = json!(id);

    assert_eq!(conn.get_document("products", &id).await.unwrap(), None);
    assert!(conn.create_document("products", doc.clone()).await.unwrap());
    assert!(
        !conn.create_document("products", doc).await.unwrap(),
        "id taken"
    );
    // A follower node serves the read and can trail the write by a beat.
    let mut found = false;
    for _ in 0..20 {
        if conn.get_document("products", &id).await.unwrap().is_some() {
            found = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    assert!(found, "the created document reads back");
    conn.delete_document("products", &id).await.unwrap();
}
