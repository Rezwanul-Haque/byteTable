//! The key-value use-cases against an in-memory Consul: check-and-set, rename
//! in one transaction, import, and what each write reports it touched.

use super::fake::FakeConsul;
use super::*;

struct Rig {
    consul: Arc<FakeConsul>,
    scope: Scope,
}

fn rig() -> Rig {
    let consul = Arc::new(FakeConsul::default());
    Rig {
        scope: Scope::new(consul.clone(), None),
        consul,
    }
}

fn before_of(t: &Touched) -> Option<&str> {
    t.before.as_ref().map(|e| e.value.as_str())
}

fn after_of(t: &Touched) -> Option<&str> {
    t.after.as_ref().map(|(v, _)| v.as_str())
}

#[tokio::test]
async fn a_new_key_is_created_only_if_it_does_not_exist() {
    let r = rig();
    let (first, touched) = kv_put(&r.scope, "app/a", "one", Some(0))
        .await
        .expect("put");
    assert!(first.written);
    assert_eq!(first.entry.expect("entry").value, "one");
    assert_eq!(touched.len(), 1);
    assert_eq!(
        (before_of(&touched[0]), after_of(&touched[0])),
        (None, Some("one"))
    );

    let (second, touched) = kv_put(&r.scope, "app/a", "two", Some(0))
        .await
        .expect("put");
    assert!(!second.written, "cas=0 must not overwrite");
    assert_eq!(second.entry.expect("entry").value, "one");
    assert!(touched.is_empty(), "a refused write touched nothing");
    assert_eq!(r.consul.value_of("app/a").as_deref(), Some("one"));
}

#[tokio::test]
async fn a_checked_write_is_refused_when_someone_else_wrote_first() {
    let r = rig();
    r.consul.store("app/a", b"mine", 0);
    let seen = r.consul.index_of("app/a");
    // Another client writes.
    r.consul.store("app/a", b"theirs", 0);

    let (out, touched) = kv_put(&r.scope, "app/a", "edit", Some(seen))
        .await
        .expect("put");
    assert!(!out.written);
    assert_eq!(out.entry.expect("entry").value, "theirs");
    assert_eq!(r.consul.value_of("app/a").as_deref(), Some("theirs"));
    assert!(touched.is_empty());
}

#[tokio::test]
async fn a_write_reports_the_value_it_replaced_and_keeps_the_flags() {
    let r = rig();
    r.consul.store("app/a", b"old", 42);
    let seen = r.consul.index_of("app/a");
    let (out, touched) = kv_put(&r.scope, "app/a", "new", Some(seen))
        .await
        .expect("put");
    assert!(out.written);
    assert_eq!(out.entry.expect("entry").flags, 42);
    assert_eq!(before_of(&touched[0]), Some("old"));
    assert_eq!(touched[0].after, Some(("new".to_string(), 42)));
}

#[tokio::test]
async fn writing_the_same_value_or_a_folder_marker_touches_no_key() {
    let r = rig();
    r.consul.store("app/a", b"same", 0);
    let (_, touched) = kv_put(&r.scope, "app/a", "same", None).await.expect("put");
    assert!(touched.is_empty());
    let (out, touched) = kv_put(&r.scope, "app/feature/", "", None)
        .await
        .expect("put");
    assert!(out.written);
    assert!(touched.is_empty());
}

#[tokio::test]
async fn a_new_key_with_a_bad_name_and_an_oversized_value_are_refused() {
    let r = rig();
    assert!(kv_put(&r.scope, "app/a b", "x", Some(0)).await.is_err());
    let big = "x".repeat(KV_VALUE_LIMIT + 1);
    assert!(kv_put(&r.scope, "app/a", &big, Some(0)).await.is_err());
    assert!(r.consul.kv.lock().unwrap().is_empty());
}

#[tokio::test]
async fn deleting_a_folder_reports_every_key_but_not_the_marker() {
    let r = rig();
    r.consul.store("app/x/", b"", 0);
    r.consul.store("app/x/a", b"1", 0);
    r.consul.store("app/x/b", b"2", 0);
    r.consul.store("app/y", b"3", 0);

    let (deleted, touched) = kv_delete(&r.scope, "app/x/", true).await.expect("delete");
    assert_eq!(deleted, 2, "the marker is not counted");
    assert_eq!(r.consul.kv.lock().unwrap().len(), 1);
    let keys: Vec<&str> = touched.iter().map(|t| t.key.as_str()).collect();
    assert_eq!(keys, vec!["app/x/a", "app/x/b"]);
    assert!(touched.iter().all(|t| t.after.is_none()));
}

#[tokio::test]
async fn the_whole_store_is_not_deleted_from_here() {
    let r = rig();
    r.consul.store("app/a", b"1", 0);
    assert!(kv_delete(&r.scope, "", true).await.is_err());
    assert_eq!(r.consul.kv.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn rename_writes_the_new_key_and_deletes_the_old_one_together() {
    let r = rig();
    r.consul.store("app/old", b"v", 7);
    let (moved, touched) = kv_move(&r.scope, "app/old", "app/new", false)
        .await
        .expect("move");
    assert_eq!(moved.key, "app/new");
    assert_eq!(moved.flags, 7);
    assert!(r.consul.value_of("app/old").is_none());
    assert_eq!(r.consul.value_of("app/new").as_deref(), Some("v"));
    assert_eq!(*r.consul.txns.lock().unwrap(), vec![2], "one transaction");

    assert_eq!(touched.len(), 2);
    assert_eq!(
        (touched[0].key.as_str(), after_of(&touched[0])),
        ("app/new", Some("v"))
    );
    assert_eq!(
        (touched[1].key.as_str(), before_of(&touched[1])),
        ("app/old", Some("v"))
    );
    assert!(touched[1].after.is_none());
}

#[tokio::test]
async fn rename_onto_an_existing_key_changes_nothing() {
    let r = rig();
    r.consul.store("app/old", b"v", 0);
    r.consul.store("app/new", b"taken", 0);
    let err = kv_move(&r.scope, "app/old", "app/new", false)
        .await
        .expect_err("must refuse");
    assert!(err.to_string().contains("already exists"));
    assert_eq!(r.consul.value_of("app/old").as_deref(), Some("v"));
    assert_eq!(r.consul.value_of("app/new").as_deref(), Some("taken"));
}

#[tokio::test]
async fn duplicate_only_writes() {
    let r = rig();
    r.consul.store("app/a", b"v", 0);
    let (_, touched) = kv_move(&r.scope, "app/a", "app/a_copy", true)
        .await
        .expect("copy");
    assert_eq!(r.consul.value_of("app/a").as_deref(), Some("v"));
    assert_eq!(r.consul.value_of("app/a_copy").as_deref(), Some("v"));
    assert_eq!(touched.len(), 1);
}

#[tokio::test]
async fn import_skips_what_is_already_the_same_and_batches_by_64() {
    let r = rig();
    r.consul.store("k/0", b"v0", 0);
    r.consul.store("k/1", b"stale", 0);
    let items: Vec<ImportItem> = (0..130)
        .map(|i| ImportItem {
            key: format!("k/{i}"),
            value: format!("v{i}"),
            flags: 0,
        })
        .collect();
    let (written, touched, refused) = kv_import(&r.scope, items).await.expect("import");
    assert!(refused.is_none());
    assert_eq!(written, 129, "k/0 already held v0");
    assert_eq!(*r.consul.txns.lock().unwrap(), vec![64, 64, 1]);
    assert_eq!(r.consul.value_of("k/1").as_deref(), Some("v1"));

    assert_eq!(touched.len(), 129);
    let update = touched.iter().find(|t| t.key == "k/1").expect("k/1");
    assert_eq!(before_of(update), Some("stale"));
}

#[tokio::test]
async fn export_leaves_out_secrets_and_markers_and_keeps_raw_bytes() {
    let r = rig();
    r.consul.store("app/a", b"hello", 3);
    r.consul.store("app/dir/", b"", 0);
    r.consul.store("app/api_token", b"t", 0);
    r.consul.store("app/bin", &[0xff, 0xfe], 0);
    r.consul.store("other/x", b"y", 0);

    let ex = kv_export(&r.scope, "app/").await.expect("export");
    assert_eq!(ex.skipped, 1);
    let keys: Vec<&str> = ex.rows.iter().map(|r| r.key.as_str()).collect();
    assert_eq!(keys, vec!["app/a", "app/bin"]);
    assert_eq!(ex.rows[0].value, "aGVsbG8=");
    assert_eq!(ex.rows[0].flags, 3);
    assert_eq!(ex.rows[1].value, "//4=", "a binary value survives");
}

#[tokio::test]
async fn search_reads_values_but_not_secret_ones() {
    let r = rig();
    r.consul.store("app/a", b"Timeout is 30", 0);
    r.consul.store("app/db_password", b"timeout", 0);
    r.consul.store("app/b", b"nothing", 0);
    let found = kv_search(&r.scope, "TIMEOUT").await.expect("search");
    let keys: Vec<&str> = found.entries.iter().map(|e| e.key.as_str()).collect();
    assert_eq!(keys, vec!["app/a"]);
    assert!(!found.capped);
    assert!(kv_search(&r.scope, "  ")
        .await
        .expect("search")
        .entries
        .is_empty());
}

#[tokio::test]
async fn folder_values_come_back_with_secrets_blanked() {
    let r = rig();
    r.consul.store("app/a", b"1", 0);
    r.consul.store("app/secret/key", b"s3cr3t", 0);
    let got = kv_values(
        &r.scope,
        vec!["app/a".into(), "app/secret/key".into(), "app/gone".into()],
    )
    .await
    .expect("values");
    assert_eq!(got.len(), 2, "a key that vanished is left out");
    assert_eq!(got[0].value, "1");
    assert_eq!(got[1].value, "", "a list never carries a secret");
}
