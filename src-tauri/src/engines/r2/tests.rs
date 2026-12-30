//! The adapter against a server that writes down every request. It is not R2:
//! what it proves is which requests are made, and which never are.

use std::collections::BTreeMap;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

use super::*;
use crate::features::object_store::application::{self as app, Conn, RuleKind, Run};
use crate::shared::engine::PublicAddress;
use crate::shared::object_store::{BucketAccess, NewBucket, Versioning};

const ACCOUNT: &str = "7d0c3e5a9b1f42c8a6e4d2b0f9c7a531";

/// `METHOD /path?query` and the headers and body, one per request.
type Log = Arc<Mutex<Vec<String>>>;

fn answer(line: &str) -> (&'static str, &'static str) {
    let ok = "200 OK";
    match line {
        l if l.contains("location") => (
            ok,
            "<LocationConstraint xmlns=\"http://s3.amazonaws.com/doc/2006-03-01/\">weur</LocationConstraint>",
        ),
        l if l.starts_with("GET") && l.contains("lifecycle") => (
            ok,
            "<LifecycleConfiguration><Rule><ID>ia</ID><Status>Enabled</Status><Filter><Prefix></Prefix></Filter>\
             <Transition><Days>30</Days><StorageClass>STANDARD_IA</StorageClass></Transition></Rule>\
             </LifecycleConfiguration>",
        ),
        l if l.contains("list-type=2") => (
            ok,
            "<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>a.txt</Key><Size>3</Size>\
             <ETag>\"e\"</ETag><StorageClass>STANDARD_IA</StorageClass></Contents></ListBucketResult>",
        ),
        l if l.contains("uploads") => (ok, "<ListMultipartUploadsResult></ListMultipartUploadsResult>"),
        l if l.starts_with("POST") => (ok, "<DeleteResult></DeleteResult>"),
        l if l.starts_with("PUT") && l.contains("copy") => (
            ok,
            "<CopyObjectResult><ETag>\"e\"</ETag></CopyObjectResult>",
        ),
        _ => (ok, ""),
    }
}

async fn serve(log: Log) -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let log = Arc::clone(&log);
            tokio::spawn(async move {
                let mut got = Vec::new();
                let mut buffer = [0u8; 8192];
                loop {
                    let n = socket.read(&mut buffer).await.unwrap_or(0);
                    got.extend_from_slice(&buffer[..n]);
                    let text = String::from_utf8_lossy(&got).into_owned();
                    let whole = text.split_once("\r\n\r\n").is_some_and(|(head, body)| {
                        let length = head
                            .lines()
                            .find_map(|l| {
                                l.to_lowercase()
                                    .strip_prefix("content-length: ")?
                                    .parse()
                                    .ok()
                            })
                            .unwrap_or(0);
                        body.len() >= length
                    });
                    if n == 0 || whole {
                        break;
                    }
                }
                let text = String::from_utf8_lossy(&got).into_owned();
                let line = text.lines().next().unwrap_or_default().to_string();
                let seen = match text.contains("x-amz-copy-source") {
                    true => format!("{line} copy"),
                    false => line,
                };
                let (status, body) = answer(&seen);
                let headless = text.starts_with("HEAD");
                log.lock().unwrap().push(text);
                let head = format!(
                    "HTTP/1.1 {status}\r\ncontent-length: {}\r\netag: \"e\"\r\nconnection: close\r\n\r\n",
                    body.len()
                );
                let _ = socket.write_all(head.as_bytes()).await;
                if !headless {
                    let _ = socket.write_all(body.as_bytes()).await;
                }
            });
        }
    });
    port
}

async fn fake() -> (Conn, Log) {
    let log = Log::default();
    let target = Target {
        scheme: "http",
        host: "127.0.0.1".into(),
        port: serve(Arc::clone(&log)).await,
        region: "auto".into(),
        access_key: "key".into(),
        path_style: true,
        ca_cert: None,
    };
    let built = client::build(&target, "secret", None).unwrap();
    let mut connection = S3Connection::new(
        built.client,
        built.presigner,
        built.region,
        EngineInfo {
            engine: Engine::R2,
            server_version: "S3 API".into(),
        },
        profile(ACCOUNT, Jurisdiction::Default),
    );
    connection.public_addresses = vec![PublicAddress {
        bucket: "cdn".into(),
        address: "cdn.example.test".into(),
    }];
    (Arc::new(connection), log)
}

/// Sub-resources R2 answers with "not implemented", as they show in a URL.
const MISSING: [&str; 6] = [
    "versioning",
    "versions",
    "tagging",
    "policy",
    "object-lock",
    "acl",
];

fn assert_only_what_r2_has(log: &Log) {
    let log = log.lock().unwrap();
    assert!(!log.is_empty());
    for request in log.iter() {
        let line = request.lines().next().unwrap();
        for word in MISSING {
            assert!(!line.contains(&format!("?{word}")), "{line}");
            assert!(!line.contains(&format!("&{word}")), "{line}");
        }
        assert!(!request.to_lowercase().contains("x-amz-tagging"), "{line}");
        assert!(!line.contains("/minio/admin"), "{line}");
    }
}

#[tokio::test]
async fn looking_around_never_asks_for_what_r2_leaves_out() {
    let (conn, log) = fake().await;
    let flags = conn.bucket_flags("cdn").await;
    assert_eq!(flags.access, BucketAccess::PublicRead);
    assert_eq!(flags.public_address.as_deref(), Some("cdn.example.test"));
    assert_eq!(flags.versioning, Versioning::Off);
    assert_eq!(flags.place.as_deref(), Some("WEUR"));
    let other = conn.bucket_flags("backups").await;
    assert_eq!(other.access, BucketAccess::Private);

    let settings = app::settings(&conn, "cdn").await;
    let rules = settings.rules.value.unwrap();
    assert_eq!(
        (
            rules[0].move_to.as_deref(),
            rules[0].move_days,
            rules[0].other
        ),
        (Some("STANDARD_IA"), Some(30), false)
    );
    assert!(settings.policy.error.is_none() && settings.tags.error.is_none());

    let page = app::list(&conn, "cdn", "", "", None, false).await.unwrap();
    assert_eq!(page.objects[0].entry.storage_class, "STANDARD_IA");
    conn.head("cdn", "a.txt", None).await.unwrap();
    assert!(conn.server_usage().await.is_none());
    assert_only_what_r2_has(&log);

    let asked = log
        .lock()
        .unwrap()
        .iter()
        .filter(|r| r.contains("?location"))
        .count();
    assert_eq!(asked, 2, "a bucket's place is asked once");
}

#[tokio::test]
async fn writing_never_uses_what_r2_leaves_out() {
    let (conn, log) = fake().await;
    let cancel = AtomicBool::new(false);
    let run = Run {
        cancel: &cancel,
        report: &|_| {},
    };
    let gone = app::empty_bucket(&conn, "cdn", run).await.unwrap();
    assert_eq!((gone.count, gone.failed), (1, 0));
    app::set_class(&conn, "cdn", "a.txt", "STANDARD_IA")
        .await
        .unwrap();
    let class = Some("STANDARD_IA");
    app::add_rule(&conn, "cdn", RuleKind::Class, 60, "old/", class)
        .await
        .unwrap();
    let bucket = NewBucket {
        name: "fresh".into(),
        versioning: false,
        lock: false,
        place: Some("APAC".into()),
    };
    app::create_bucket(&conn, bucket, None).await.unwrap();
    assert_only_what_r2_has(&log);

    let sent = log.lock().unwrap().join("\n");
    assert!(sent.contains("x-amz-storage-class: STANDARD_IA"));
    assert!(sent.contains("<LocationConstraint>APAC</LocationConstraint>"));
    // The rule that was there is still there, beside the new one.
    assert!(sent.contains("<Days>30</Days>") && sent.contains("<Days>60</Days>"));
}

#[tokio::test]
async fn what_r2_has_no_word_for_is_refused_without_a_request() {
    let (conn, log) = fake().await;
    let none = BTreeMap::new();
    let refused = [
        conn.set_versioning("cdn", true).await,
        conn.set_policy("cdn", None).await,
        conn.set_tags("cdn", "a", &none).await,
        conn.set_bucket_tags("cdn", &none).await,
        conn.set_quota("cdn", Some(1)).await,
        app::versions_of(&conn, "cdn", "a").await.map(|_| ()),
    ];
    for r in refused {
        assert!(matches!(r, Err(AppError::Unsupported(_))));
    }
    assert!(app::set_class(&conn, "cdn", "a", "GLACIER").await.is_err());
    assert!(log.lock().unwrap().is_empty());
}

#[tokio::test]
async fn an_account_id_that_is_not_one_is_never_dialled() {
    for account_id in ["", "abc", "evil.example.test/aaaaaaaaaaaaaa", &ACCOUNT[1..]] {
        let params = ConnectionParams::R2 {
            account_id: account_id.into(),
            jurisdiction: Jurisdiction::Default,
            access_key: "k".into(),
            buckets: Vec::new(),
            public_addresses: Vec::new(),
        };
        let r = R2Connector.test(&params).await;
        assert!(matches!(r, Err(AppError::Invalid(_))), "{account_id}");
    }
}

#[test]
fn the_endpoint_follows_the_jurisdiction() {
    assert_eq!(
        Jurisdiction::Default.r2_host(ACCOUNT),
        format!("{ACCOUNT}.r2.cloudflarestorage.com")
    );
    assert_eq!(
        Jurisdiction::Eu.r2_host(ACCOUNT),
        format!("{ACCOUNT}.eu.r2.cloudflarestorage.com")
    );
    // A jurisdiction and a location hint are two answers to one question.
    assert!(profile(ACCOUNT, Jurisdiction::Eu).places.is_empty());
}

#[test]
fn params_round_trip_and_hold_no_secret() {
    let params: ConnectionParams = serde_json::from_value(serde_json::json!({
        "engine": "r2", "accountId": ACCOUNT, "jurisdiction": "eu", "accessKey": "k",
        "buckets": ["cdn", " "],
        "publicAddresses": [{ "bucket": "cdn", "address": "cdn.example.test" }, { "bucket": "" }],
    }))
    .unwrap();
    let json = serde_json::to_value(&params).unwrap();
    assert_eq!(json["buckets"], serde_json::json!(["cdn"]));
    assert_eq!(json["publicAddresses"].as_array().unwrap().len(), 1);
    assert_eq!(
        serde_json::from_value::<ConnectionParams>(json).unwrap(),
        params
    );
    let old: ConnectionParams =
        serde_json::from_value(serde_json::json!({ "engine": "r2" })).unwrap();
    assert!(matches!(
        old,
        ConnectionParams::R2 {
            jurisdiction: Jurisdiction::Default,
            ..
        }
    ));
}

#[test]
fn an_unknown_account_is_told_apart_from_a_slow_one() {
    let said = |c| unreachable(c).to_string();
    assert!(said("received fatal alert: HandshakeFailure").contains("account ID"));
    assert!(said("dns error: failed to lookup address").contains("account ID"));
    assert!(said("operation timed out").contains("too long"));
}
