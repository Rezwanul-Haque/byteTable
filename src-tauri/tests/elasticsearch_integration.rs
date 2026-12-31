//! Live Elasticsearch integration tests for the index-store adapter
//! (`engines::elasticsearch`) and its change history.
//!
//! Gated behind `BYTETABLE_TEST_ELASTICSEARCH_URL` — the default `cargo test`
//! (and CI without a server) skips them with an `eprintln!` notice. Run against
//! the Docker fixture with:
//!
//! ```sh
//! BYTETABLE_TEST_ELASTICSEARCH_URL='http://elastic:bytetable@localhost:59200' \
//!   cargo test --test elasticsearch_integration -- --nocapture
//! ```
//!
//! An `https://` URL also needs `BYTETABLE_TEST_ELASTICSEARCH_CA`, the path of
//! the cluster's `http_ca.crt`. A URL without a user is a cluster with security
//! turned off; the tests about keys and privileges then skip themselves.
//!
//! Every test makes indices under its own random name and deletes them.

use std::sync::Arc;

use serde_json::{json, Value};

use bytetable_lib::engines::elasticsearch::ElasticsearchConnector;
use bytetable_lib::features::change_history::application::{apply_entry, check_entry, Limits};
use bytetable_lib::features::change_history::domain::{Source, State};
use bytetable_lib::features::change_history::elasticsearch::{record_delete, record_save};
use bytetable_lib::features::change_history::store::HistoryStore;
use bytetable_lib::features::connections::application::ConnectionManager;
use bytetable_lib::features::index_store::application::{document_text, Content, DocSave};
use bytetable_lib::shared::engine::{
    ConnectSecret, ConnectionParams, Connector, ElasticAuth, Engine, OpenConnection, Protocol,
};
use bytetable_lib::shared::error::AppError;
use bytetable_lib::shared::index_store::{
    DocRef, DocWrite, Guard, Hit, HttpConsoleRequest, IndexStoreConnection, SettingsPatch,
};

#[derive(Clone)]
struct Target {
    protocol: Protocol,
    host: String,
    port: u16,
    user: Option<(String, String)>,
    ca: Option<String>,
}

impl Target {
    fn params(&self, auth: ElasticAuth) -> ConnectionParams {
        ConnectionParams::Elasticsearch {
            protocol: self.protocol,
            host: self.host.clone(),
            port: self.port,
            auth,
            ca_cert: self.ca.clone(),
            ssh: None,
        }
    }

    fn admin(&self) -> (ConnectionParams, Option<ConnectSecret>) {
        match &self.user {
            Some((user, password)) => (
                self.params(ElasticAuth::Basic { user: user.clone() }),
                Some(ConnectSecret::new(password.clone())),
            ),
            None => (self.params(ElasticAuth::None), None),
        }
    }
}

fn target() -> Option<Target> {
    let Ok(url) = std::env::var("BYTETABLE_TEST_ELASTICSEARCH_URL") else {
        eprintln!("skipping: set BYTETABLE_TEST_ELASTICSEARCH_URL to run the Elasticsearch tests");
        return None;
    };
    let (protocol, rest) = match url.strip_prefix("https://") {
        Some(rest) => (Protocol::Https, rest),
        None => (Protocol::Http, url.strip_prefix("http://").unwrap_or(&url)),
    };
    let rest = rest.trim_end_matches('/');
    let (user, at) = match rest.rsplit_once('@') {
        Some((u, at)) => (u.split_once(':'), at),
        None => (None, rest),
    };
    let (host, port) = at.split_once(':').unwrap_or((at, "9200"));
    Some(Target {
        protocol,
        host: host.into(),
        port: port.parse().expect("port"),
        user: user.map(|(u, p)| (u.into(), p.into())),
        ca: std::env::var("BYTETABLE_TEST_ELASTICSEARCH_CA").ok(),
    })
}

async fn open_connection(
    params: &ConnectionParams,
    secret: Option<&ConnectSecret>,
) -> Result<OpenConnection, AppError> {
    ElasticsearchConnector
        .open_with_secret(params, secret)
        .await
}

async fn open() -> Option<(Target, Arc<dyn IndexStoreConnection>)> {
    let t = target()?;
    let (params, secret) = t.admin();
    let conn = open_connection(&params, secret.as_ref())
        .await
        .expect("open")
        .into_index_store()
        .expect("an index store");
    Some((t, conn))
}

fn unique(what: &str) -> String {
    format!("bt-test-{what}-{:x}", rand::random::<u64>())
}

fn new_doc(index: &str, id: &str, source: Value) -> DocWrite {
    DocWrite {
        index: index.into(),
        id: Some(id.into()),
        routing: None,
        source,
        guard: None,
    }
}

fn edit(hit: &Hit, source: Value) -> DocWrite {
    DocWrite {
        index: hit.index.clone(),
        id: Some(hit.id.clone()),
        routing: hit.routing.clone(),
        source,
        guard: Some(Guard {
            seq_no: hit.seq_no.expect("seq_no"),
            primary_term: hit.primary_term.expect("primary_term"),
        }),
    }
}

fn mapping() -> Value {
    json!({
        "status": { "type": "keyword" },
        "note": { "type": "text", "fields": { "keyword": { "type": "keyword" } } },
        "total": { "type": "double" },
        "at": { "type": "date" },
        "items": { "type": "nested", "properties": { "sku": { "type": "keyword" } } }
    })
}

/// An index with the test mapping and three documents.
async fn seeded(conn: &Arc<dyn IndexStoreConnection>, what: &str) -> String {
    let name = unique(what);
    conn.create_index(&name, 1, 0).await.expect("create");
    conn.put_fields(&name, mapping()).await.expect("mapping");
    for (i, status) in ["pending", "shipped", "pending"].iter().enumerate() {
        let source = json!({ "status": status, "note": "a mechanical keyboard", "total": i,
            "at": format!("2026-09-2{i}T10:00:00Z"), "items": [{ "sku": "k-1" }, { "sku": "k-2" }] });
        conn.write_document(&new_doc(&name, &i.to_string(), source))
            .await
            .expect("write");
    }
    name
}

#[tokio::test]
async fn it_connects_and_names_the_cluster() {
    let Some((t, conn)) = open().await else {
        return;
    };
    let info = conn.engine_info();
    assert_eq!(info.engine, Engine::Elasticsearch);
    assert!(info
        .server_version
        .starts_with(|c: char| c.is_ascii_digit()));
    let (params, secret) = t.admin();
    let tested = ElasticsearchConnector
        .test_with_secret(&params, secret.as_ref())
        .await
        .expect("test");
    assert!(tested.server_version.contains(&conn.cluster().name));
}

#[tokio::test]
async fn each_way_a_connection_fails_says_its_own_thing() {
    let Some(t) = target() else { return };
    let (params, secret) = t.admin();
    let fail = |p: ConnectionParams, s: Option<ConnectSecret>| async move {
        match open_connection(&p, s.as_ref()).await {
            Ok(_) => panic!("it connected"),
            Err(e) => e.to_string(),
        }
    };

    if t.user.is_some() {
        let said = fail(
            params.clone(),
            Some(ConnectSecret::new("wrong".to_string())),
        )
        .await;
        assert!(said.contains("did not accept the sign-in"), "{said}");
        let said = fail(
            t.params(ElasticAuth::ApiKey),
            Some(ConnectSecret::new("bm90OmFrZXk=".to_string())),
        )
        .await;
        assert!(said.contains("did not accept the sign-in"), "{said}");
    }

    // The other protocol on the same port.
    let mut swapped = t.clone();
    let https = t.protocol == Protocol::Https;
    swapped.protocol = if https {
        Protocol::Http
    } else {
        Protocol::Https
    };
    swapped.ca = None;
    let said = fail(swapped.admin().0, secret).await;
    let want = if https {
        "protocol to https"
    } else {
        "protocol to http."
    };
    assert!(said.contains(want), "{said}");

    if https {
        let mut untrusted = t.clone();
        untrusted.ca = None;
        let (p, s) = untrusted.admin();
        let said = fail(p, s).await;
        assert!(said.contains("not trusted"), "{said}");
    }
}

#[tokio::test]
async fn the_overview_lists_indices_streams_and_aliases() {
    let Some((_, conn)) = open().await else {
        return;
    };
    let name = seeded(&conn, "over").await;
    let alias = unique("alias");
    conn.set_alias(&name, &alias, true).await.expect("alias");
    // The logs-*-* template that ships with Elasticsearch makes it a stream.
    let stream = format!("logs-{}-default", unique("s").replace('-', "_"));
    let doc = DocWrite {
        id: None,
        ..new_doc(
            &stream,
            "",
            json!({ "@timestamp": "2026-09-25T00:00:00Z", "message": "hi" }),
        )
    };
    let written = conn.write_document(&doc).await.expect("stream write");
    assert!(written.index.starts_with(".ds-"));

    let all = conn.overview().await.expect("overview");
    let health = all.health.expect("health");
    assert!(health.nodes >= 1 && health.data_nodes >= 1);
    let index = all.indices.iter().find(|i| i.name == name).expect("index");
    assert!(index.open && !index.hidden && !index.system);
    assert_eq!((index.primaries, index.replicas), (Some(1), Some(0)));
    assert_eq!(index.health.as_deref(), Some("green"));
    assert!(index.created.is_some() && index.bytes.is_some());
    let s = all
        .streams
        .iter()
        .find(|s| s.name == stream)
        .expect("stream");
    assert_eq!(s.timestamp, "@timestamp");
    assert_eq!(s.indices, std::slice::from_ref(&written.index));
    let backing = all
        .indices
        .iter()
        .find(|i| i.name == written.index)
        .expect("backing");
    assert!(backing.hidden && !backing.system);
    assert_eq!(backing.stream.as_deref(), Some(stream.as_str()));
    let a = all.aliases.iter().find(|a| a.name == alias).expect("alias");
    assert_eq!(a.targets[0].name, name);

    // A data stream's write index is refused by Elasticsearch itself.
    let refused = conn.delete_index(&written.index).await.unwrap_err();
    assert!(refused.to_string().contains("write index"), "{refused}");

    conn.set_alias(&name, &alias, false).await.expect("unalias");
    conn.delete_stream(&stream).await.expect("delete stream");
    conn.delete_index(&name).await.expect("delete");
}

#[tokio::test]
async fn a_mapping_a_search_and_a_histogram_read_back() {
    let Some((_, conn)) = open().await else {
        return;
    };
    let name = seeded(&conn, "search").await;
    let fields = conn.fields(&name).await.expect("fields");
    let field = |p: &str| fields.iter().find(|f| f.path == p).expect(p);
    assert!(field("note").keyword && field("note").sortable);
    assert_eq!(field("items.sku").nested.as_deref(), Some("items"));

    let query = json!({ "bool": { "filter": [{ "term": { "status": "pending" } }] } });
    let body = json!({ "query": query, "size": 25, "sort": [{ "total": "desc" }],
        "version": true, "seq_no_primary_term": true, "track_total_hits": true });
    let page = conn.search(&name, body, false).await.expect("search");
    assert_eq!(page.total, 2);
    assert_eq!(page.hits[0].id, "2");
    assert_eq!(page.hits[0].version, Some(1));
    assert!(page.hits[0].seq_no.is_some());

    let bad = conn
        .search(&name, json!({ "query": { "nope": {} } }), false)
        .await
        .unwrap_err()
        .to_string();
    assert!(bad.contains("exception: ") && bad.contains("nope"), "{bad}");

    let bounds = conn
        .time_bounds(&name, None, "at", false)
        .await
        .expect("bounds")
        .expect("some");
    assert_eq!(bounds.to - bounds.from, 2 * 86_400_000);
    let bars = conn
        .histogram(&name, Some(query), "at", "1d", false)
        .await
        .expect("histogram");
    assert_eq!(
        bars.iter().map(|b| b.count).collect::<Vec<_>>(),
        [1, 0, 1],
        "the empty day in between is there"
    );
    conn.delete_index(&name).await.expect("delete");
}

#[tokio::test]
async fn a_document_changed_since_it_was_read_is_refused() {
    let Some((_, conn)) = open().await else {
        return;
    };
    let name = seeded(&conn, "guard").await;
    let read = conn.document(&name, "0", None).await.unwrap().unwrap();
    let first = conn
        .write_document(&edit(&read, json!({ "status": "a" })))
        .await
        .expect("first");
    assert_eq!((first.version, first.created), (2, false));
    let late = conn
        .write_document(&edit(&read, json!({ "status": "b" })))
        .await
        .unwrap_err();
    assert!(
        late.to_string()
            .starts_with("version_conflict_engine_exception: "),
        "{late}"
    );
    // Adding a document never replaces one with the same id.
    let taken = conn
        .write_document(&new_doc(&name, "0", json!({})))
        .await
        .unwrap_err();
    assert!(taken.to_string().contains("version_conflict"), "{taken}");
    // A value that does not fit its type is refused in Elasticsearch's words.
    let misfit = conn
        .write_document(&new_doc(&name, "x", json!({ "total": "abc" })))
        .await
        .unwrap_err()
        .to_string();
    assert!(
        misfit.contains("total") && misfit.contains("abc"),
        "{misfit}"
    );
    conn.delete_index(&name).await.expect("delete");
}

#[tokio::test]
async fn settings_shards_and_closing_work() {
    let Some((_, conn)) = open().await else {
        return;
    };
    let name = seeded(&conn, "set").await;
    let data_nodes = conn.overview().await.unwrap().health.unwrap().data_nodes as u32;
    conn.put_settings(
        &name,
        &SettingsPatch {
            replicas: Some(data_nodes),
            refresh_interval: Some("30s".into()),
            read_only: Some(true),
        },
    )
    .await
    .expect("settings");
    let s = conn.settings(&name).await.expect("settings");
    assert_eq!(
        (s.replicas, s.refresh_interval.as_str(), s.read_only),
        (data_nodes, "30s", true)
    );

    // One copy more than there are nodes for: it has nowhere to go.
    let map = conn.shards(&name).await.expect("shards");
    assert!(map.shards.iter().any(|s| s.state == "UNASSIGNED"));
    let reason = map.reason.expect("a reason");
    assert!(reason.contains("already holds a copy"), "{reason}");

    let refused = conn
        .write_document(&new_doc(&name, "9", json!({})))
        .await
        .unwrap_err();
    assert!(
        matches!(refused, AppError::Database(_)),
        "a write block is not a missing privilege"
    );
    let off = SettingsPatch {
        read_only: Some(false),
        ..SettingsPatch::default()
    };
    conn.put_settings(&name, &off).await.expect("writable");

    conn.set_open(&name, false).await.expect("close");
    let all = conn.overview().await.unwrap();
    assert!(!all.indices.iter().find(|i| i.name == name).unwrap().open);
    conn.set_open(&name, true).await.expect("open");
    conn.delete_index(&name).await.expect("delete");
}

#[tokio::test]
async fn nodes_templates_and_the_console_answer() {
    let Some((_, conn)) = open().await else {
        return;
    };
    let nodes = conn.nodes().await.expect("nodes");
    assert!(nodes.iter().any(|n| n.master));
    assert!(nodes[0].roles.contains(&"data".to_string()));
    assert!(nodes[0].heap_percent.is_some() && nodes[0].shards.is_some());
    assert!(conn
        .templates()
        .await
        .expect("templates")
        .iter()
        .any(|t| t.managed));

    let send = |method: &str, path: &str, body: Option<&str>| {
        conn.raw(HttpConsoleRequest {
            method: method.into(),
            path: path.into(),
            body: body.map(str::to_string),
        })
    };
    let cat = send("GET", "/_cat/indices?v", None).await.expect("cat");
    assert_eq!(cat.status, 200);
    assert!(cat.body.as_str().expect("text").contains("health"));
    let missing = send("GET", "/bt-test-nope", None).await.expect("answer");
    assert_eq!(missing.status, 404);
    assert_eq!(
        missing.body["error"]["type"],
        json!("index_not_found_exception")
    );
    assert!(send("GET", "evil.example/x", None).await.is_err());
}

#[tokio::test]
async fn a_restricted_key_sees_names_and_is_told_the_privilege_it_lacks() {
    let Some((t, admin)) = open().await else {
        return;
    };
    if t.user.is_none() {
        eprintln!("skipping: this cluster has security turned off");
        return;
    }
    let name = seeded(&admin, "key").await;
    let key = |cluster: Value| {
        let body = json!({ "name": name, "role_descriptors": { "r": { "cluster": cluster,
            "indices": [{ "names": [name], "privileges": ["read", "view_index_metadata"] }] } } });
        let admin = &admin;
        async move {
            let made = admin
                .raw(HttpConsoleRequest {
                    method: "POST".into(),
                    path: "/_security/api_key".into(),
                    body: Some(body.to_string()),
                })
                .await
                .expect("key");
            let text = |k: &str| made.body[k].as_str().expect(k).to_string();
            // 7.x before 7.16 had no encoded form; both ways of pasting work.
            format!("{}:{}", text("id"), text("api_key"))
        }
    };
    let params = t.params(ElasticAuth::ApiKey);

    let secret = ConnectSecret::new(key(json!(["monitor"])).await);
    let conn = open_connection(&params, Some(&secret))
        .await
        .expect("open")
        .into_index_store()
        .unwrap();
    let all = conn.overview().await.expect("overview");
    let index = all.indices.iter().find(|i| i.name == name).expect("listed");
    assert_eq!(index.docs, None, "statistics need another privilege");
    assert_eq!(conn.search(&name, json!({}), false).await.unwrap().total, 3);
    let refused = conn.delete_index(&name).await.unwrap_err();
    assert!(matches!(refused, AppError::Unsupported(_)));
    assert!(refused.to_string().contains("delete_index"), "{refused}");

    let secret = ConnectSecret::new(key(json!([])).await);
    let Err(said) = open_connection(&params, Some(&secret)).await else {
        panic!("it connected without monitor");
    };
    assert!(said.to_string().contains("monitor"), "{said}");
    admin.delete_index(&name).await.expect("delete");
}

#[tokio::test]
async fn edits_are_recorded_and_undone() {
    let Some(t) = target() else { return };
    let (params, secret) = t.admin();
    let manager = ConnectionManager::new();
    let handle = manager
        .insert(
            open_connection(&params, secret.as_ref())
                .await
                .expect("open"),
        )
        .await;
    let conn = manager.get_index_store(&handle).await.unwrap();
    let name = seeded(&conn, "undo").await;
    let dir = tempfile::tempdir().expect("tempdir");
    let store = HistoryStore::open(&dir.path().join("history.db")).expect("store");
    let limits = Limits {
        max_rows: 100,
        keep_days: 30,
        keep_entries: 100,
    };

    // A long past 2^53, which a merge in JavaScript would round.
    const BIG: i64 = 9_007_199_254_740_993;
    conn.write_document(&new_doc(&name, "big", json!({ "status": "a", "n": BIG })))
        .await
        .expect("write");
    let change = |hit: &Hit, changes: Value| DocSave {
        index: hit.index.clone(),
        id: Some(hit.id.clone()),
        routing: None,
        guard: edit(hit, Value::Null).guard,
        content: Content::Changes(changes.as_object().unwrap().clone()),
    };
    let big = conn.document(&name, "big", None).await.unwrap().unwrap();
    let docs = vec![change(&big, json!({ "status": "b" }))];
    record_save(&manager, &store, &handle, "c", docs, Source::Grid, limits)
        .await
        .expect("save");
    let text = document_text(conn.as_ref(), &name, "big", None)
        .await
        .expect("text")
        .text;
    assert!(
        text.contains(&BIG.to_string()) && text.contains("\"b\""),
        "{text}"
    );

    // Two edits, one of which does not fit its mapping.
    let zero = conn.document(&name, "0", None).await.unwrap().unwrap();
    let one = conn.document(&name, "1", None).await.unwrap().unwrap();
    let docs = vec![
        change(&zero, json!({ "status": "cancelled" })),
        change(&one, json!({ "total": "abc" })),
    ];
    let saved = record_save(&manager, &store, &handle, "c", docs, Source::Grid, limits)
        .await
        .expect("save");
    assert!(saved.outcomes[0].written.is_some());
    assert!(saved.outcomes[1].error.as_ref().unwrap().contains("total"));
    let id = saved.entry.expect("recorded");

    let check = check_entry(&manager, &store, &handle, &id).await.unwrap();
    assert_eq!(check.verdicts.len(), 1, "the refused one is not listed");
    assert!(check.statements[0].starts_with(&format!("PUT /{name}/_doc/0 ")));
    let done = apply_entry(&manager, &store, &handle, &id, &[State::Ok])
        .await
        .expect("undo");
    assert_eq!(done.applied, 1);
    let back = conn.document(&name, "0", None).await.unwrap().unwrap();
    assert_eq!(back.source, zero.source);

    // Several deletes are one entry, and one that is refused is left out.
    let gone = |id: &str| DocRef {
        index: name.clone(),
        id: id.into(),
        routing: None,
        guard: None,
    };
    let docs = vec![gone("1"), gone("not-there"), gone("2")];
    let deleted = record_delete(&manager, &store, &handle, "c", docs, limits)
        .await
        .expect("delete");
    let failed: Vec<bool> = deleted.outcomes.iter().map(|o| o.error.is_some()).collect();
    assert_eq!(failed, [false, true, false]);
    assert!(conn.document(&name, "2", None).await.unwrap().is_none());
    let id = deleted.entry.expect("recorded");
    let back = apply_entry(&manager, &store, &handle, &id, &[State::Ok, State::Ok])
        .await
        .expect("undo delete");
    assert_eq!(back.applied, 2);
    for id in ["1", "2"] {
        assert!(conn.document(&name, id, None).await.unwrap().is_some());
    }

    conn.delete_index(&name).await.expect("delete");
}
