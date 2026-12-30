//! Live Amazon S3 tests against the Moto stand-in, gated on
//! `BYTETABLE_TEST_S3_URL` (`http://localhost:55100` for the fixture). It is
//! reached as a custom endpoint; AWS's own host names, and its redirects between
//! regions, are covered in `engines/s3/tests.rs`.
//!
//! The seeded buckets are only read. Every test that writes makes its own.

use std::sync::atomic::AtomicBool;

use bytetable_lib::engines::s3::S3Connector;
use bytetable_lib::features::object_store::application::{self as app, Conn, RuleKind, Run};
use bytetable_lib::shared::engine::{ConnectSecret, ConnectionParams, Connector, DynamoAuth};
use bytetable_lib::shared::error::AppError;
use bytetable_lib::shared::object_store::{
    BucketAccess, NewBucket, PublicBlock, RestoreSpeed, Versioning,
};

async fn connect() -> Option<Conn> {
    let Ok(url) = std::env::var("BYTETABLE_TEST_S3_URL") else {
        eprintln!("skipped: BYTETABLE_TEST_S3_URL is not set");
        return None;
    };
    let params = ConnectionParams::S3 {
        region: "eu-central-1".into(),
        auth: DynamoAuth::Keys {
            access_key_id: "bytetable".into(),
        },
        endpoint: Some(url),
        buckets: Vec::new(),
    };
    let secret = ConnectSecret::new("bytetable-secret");
    let open = S3Connector.open_with_secret(&params, Some(&secret)).await;
    open.expect("connect").into_object_store()
}

async fn bucket(conn: &Conn, lock: bool, place: &str) -> String {
    let name = format!("bt-test-{}", uuid::Uuid::new_v4().simple());
    let new = NewBucket {
        name: name.clone(),
        versioning: false,
        lock,
        place: Some(place.into()),
    };
    app::create_bucket(conn, new, None).await.expect("create");
    name
}

async fn drop_bucket(conn: &Conn, name: &str) {
    let cancel = AtomicBool::new(false);
    let run = Run {
        cancel: &cancel,
        report: &|_| {},
    };
    app::delete_bucket(conn, name, run).await.expect("remove");
}

#[tokio::test]
async fn the_seeded_buckets_say_where_they_are_and_who_reads_them() {
    let Some(conn) = connect().await else { return };
    let rows = app::buckets(&conn).await.unwrap();
    let of = |name: &str| {
        let row = rows.iter().find(|r| r.info.name == name);
        row.expect("run seed-s3.sh first").flags.clone()
    };
    let assets = of("byteshop-assets-prod");
    assert_eq!(assets.place.as_deref(), Some("eu-central-1"));
    assert_eq!(assets.versioning, Versioning::On);
    assert_eq!((assets.block, assets.open), (Some(PublicBlock::On), false));
    let site = of("byteshop-static-site");
    assert_eq!(site.place.as_deref(), Some("us-east-1"));
    assert_eq!((site.block, site.open), (Some(PublicBlock::Off), true));
    let archive = of("byteshop-archive");
    assert_eq!(archive.place.as_deref(), Some("eu-west-1"));
    assert!(archive.lock.is_some());

    let rules = conn.lifecycle("byteshop-assets-prod").await.unwrap();
    assert_eq!(
        (rules[0].move_to.as_deref(), rules[0].move_days),
        (Some("STANDARD_IA"), Some(90))
    );
}

#[tokio::test]
async fn an_archived_object_is_restored_once() {
    let Some(conn) = connect().await else { return };
    let done = conn
        .head("byteshop-archive", "postgres/2025-12/dump.sql.gz", None)
        .await
        .unwrap();
    assert_eq!(done.storage_class, "DEEP_ARCHIVE");
    assert!(done.restore.unwrap().until.is_some());

    let name = bucket(&conn, false, "eu-west-1").await;
    conn.put_folder(&name, "old").await.unwrap();
    let early = app::restore(&conn, &name, "old", 7, RestoreSpeed::Bulk).await;
    assert!(matches!(early, Err(AppError::Invalid(_))), "not archived");
    app::set_class(&conn, &name, "old", "GLACIER")
        .await
        .unwrap();
    assert!(conn
        .head(&name, "old", None)
        .await
        .unwrap()
        .restore
        .is_none());
    app::restore(&conn, &name, "old", 7, RestoreSpeed::Bulk)
        .await
        .unwrap();
    assert!(conn
        .head(&name, "old", None)
        .await
        .unwrap()
        .restore
        .is_some());
    drop_bucket(&conn, &name).await;
}

#[tokio::test]
async fn a_bucket_opens_only_after_its_block_is_off() {
    let Some(conn) = connect().await else { return };
    let name = bucket(&conn, false, "us-west-2").await;
    conn.set_public_block(&name, true).await.unwrap();
    assert!(app::set_public(&conn, &name, true, false).await.is_err());

    conn.set_public_block(&name, false).await.unwrap();
    let flags = conn.bucket_flags(&name).await;
    assert_eq!((flags.block, flags.open), (Some(PublicBlock::Off), false));
    app::set_public(&conn, &name, true, false).await.unwrap();
    assert!(conn.bucket_flags(&name).await.open);

    // The policy stays behind a block that is turned on again.
    conn.set_public_block(&name, true).await.unwrap();
    let flags = conn.bucket_flags(&name).await;
    assert_eq!(flags.access, BucketAccess::Private);
    assert!(flags.open_behind_block && !flags.open);
    drop_bucket(&conn, &name).await;
}

#[tokio::test]
async fn a_rule_that_moves_goes_there_and_back() {
    let Some(conn) = connect().await else { return };
    let name = bucket(&conn, false, "us-east-1").await;
    assert_eq!(
        conn.bucket_flags(&name).await.place.as_deref(),
        Some("us-east-1")
    );
    let class = Some("DEEP_ARCHIVE");
    app::add_rule(&conn, &name, RuleKind::Class, 180, "old/", class)
        .await
        .unwrap();
    let rules = conn.lifecycle(&name).await.unwrap();
    assert_eq!(rules[0].move_to.as_deref(), class);
    assert!(!rules[0].other);
    conn.remove_rule(&name, &rules[0].id).await.unwrap();
    assert!(conn.lifecycle(&name).await.unwrap().is_empty());
    drop_bucket(&conn, &name).await;
}
