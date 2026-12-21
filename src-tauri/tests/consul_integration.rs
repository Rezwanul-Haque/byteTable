//! Live Consul integration tests for the registry adapter (`engines::consul`).
//!
//! Gated behind `BYTETABLE_TEST_CONSUL_URL` — the default `cargo test` (and CI
//! without a server) skips them with an `eprintln!` notice. Run against the
//! Docker fixture with:
//!
//! ```sh
//! BYTETABLE_TEST_CONSUL_URL='http://localhost:58500' \
//!   cargo test --test consul_integration -- --nocapture
//! ```
//!
//! Set `BYTETABLE_TEST_CONSUL_TOKEN` for an agent with ACLs on.
//!
//! Every test writes under its own random prefix and deletes it afterwards, so
//! the suite can run against a seeded agent without disturbing the seed.

use std::sync::Arc;

use bytetable_lib::engines::consul::ConsulConnector;
use bytetable_lib::shared::engine::{ConnectSecret, ConnectionParams, Connector, Engine, Protocol};
use bytetable_lib::shared::registry::{
    HttpConsoleRequest, KvTxnOp, RegistryConnection, TxnOutcome,
};

/// Parse `http://host:port` (or `https://…`) into connection params.
fn parse_url(url: &str) -> ConnectionParams {
    let (protocol, rest) = if let Some(rest) = url.strip_prefix("https://") {
        (Protocol::Https, rest)
    } else {
        (Protocol::Http, url.strip_prefix("http://").unwrap_or(url))
    };
    let rest = rest.trim_end_matches('/');
    let (host, port) = rest
        .split_once(':')
        .map(|(h, p)| (h.to_string(), p.parse().unwrap_or(8500)))
        .unwrap_or((rest.to_string(), 8500));
    ConnectionParams::Consul {
        protocol,
        host,
        port,
        datacenter: None,
        ca_cert: None,
        ssh: None,
    }
}

fn target() -> Option<(ConnectionParams, Option<ConnectSecret>)> {
    let Ok(url) = std::env::var("BYTETABLE_TEST_CONSUL_URL") else {
        eprintln!("skipping: set BYTETABLE_TEST_CONSUL_URL to run the Consul tests");
        return None;
    };
    let secret = std::env::var("BYTETABLE_TEST_CONSUL_TOKEN")
        .ok()
        .filter(|t| !t.is_empty())
        .map(ConnectSecret::new);
    Some((parse_url(&url), secret))
}

async fn open() -> Option<Arc<dyn RegistryConnection>> {
    let (params, secret) = target()?;
    let conn = ConsulConnector
        .open_with_secret(&params, secret.as_ref())
        .await
        .expect("open")
        .into_registry()
        .expect("a registry connection");
    Some(conn)
}

fn prefix() -> String {
    format!("bt-test-{}/", uuid::Uuid::new_v4())
}

#[tokio::test]
async fn the_connection_test_reports_the_version_and_datacenter() {
    let Some((params, secret)) = target() else {
        return;
    };
    let info = ConsulConnector
        .test_with_secret(&params, secret.as_ref())
        .await
        .expect("test");
    assert_eq!(info.engine, Engine::Consul);
    assert!(
        info.server_version.contains(" · "),
        "{}",
        info.server_version
    );
}

#[tokio::test]
async fn the_agent_names_its_datacenter_and_lists_it() {
    let Some(conn) = open().await else { return };
    let agent = conn.agent();
    assert!(!agent.datacenter.is_empty());
    assert!(agent.base_url.starts_with("http"));
    let dcs = conn.datacenters().await.expect("datacenters");
    assert!(dcs.contains(&agent.datacenter));
}

#[tokio::test]
async fn a_key_round_trips_with_check_and_set() {
    let Some(conn) = open().await else { return };
    let p = prefix();
    let key = format!("{p}config");

    // cas=0 creates, and refuses to create twice.
    assert!(conn
        .kv_put(None, &key, b"one", 0, Some(0))
        .await
        .expect("create"));
    assert!(!conn
        .kv_put(None, &key, b"two", 0, Some(0))
        .await
        .expect("again"));

    let entry = conn.kv_get(None, &key).await.expect("get").expect("exists");
    assert_eq!(entry.value, "one");
    assert_eq!(entry.size, 3);
    assert!(!entry.binary);

    // A stale index is refused; the current one is accepted.
    assert!(!conn
        .kv_put(None, &key, b"x", 0, Some(entry.modify_index + 999))
        .await
        .expect("stale"));
    assert!(conn
        .kv_put(None, &key, b"three", 7, Some(entry.modify_index))
        .await
        .expect("fresh"));
    let after = conn.kv_get(None, &key).await.expect("get").expect("exists");
    assert_eq!((after.value.as_str(), after.flags), ("three", 7));
    assert!(after.modify_index > entry.modify_index);

    conn.kv_delete_tree(None, &p).await.expect("cleanup");
    assert!(conn.kv_get(None, &key).await.expect("get").is_none());
}

#[tokio::test]
async fn names_are_listed_without_values_and_an_empty_prefix_is_empty() {
    let Some(conn) = open().await else { return };
    let p = prefix();
    assert!(conn.kv_keys(None, &p).await.expect("keys").is_empty());

    conn.kv_put(None, &format!("{p}a"), b"1", 0, None)
        .await
        .expect("a");
    conn.kv_put(None, &format!("{p}dir/b"), b"2", 0, None)
        .await
        .expect("b");
    conn.kv_put(None, &format!("{p}empty/"), b"", 0, None)
        .await
        .expect("marker");

    let mut keys = conn.kv_keys(None, &p).await.expect("keys");
    keys.sort();
    assert_eq!(
        keys,
        vec![format!("{p}a"), format!("{p}dir/b"), format!("{p}empty/")]
    );
    let all = conn.kv_recurse(None, &p).await.expect("recurse");
    assert_eq!(all.len(), 3);
    let marker = all
        .iter()
        .find(|e| e.key.ends_with("empty/"))
        .expect("marker");
    assert_eq!(marker.value, "");

    conn.kv_delete_tree(None, &p).await.expect("cleanup");
}

#[tokio::test]
async fn bytes_that_are_not_text_come_back_marked_binary() {
    let Some(conn) = open().await else { return };
    let p = prefix();
    let key = format!("{p}blob");
    conn.kv_put(None, &key, &[0xff, 0xfe, 0x00], 0, None)
        .await
        .expect("put");
    let entry = conn.kv_get(None, &key).await.expect("get").expect("exists");
    assert!(entry.binary);
    assert_eq!(entry.size, 3);
    assert_eq!(entry.value, "");
    conn.kv_delete_tree(None, &p).await.expect("cleanup");
}

#[tokio::test]
async fn a_rename_transaction_applies_whole_or_not_at_all() {
    let Some(conn) = open().await else { return };
    let p = prefix();
    let (old, new) = (format!("{p}old"), format!("{p}new"));
    conn.kv_put(None, &old, b"v", 0, None).await.expect("put");
    let entry = conn.kv_get(None, &old).await.expect("get").expect("exists");

    // A stale delete index rolls back the write of the new key too.
    let stale = [
        KvTxnOp::Cas {
            key: new.clone(),
            value: b"v".to_vec(),
            flags: 0,
            index: 0,
        },
        KvTxnOp::DeleteCas {
            key: old.clone(),
            index: entry.modify_index + 999,
        },
    ];
    let outcome = conn.kv_txn(None, &stale).await.expect("txn");
    assert!(matches!(outcome, TxnOutcome::Refused(ref why) if !why.is_empty()));
    assert!(conn.kv_get(None, &new).await.expect("get").is_none());
    assert!(conn.kv_get(None, &old).await.expect("get").is_some());

    let good = [
        KvTxnOp::Cas {
            key: new.clone(),
            value: b"v".to_vec(),
            flags: 0,
            index: 0,
        },
        KvTxnOp::DeleteCas {
            key: old.clone(),
            index: entry.modify_index,
        },
    ];
    assert_eq!(
        conn.kv_txn(None, &good).await.expect("txn"),
        TxnOutcome::Applied
    );
    assert!(conn.kv_get(None, &old).await.expect("get").is_none());
    assert_eq!(
        conn.kv_get(None, &new)
            .await
            .expect("get")
            .expect("exists")
            .value,
        "v"
    );

    conn.kv_delete_tree(None, &p).await.expect("cleanup");
}

#[tokio::test]
async fn a_checked_delete_respects_the_index() {
    let Some(conn) = open().await else { return };
    let p = prefix();
    let key = format!("{p}k");
    conn.kv_put(None, &key, b"v", 0, None).await.expect("put");
    let entry = conn.kv_get(None, &key).await.expect("get").expect("exists");
    assert!(!conn
        .kv_delete(None, &key, Some(entry.modify_index + 999))
        .await
        .expect("stale"));
    assert!(conn
        .kv_delete(None, &key, Some(entry.modify_index))
        .await
        .expect("fresh"));
    assert!(conn.kv_get(None, &key).await.expect("get").is_none());
    conn.kv_delete_tree(None, &p).await.expect("cleanup");
}

#[tokio::test]
async fn the_catalog_views_read() {
    let Some(conn) = open().await else { return };
    // Every agent registers the `consul` service and its own serf check.
    let services = conn.services(None).await.expect("services");
    assert!(services.iter().any(|s| s.name == "consul"));
    let instances = conn
        .service_instances(None, "consul")
        .await
        .expect("instances");
    assert!(!instances.is_empty());
    assert!(!instances[0].node.is_empty());

    let nodes = conn.nodes(None).await.expect("nodes");
    assert!(!nodes.is_empty());
    let checks = conn.checks(None).await.expect("checks");
    assert!(checks.iter().any(|c| c.id == "serfHealth"));
    conn.sessions(None).await.expect("sessions");
    let peers = conn.raft_peers(None).await.expect("raft");
    assert!(peers.iter().any(|p| p.leader));
    assert!(conn
        .kv_can_write(None, "anything")
        .await
        .expect("authorize"));
}

#[tokio::test]
async fn the_console_passes_status_and_body_through() {
    let Some(conn) = open().await else { return };
    let ok = conn
        .raw_http(HttpConsoleRequest {
            method: "get".into(),
            path: "/v1/status/leader".into(),
            body: None,
        })
        .await
        .expect("request");
    assert_eq!(ok.status, 200);
    assert!(ok.body.is_string());

    let missing = conn
        .raw_http(HttpConsoleRequest {
            method: "GET".into(),
            path: "/v1/kv/bt-test-definitely-not-here".into(),
            body: None,
        })
        .await
        .expect("request");
    assert_eq!(missing.status, 404);
}

// ---------------------------------------------------------------------------
// Change history: record a write, read the earlier value, undo it
// ---------------------------------------------------------------------------

mod history {
    use super::*;
    use bytetable_lib::features::change_history::application::Limits;
    use bytetable_lib::features::change_history::consul::{
        apply_entry, check_entry, earlier, record_edit, ConsulEdit,
    };
    use bytetable_lib::features::change_history::domain::State;
    use bytetable_lib::features::change_history::store::HistoryStore;
    use bytetable_lib::features::connections::application::ConnectionManager;

    const LIMITS: Limits = Limits {
        max_rows: 200,
        keep_days: 30,
        keep_entries: 500,
    };

    #[tokio::test]
    async fn a_recorded_write_and_a_folder_delete_are_undone_by_one_transaction_each() {
        let Some((params, secret)) = target() else {
            return;
        };
        let opened = ConsulConnector
            .open_with_secret(&params, secret.as_ref())
            .await
            .expect("open");
        let manager = ConnectionManager::new();
        let handle = manager.insert_with_mode(opened, false).await;
        let conn = manager.get_registry(&handle).await.expect("registry");
        let dc = conn.agent().datacenter;
        // `in_memory` is test-only inside the crate; a temp file does the same here.
        let dir = tempfile::tempdir().expect("tempdir");
        let store = HistoryStore::open(&dir.path().join("history.db")).expect("store");
        let p = prefix();
        let (a, b) = (format!("{p}a"), format!("{p}b"));
        conn.kv_put(None, &a, b"old", 0, None)
            .await
            .expect("seed a");
        conn.kv_put(None, &b, b"keep", 0, None)
            .await
            .expect("seed b");

        // Overwrite one key through the recorder.
        let put = record_edit(
            &manager,
            &store,
            &handle,
            "conn-1",
            None,
            ConsulEdit::Put {
                key: a.clone(),
                value: "new".into(),
                cas: None,
            },
            LIMITS,
        )
        .await
        .expect("put");
        let put_id = put.entry.expect("an entry");
        assert_eq!(put.result["written"], true);
        let kept = earlier(&store, "conn-1", &dc, &a).expect("earlier");
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0].value, "old");

        // Delete the folder: both keys, one entry.
        let del = record_edit(
            &manager,
            &store,
            &handle,
            "conn-1",
            None,
            ConsulEdit::Delete {
                key: p.clone(),
                recurse: true,
            },
            LIMITS,
        )
        .await
        .expect("delete");
        assert_eq!(del.result, 2);
        assert!(conn.kv_keys(None, &p).await.expect("keys").is_empty());

        // Undo the delete: both keys come back, as they were when deleted.
        let entry = store.get(&del.entry.expect("an entry")).unwrap().unwrap();
        let view = check_entry(&conn, &entry).await;
        assert!(view.atomic);
        assert_eq!(view.statements.len(), 2);
        let reviewed: Vec<State> = view.verdicts.iter().map(|v| v.state).collect();
        let out = apply_entry(&conn, &store, entry, &reviewed)
            .await
            .expect("undo delete");
        assert_eq!((out.applied, out.changed), (2, false));
        assert_eq!(conn.kv_get(None, &a).await.unwrap().unwrap().value, "new");
        assert_eq!(conn.kv_get(None, &b).await.unwrap().unwrap().value, "keep");

        // Undo the overwrite: the first value is back.
        let entry = store.get(&put_id).unwrap().unwrap();
        let reviewed: Vec<State> = check_entry(&conn, &entry)
            .await
            .verdicts
            .iter()
            .map(|v| v.state)
            .collect();
        let out = apply_entry(&conn, &store, entry, &reviewed)
            .await
            .expect("undo put");
        assert_eq!(out.applied, 1);
        assert_eq!(conn.kv_get(None, &a).await.unwrap().unwrap().value, "old");

        conn.kv_delete_tree(None, &p).await.expect("cleanup");
    }
}
