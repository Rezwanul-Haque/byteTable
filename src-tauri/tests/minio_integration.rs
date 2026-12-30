//! Live MinIO tests, gated on `BYTETABLE_TEST_MINIO_URL`
//! (`http://localhost:59000` for the fixture). The key pair defaults to the
//! fixture's and can be changed with `BYTETABLE_TEST_MINIO_KEY` / `_SECRET`.
//!
//! Every test makes its own bucket and removes it, so they run in parallel and
//! leave the seeded ones alone.

use std::collections::BTreeMap;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytetable_lib::engines::minio::MinioConnector;
use bytetable_lib::features::object_store::application::{
    self as app, Conn, RuleKind, Run, Totals,
};
use bytetable_lib::features::object_store::transfers::{
    local_files, Destination, State, Transfers, WantedObject,
};
use bytetable_lib::shared::engine::{ConnectSecret, ConnectionParams, Connector, Protocol};
use bytetable_lib::shared::error::AppError;
use bytetable_lib::shared::object_store::{BucketAccess, NewBucket, ObjectRef, Quota, Versioning};

const MB: usize = 1024 * 1024;

fn env(name: &str, or: &str) -> String {
    std::env::var(name).unwrap_or_else(|_| or.to_string())
}

fn target() -> Option<(String, u16)> {
    let Ok(url) = std::env::var("BYTETABLE_TEST_MINIO_URL") else {
        eprintln!("skipped: BYTETABLE_TEST_MINIO_URL is not set");
        return None;
    };
    let rest = url.trim_start_matches("http://").trim_end_matches('/');
    let (host, port) = rest.split_once(':').expect("host:port");
    Some((host.to_string(), port.parse().expect("port")))
}

fn params(host: &str, port: u16, key: &str) -> ConnectionParams {
    ConnectionParams::Minio {
        protocol: Protocol::Http,
        host: host.to_string(),
        port,
        region: None,
        access_key: key.to_string(),
        path_style: true,
        ca_cert: None,
        ssh: None,
    }
}

fn secret(s: &str) -> ConnectSecret {
    ConnectSecret::new(s)
}

async fn connect() -> Option<Conn> {
    let (host, port) = target()?;
    let key = env("BYTETABLE_TEST_MINIO_KEY", "bytetable");
    let s = secret(&env("BYTETABLE_TEST_MINIO_SECRET", "bytetable-secret"));
    let open = MinioConnector
        .open_with_secret(&params(&host, port, &key), Some(&s))
        .await
        .expect("connect");
    open.into_object_store()
}

async fn bucket(conn: &Conn, versioning: bool, lock: bool) -> String {
    let name = format!("bt-test-{}", uuid::Uuid::new_v4().simple());
    conn.create_bucket(&NewBucket {
        name: name.clone(),
        versioning,
        lock,
        place: None,
    })
    .await
    .expect("create bucket");
    name
}

fn quiet<T>(_: T) {}

async fn drop_bucket(conn: &Conn, name: &str) {
    let cancel = AtomicBool::new(false);
    app::delete_bucket(
        conn,
        name,
        Run {
            cancel: &cancel,
            report: &quiet,
        },
    )
    .await
    .expect("delete bucket");
}

/// Put a small text object through the same path the app uses.
async fn put(conn: &Conn, bucket: &str, key: &str, text: &str) {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("f");
    std::fs::write(&path, text).unwrap();
    let file = bytetable_lib::shared::object_store::FileSlice {
        path,
        offset: 0,
        len: text.len() as u64,
        sent: Arc::default(),
    };
    conn.put_file(bucket, key, "text/plain", &file)
        .await
        .expect("put");
}

async fn text(conn: &Conn, bucket: &str, key: &str) -> String {
    let got = conn.read(bucket, key, None, 0, 1000).await.expect("read");
    String::from_utf8(got.bytes).unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn each_wrong_connection_says_what_is_wrong() {
    let Some((host, port)) = target() else { return };
    let key = env("BYTETABLE_TEST_MINIO_KEY", "bytetable");
    let good = env("BYTETABLE_TEST_MINIO_SECRET", "bytetable-secret");
    let said = |port, key: String, s: String| {
        let host = host.clone();
        async move {
            MinioConnector
                .test_with_secret(&params(&host, port, &key), Some(&secret(&s)))
                .await
                .expect_err("must fail")
                .to_string()
        }
    };
    assert!(said(port, "nobody".into(), good.clone())
        .await
        .contains("does not know this access key"));
    assert!(said(port, key.clone(), "wrong".into())
        .await
        .contains("secret key does not match"));
    // The fixture maps its console next to the API.
    assert!(said(port + 1, key.clone(), good.clone())
        .await
        .contains("web console"));
    assert!(said(1, key, good).await.contains("did not answer"));
}

#[tokio::test(flavor = "multi_thread")]
async fn folders_markers_search_and_awkward_names() {
    let Some(conn) = connect().await else { return };
    let b = bucket(&conn, false, false).await;
    for key in ["top.txt", "docs/a.txt", "docs/ab c+é.txt", "docs/sub/x.csv"] {
        put(&conn, &b, key, "hello").await;
    }
    conn.put_folder(&b, "docs/").await.unwrap();
    conn.put_folder(&b, "empty/").await.unwrap();

    let top = app::list(&conn, &b, "", "", None, false).await.unwrap();
    assert_eq!(top.folders, ["docs/", "empty/"]);
    assert_eq!(top.objects.len(), 1);
    let docs = app::list(&conn, &b, "docs/", "", None, false)
        .await
        .unwrap();
    assert_eq!(docs.folders, ["docs/sub/"]);
    assert_eq!(docs.objects.len(), 2, "the folder marker is not listed");
    let found = app::list(&conn, &b, "docs/", "ab", None, false)
        .await
        .unwrap();
    assert_eq!(found.objects[0].entry.key, "docs/ab c+é.txt");
    assert!(app::list(&conn, &b, "docs/", "b", None, false)
        .await
        .unwrap()
        .objects
        .is_empty());

    // Find looks where a listing cannot: inside names, and across folders.
    let find = |name: &str, sort, limit| {
        let (conn, b) = (&conn, &b);
        let query = app::FindQuery {
            name: Some(name.to_string()),
            sort,
            limit,
            ..Default::default()
        };
        async move {
            let cancel = AtomicBool::new(false);
            let run = Run {
                cancel: &cancel,
                report: &quiet,
            };
            app::find(conn, b, "", &query, run).await.unwrap()
        }
    };
    let txt = find("*.txt", app::FindSort::Name, 2).await;
    assert_eq!((txt.count, txt.objects.len(), txt.size), (3, 2, 15));
    assert_eq!(
        find("x.*", app::FindSort::Size, 9).await.objects[0].key,
        "docs/sub/x.csv"
    );

    let cancel = AtomicBool::new(false);
    let run = Run {
        cancel: &cancel,
        report: &quiet,
    };
    let query = app::FindQuery {
        contains: Some("SUB/X".to_string()),
        limit: 9,
        ..Default::default()
    };
    let hit = app::find(&conn, &b, "", &query, run).await.unwrap();
    assert_eq!(
        (hit.count, hit.objects[0].key.as_str()),
        (1, "docs/sub/x.csv")
    );

    // What the assistant is told: folders and file types, never a file's name.
    let snap = bytetable_lib::features::assistant::engines::Conn::Object(Arc::clone(&conn))
        .snapshot("")
        .await
        .unwrap();
    let names: Vec<_> = snap.tables.iter().map(|t| t.name.as_str()).collect();
    assert!(names.iter().any(|n| n.starts_with("bucket ")), "{names:?}");
    assert!(!format!("{snap:?}").contains("ab c"), "{snap:?}");

    // Totals: one pass counts the folder and each folder in it.
    let seen = Mutex::new(Vec::new());
    let cancel = AtomicBool::new(false);
    let totals = Totals::default();
    let total = app::summarize(
        &conn,
        &totals,
        "h",
        &b,
        "",
        false,
        Run {
            cancel: &cancel,
            report: &|p: app::SummaryProgress| seen.lock().unwrap().extend(p.folders),
        },
    )
    .await
    .unwrap();
    assert_eq!((total.count, total.size), (4, 20));
    let seen = seen.into_inner().unwrap();
    let docs = seen.iter().find(|f| f.prefix == "docs/").unwrap();
    assert_eq!(docs.summary.count, 3);

    // Rename keeps the data; an existing name is refused and nothing moves.
    app::relocate(&conn, &b, "docs/ab c+é.txt", "new/n ame.txt", false)
        .await
        .unwrap();
    assert_eq!(text(&conn, &b, "new/n ame.txt").await, "hello");
    assert!(!conn.exists(&b, "docs/ab c+é.txt").await.unwrap());
    let clash = app::relocate(&conn, &b, "top.txt", "docs/a.txt", false).await;
    assert!(matches!(clash, Err(AppError::Invalid(_))));
    assert!(conn.exists(&b, "top.txt").await.unwrap());

    // Metadata and tags survive a duplicate, and each other.
    let meta = BTreeMap::from([
        ("cache-control".to_string(), "no-store".to_string()),
        ("rows".to_string(), "12".to_string()),
    ]);
    let tags = BTreeMap::from([("team".to_string(), "a b".to_string())]);
    conn.set_tags(&b, "top.txt", &tags).await.unwrap();
    conn.set_metadata(&b, "top.txt", &meta).await.unwrap();
    app::relocate(&conn, &b, "top.txt", "copy.txt", true)
        .await
        .unwrap();
    for key in ["top.txt", "copy.txt"] {
        let h = conn.head(&b, key, None).await.unwrap();
        assert_eq!(h.metadata, meta, "{key}");
        assert_eq!(h.tags, tags, "{key}");
        assert_eq!(h.content_type, "text/plain");
    }

    // A share link downloads without a key.
    let link = conn.presign(&b, "top.txt", 60).await.unwrap();
    assert_eq!(
        reqwest::get(link).await.unwrap().text().await.unwrap(),
        "hello"
    );

    // Deleting a folder takes its marker and leaves its neighbours.
    let gone = app::delete_folder(
        &conn,
        &b,
        "docs/",
        Run {
            cancel: &cancel,
            report: &quiet,
        },
    )
    .await
    .unwrap();
    assert_eq!((gone.count, gone.failed), (3, 0));
    let left = app::list(&conn, &b, "", "", None, false).await.unwrap();
    assert_eq!(left.folders, ["empty/", "new/"]);
    drop_bucket(&conn, &b).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn versions_deletes_and_bringing_back() {
    let Some(conn) = connect().await else { return };
    let b = bucket(&conn, true, false).await;
    put(&conn, &b, "a.txt", "one").await;
    put(&conn, &b, "a.txt", "twotwo").await;
    put(&conn, &b, "a.txt.bak", "other").await;

    let v = app::versions_of(&conn, &b, "a.txt").await.unwrap();
    assert_eq!(
        v.len(),
        2,
        "a name that only starts the same is not counted"
    );
    assert!(v[0].latest && v[0].size == 6);

    // Delete twice: two markers, and the data is still there.
    for _ in 0..2 {
        app::delete_keys(&conn, &b, vec!["a.txt".into()])
            .await
            .unwrap();
    }
    assert_eq!(
        app::list(&conn, &b, "", "", None, false)
            .await
            .unwrap()
            .objects
            .len(),
        1
    );
    let all = app::list(&conn, &b, "", "", None, true).await.unwrap();
    let a = &all.objects[0];
    assert!(a.deleted && a.entry.key == "a.txt" && a.entry.size == 6);
    app::undelete(&conn, &b, "a.txt").await.unwrap();
    assert_eq!(text(&conn, &b, "a.txt").await, "twotwo");

    // Making an earlier version current adds one and loses none.
    let old = v[1].id.clone();
    let from = ObjectRef {
        key: "a.txt".into(),
        version: Some(old),
    };
    conn.copy(&b, &from, "a.txt").await.unwrap();
    assert_eq!(text(&conn, &b, "a.txt").await, "one");
    assert_eq!(app::versions_of(&conn, &b, "a.txt").await.unwrap().len(), 3);

    let cancel = AtomicBool::new(false);
    let stat = app::bucket_stat(
        &conn,
        &Totals::default(),
        "h",
        &b,
        &[],
        Run {
            cancel: &cancel,
            report: &quiet,
        },
    )
    .await
    .unwrap();
    assert_eq!((stat.objects, stat.size, stat.hidden), (2, 8, 9));
    drop_bucket(&conn, &b).await;
}

/// What the delete dialog says about a paused bucket has to be true.
#[tokio::test(flavor = "multi_thread")]
async fn deleting_what_was_written_while_paused_is_final() {
    let Some(conn) = connect().await else { return };
    let b = bucket(&conn, true, false).await;
    put(&conn, &b, "kept.txt", "before").await;
    app::set_versioning(&conn, &b, false).await.unwrap();
    assert_eq!(conn.bucket_flags(&b).await.versioning, Versioning::Paused);
    put(&conn, &b, "lost.txt", "after").await;
    app::delete_keys(&conn, &b, vec!["kept.txt".into(), "lost.txt".into()])
        .await
        .unwrap();
    app::undelete(&conn, &b, "kept.txt").await.unwrap();
    assert_eq!(text(&conn, &b, "kept.txt").await, "before");
    assert!(matches!(
        app::undelete(&conn, &b, "lost.txt").await,
        Err(AppError::NotFound(_))
    ));
    drop_bucket(&conn, &b).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn bucket_settings_round_trip() {
    let Some(conn) = connect().await else { return };
    let b = bucket(&conn, false, false).await;
    assert_eq!(conn.bucket_flags(&b).await.access, BucketAccess::Private);
    app::set_public(&conn, &b, true, false).await.unwrap();
    assert_eq!(conn.bucket_flags(&b).await.access, BucketAccess::PublicRead);
    app::set_public(&conn, &b, false, false).await.unwrap();
    assert_eq!(conn.policy(&b).await.unwrap(), None);
    // A hand-written policy is left alone.
    let own = bytetable_lib::shared::object_store::public_read_policy(&b)
        .replace(&format!("{b}/*"), &format!("{b}/open/*"));
    conn.set_policy(&b, Some(&own)).await.unwrap();
    assert_eq!(conn.bucket_flags(&b).await.access, BucketAccess::Custom);
    assert!(app::set_public(&conn, &b, false, false).await.is_err());
    app::set_public(&conn, &b, false, true).await.unwrap();
    assert_eq!(conn.bucket_flags(&b).await.access, BucketAccess::Private);

    app::add_rule(&conn, &b, RuleKind::Objects, 7, "tmp/", None)
        .await
        .unwrap();
    app::add_rule(&conn, &b, RuleKind::Versions, 30, "", None)
        .await
        .unwrap();
    // MinIO has no rule for unfinished uploads. It must say so, and must not
    // disturb the rules that are there.
    let refused = app::add_rule(&conn, &b, RuleKind::Uploads, 3, "", None).await;
    assert!(refused.unwrap_err().to_string().contains("by itself"));
    let rules = conn.lifecycle(&b).await.unwrap();
    assert_eq!(rules.len(), 2);
    assert_eq!(
        (rules[0].prefix.as_str(), rules[0].expire_days),
        ("tmp/", Some(7))
    );
    assert_eq!(rules[1].noncurrent_days, Some(30));
    assert!(rules.iter().all(|r| !r.other));
    for r in rules {
        conn.remove_rule(&b, &r.id).await.unwrap();
    }
    assert!(conn.lifecycle(&b).await.unwrap().is_empty());

    let tags = BTreeMap::from([("team".to_string(), "x".to_string())]);
    conn.set_bucket_tags(&b, &tags).await.unwrap();
    assert_eq!(conn.bucket_tags(&b).await.unwrap(), tags);
    conn.set_bucket_tags(&b, &BTreeMap::new()).await.unwrap();
    assert!(conn.bucket_tags(&b).await.unwrap().is_empty());

    assert_eq!(conn.quota(&b).await, Quota::Known { limit: None });
    conn.set_quota(&b, Some(5_000_000)).await.unwrap();
    assert_eq!(
        conn.quota(&b).await,
        Quota::Known {
            limit: Some(5_000_000)
        }
    );
    conn.set_quota(&b, None).await.unwrap();
    assert_eq!(conn.quota(&b).await, Quota::Known { limit: None });
    assert!(conn.server_usage().await.unwrap().drives > 0);
    drop_bucket(&conn, &b).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn object_lock_is_read_and_cannot_be_paused() {
    let Some(conn) = connect().await else { return };
    let b = bucket(&conn, false, true).await;
    let flags = conn.bucket_flags(&b).await;
    assert_eq!(flags.versioning, Versioning::On);
    assert!(flags.lock.is_some());
    assert!(app::set_versioning(&conn, &b, false).await.is_err());
    drop_bucket(&conn, &b).await;
}

async fn until(t: &Transfers, want: impl Fn(State, u64) -> bool) {
    for _ in 0..600 {
        let v = &t.views("h")[0];
        assert!(
            v.state != State::Failed || want(v.state, v.done),
            "{:?}",
            v.error
        );
        if want(v.state, v.done) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("timed out: {:?}", t.views("h"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_large_file_goes_up_in_parts_pauses_and_comes_back_the_same() {
    let Some(conn) = connect().await else { return };
    let b = bucket(&conn, false, false).await;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("big.bin");
    let data: Vec<u8> = (0..(120 * MB) as u32)
        .map(|i| (i.wrapping_mul(2_654_435_761) >> 24) as u8)
        .collect();
    std::fs::write(&path, &data).unwrap();
    let files = local_files(&[path.display().to_string()]).unwrap();
    let t = Transfers::new(Arc::default());

    t.upload(&conn, "h", &b, "in/", files.clone()).unwrap();
    until(&t, |_, done| done > MB as u64).await;
    let id = t.views("h")[0].id.clone();
    t.pause("h", &id).unwrap();
    until(&t, |s, _| s == State::Paused).await;
    assert!(!conn.exists(&b, "in/big.bin").await.unwrap());
    // While it is ours it is not offered as abandoned.
    assert_eq!(t.running_uploads().len(), 1);
    assert_eq!(
        app::clear_uploads(&conn, &b, &t.running_uploads(), None)
            .await
            .unwrap(),
        0
    );
    t.resume("h", &id).unwrap();
    until(&t, |s, _| s == State::Done).await;
    assert_eq!(t.views("h")[0].parts, 8);
    assert!(conn.unfinished_uploads(&b).await.unwrap().is_empty());
    t.clear_finished("h");

    // Down again, with a pause, into a folder where the name is taken.
    let objects = vec![WantedObject {
        key: "in/big.bin".into(),
        size: data.len() as u64,
    }];
    let to = Destination::Folder(dir.path().display().to_string());
    t.download(&conn, "h", &b, objects, &to).unwrap();
    until(&t, |_, done| done > 0).await;
    let id = t.views("h")[0].id.clone();
    t.pause("h", &id).unwrap();
    until(&t, |s, _| s != State::Active).await;
    let _ = t.resume("h", &id);
    until(&t, |s, _| s == State::Done).await;
    let back = std::fs::read(dir.path().join("big (2).bin")).unwrap();
    assert!(back == data, "the file came back different");
    assert!(!dir.path().join("big (2).bin.part").exists());
    t.clear_finished("h");

    // Cancel leaves nothing behind.
    t.upload(&conn, "h", &b, "cancelled/", files).unwrap();
    until(&t, |_, done| done > MB as u64).await;
    let id = t.views("h")[0].id.clone();
    t.cancel("h", &id).await.unwrap();
    until(&t, |s, _| s == State::Cancelled).await;
    assert!(conn.unfinished_uploads(&b).await.unwrap().is_empty());
    drop_bucket(&conn, &b).await;
}

/// A key that may read and not write: reads work, and a write is refused as
/// `Unsupported`, which is what turns the write actions off.
#[tokio::test(flavor = "multi_thread")]
async fn a_read_only_key_reads_and_is_refused_writes() {
    let Some((host, port)) = target() else { return };
    let Ok(key) = std::env::var("BYTETABLE_TEST_MINIO_READER") else {
        eprintln!("skipped: BYTETABLE_TEST_MINIO_READER is not set");
        return;
    };
    let conn = MinioConnector
        .open_with_secret(&params(&host, port, &key), Some(&secret("reader-secret")))
        .await
        .unwrap()
        .into_object_store()
        .unwrap();
    let b = conn.list_buckets().await.unwrap()[0].name.clone();
    app::list(&conn, &b, "", "", None, false).await.unwrap();
    let e = conn.put_folder(&b, "nope/").await.unwrap_err();
    assert!(matches!(e, AppError::Unsupported(_)), "{e}");
    assert_eq!(conn.quota(&b).await, Quota::Unavailable);
    assert!(conn.server_usage().await.is_none());
}

/// Needs a server on https whose certificate a private CA signed.
#[tokio::test(flavor = "multi_thread")]
async fn https_with_a_private_ca() {
    let (Ok(port), Ok(ca)) = (
        std::env::var("BYTETABLE_TEST_MINIO_TLS_PORT"),
        std::env::var("BYTETABLE_TEST_MINIO_CA"),
    ) else {
        eprintln!("skipped: BYTETABLE_TEST_MINIO_TLS_PORT / _CA are not set");
        return;
    };
    let with = |ca: Option<String>| ConnectionParams::Minio {
        protocol: Protocol::Https,
        host: "localhost".into(),
        port: port.parse().unwrap(),
        region: None,
        access_key: env("BYTETABLE_TEST_MINIO_KEY", "bytetable"),
        path_style: true,
        ca_cert: ca,
        ssh: None,
    };
    let s = secret(&env("BYTETABLE_TEST_MINIO_SECRET", "bytetable-secret"));
    let trusted = MinioConnector
        .test_with_secret(&with(Some(ca)), Some(&s))
        .await;
    assert!(trusted.unwrap().server_version.starts_with("MinIO"));
    let not = MinioConnector.test_with_secret(&with(None), Some(&s)).await;
    assert!(not.unwrap_err().to_string().contains("does not trust"));
}

#[tokio::test(flavor = "multi_thread")]
async fn more_than_a_page_is_listed_counted_and_deleted() {
    use futures_util::{stream, StreamExt};
    let Some(conn) = connect().await else { return };
    let b = bucket(&conn, true, false).await;
    stream::iter(0..1203)
        .for_each_concurrent(32, |i| {
            let (conn, b) = (&conn, &b);
            async move { put(conn, b, &format!("many/{i:05}.txt"), "x").await }
        })
        .await;
    for with_deleted in [false, true] {
        let mut keys = Vec::new();
        let mut token = None;
        loop {
            let page = app::list(&conn, &b, "many/", "", token, with_deleted)
                .await
                .unwrap();
            keys.extend(page.objects.into_iter().map(|o| o.entry.key));
            token = page.next;
            if token.is_none() {
                break;
            }
        }
        let n = keys.len();
        keys.dedup();
        assert_eq!(
            (n, keys.len()),
            (1203, 1203),
            "deleted shown: {with_deleted}"
        );
    }
    let cancel = AtomicBool::new(false);
    let run = || Run {
        cancel: &cancel,
        report: &quiet,
    };
    let gone = app::delete_folder(&conn, &b, "many/", run()).await.unwrap();
    assert_eq!((gone.count, gone.failed), (1203, 0));
    let emptied = app::empty_bucket(&conn, &b, run()).await.unwrap();
    assert_eq!((emptied.count, emptied.failed), (2406, 0));
    conn.delete_bucket(&b).await.unwrap();
}

/// Stops the server mid-upload. Run alone, naming the container to stop:
/// `BYTETABLE_TEST_MINIO_CONTAINER=bt-minio cargo test … outage`.
#[tokio::test(flavor = "multi_thread")]
async fn an_upload_outlives_a_server_outage() {
    let Ok(container) = std::env::var("BYTETABLE_TEST_MINIO_CONTAINER") else {
        eprintln!("skipped: BYTETABLE_TEST_MINIO_CONTAINER is not set");
        return;
    };
    let Some(conn) = connect().await else { return };
    let docker = |what: &str| {
        let ok = std::process::Command::new("docker")
            .args([what, &container])
            .status()
            .unwrap()
            .success();
        assert!(ok, "docker {what}");
    };
    let b = bucket(&conn, false, false).await;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("big.bin");
    let size = 400 * MB;
    std::fs::write(&path, vec![7u8; size]).unwrap();
    let t = Transfers::new(Arc::default());
    let files = local_files(&[path.display().to_string()]).unwrap();
    t.upload(&conn, "h", &b, "", files).unwrap();
    // More than four parts can hold unfinished, so at least one is finished.
    until(&t, |_, done| done > 80 * MB as u64).await;
    docker("kill");
    for _ in 0..600 {
        if t.views("h")[0].state == State::Failed {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let v = t.views("h")[0].clone();
    assert_eq!(v.state, State::Failed, "{:?}", v.error);
    assert!(v.parts_done > 0, "finished parts are kept");
    docker("start");
    while conn.list_buckets().await.is_err() {
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    t.resume("h", &v.id).unwrap();
    until(&t, |s, _| s == State::Done).await;
    assert_eq!(
        conn.head(&b, "big.bin", None).await.unwrap().size,
        size as u64
    );
    drop_bucket(&conn, &b).await;
}
