//! Live Cloudflare R2 tests, gated on `BYTETABLE_TEST_R2_ACCOUNT` (the account
//! ID). There is no local stand-in for R2, so they need a real account:
//! `BYTETABLE_TEST_R2_KEY` and `BYTETABLE_TEST_R2_SECRET` come from an
//! "Admin Read & Write" API token, and `BYTETABLE_TEST_R2_JURISDICTION` is
//! `default` unless set.
//!
//! The one bucket made here is removed at the end.

use std::collections::BTreeMap;
use std::sync::atomic::AtomicBool;

use bytetable_lib::engines::r2::R2Connector;
use bytetable_lib::features::object_store::application::{self as app, Conn, RuleKind, Run};
use bytetable_lib::shared::engine::{ConnectSecret, ConnectionParams, Connector, Jurisdiction};
use bytetable_lib::shared::object_store::{BucketAccess, NewBucket, Versioning};

fn account() -> Option<String> {
    let id = std::env::var("BYTETABLE_TEST_R2_ACCOUNT").ok();
    if id.is_none() {
        eprintln!("skipped: BYTETABLE_TEST_R2_ACCOUNT is not set");
    }
    id
}

fn params(account_id: &str) -> ConnectionParams {
    let jurisdiction = match std::env::var("BYTETABLE_TEST_R2_JURISDICTION").as_deref() {
        Ok("eu") => Jurisdiction::Eu,
        Ok("us") => Jurisdiction::Us,
        Ok("fedramp") => Jurisdiction::Fedramp,
        _ => Jurisdiction::Default,
    };
    ConnectionParams::R2 {
        account_id: account_id.to_string(),
        jurisdiction,
        access_key: std::env::var("BYTETABLE_TEST_R2_KEY").unwrap_or_default(),
        buckets: Vec::new(),
        public_addresses: Vec::new(),
    }
}

#[tokio::test]
async fn an_account_that_does_not_exist_is_named_as_the_reason() {
    if account().is_none() {
        return;
    }
    let secret = ConnectSecret::new("none");
    let e = R2Connector
        .test_with_secret(&params(&"0".repeat(32)), Some(&secret))
        .await
        .unwrap_err();
    assert!(e.to_string().contains("account ID"), "{e}");
}

#[tokio::test]
async fn a_bucket_from_creation_to_removal() {
    let (Some(id), Ok(secret)) = (account(), std::env::var("BYTETABLE_TEST_R2_SECRET")) else {
        eprintln!("skipped: BYTETABLE_TEST_R2_SECRET is not set");
        return;
    };
    let open = R2Connector
        .open_with_secret(&params(&id), Some(&ConnectSecret::new(&secret)))
        .await
        .expect("connect");
    let conn: Conn = open.into_object_store().unwrap();
    let name = format!("bt-test-{}", uuid::Uuid::new_v4().simple());
    let place = conn.profile().places.iter().find(|p| *p == "WEUR").cloned();
    let bucket = NewBucket {
        name: name.clone(),
        versioning: false,
        lock: false,
        place,
    };
    app::create_bucket(&conn, bucket, None)
        .await
        .expect("create");

    // Everything the workspace does, collected so the bucket is always removed.
    let used = async {
        let flags = conn.bucket_flags(&name).await;
        assert_eq!(flags.access, BucketAccess::Private);
        assert_eq!(flags.versioning, Versioning::Off);
        conn.put_folder(&name, "a/").await?;
        conn.put_folder(&name, "b/").await?;
        let owner = BTreeMap::from([("owner".to_string(), "me".to_string())]);
        conn.set_metadata(&name, "a/", &owner).await?;
        app::set_class(&conn, &name, "a/", "STANDARD_IA").await?;
        let head = conn.head(&name, "a/", None).await?;
        assert_eq!(head.storage_class, "STANDARD_IA");
        assert_eq!(head.metadata["owner"], "me");

        let class = Some("STANDARD_IA");
        app::add_rule(&conn, &name, RuleKind::Class, 60, "old/", class).await?;
        let rules = conn.lifecycle(&name).await?;
        let ours = rules.iter().find(|r| r.move_days == Some(60)).unwrap();
        conn.remove_rule(&name, &ours.id).await?;
        let link = conn.presign(&name, "a/", 60).await?;
        assert!(link.contains(".r2.cloudflarestorage.com/"));
        Ok::<_, bytetable_lib::shared::error::AppError>(())
    }
    .await;

    let cancel = AtomicBool::new(false);
    let run = Run {
        cancel: &cancel,
        report: &|_| {},
    };
    app::delete_bucket(&conn, &name, run).await.expect("remove");
    used.unwrap();
}
