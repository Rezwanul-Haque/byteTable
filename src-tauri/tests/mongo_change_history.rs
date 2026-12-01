//! Live MongoDB tests for the change history's MongoDB path: the old document
//! comes back from the write itself, undo writes are conditional, and a
//! document changed since the review is refused — per document on a standalone
//! server, all-or-nothing in a transaction on a replica set.
//!
//! Gated behind `BYTETABLE_TEST_MONGO_URL` (a `mongodb://` URI):
//!
//! ```sh
//! BYTETABLE_TEST_MONGO_URL='mongodb://localhost:27017' \
//!   cargo test --test mongo_change_history -- --nocapture
//! ```
//!
//! Works in a scratch collection of the seeded `byteshop` database, dropped at
//! the end.

use std::sync::Arc;

use serde_json::{json, Value};

use bytetable_lib::engines::mongo::MongoConnector;
use bytetable_lib::features::change_history::domain::document::{
    doc_change, undo_op, DocOp, Expect,
};
use bytetable_lib::features::change_history::domain::{flip, Change};
use bytetable_lib::shared::engine::{ConnectionParams, Connector, TlsMode};
use bytetable_lib::shared::mongo::{MongoCondOp, MongoCondWrite, MongoConnection};

const DB: &str = "byteshop";

async fn open() -> Option<Arc<dyn MongoConnection>> {
    let url = match std::env::var("BYTETABLE_TEST_MONGO_URL") {
        Ok(u) if !u.is_empty() => u,
        _ => {
            eprintln!("SKIP: BYTETABLE_TEST_MONGO_URL not set (a MongoDB server required)");
            return None;
        }
    };
    let params = ConnectionParams::Mongodb {
        uri: Some(url),
        host: "localhost".into(),
        port: 27017,
        database: Some(DB.into()),
        user: None,
        tls_mode: TlsMode::Disable,
    };
    Some(
        MongoConnector
            .open_with_secret(&params, None)
            .await
            .expect("open mongodb")
            .into_mongo()
            .expect("mongo connection"),
    )
}

/// The write an undo (or redo) of `c` sends — what the app's MongoDB path
/// builds from the same pure pieces.
fn write_for(coll: &str, c: &Change) -> MongoCondWrite {
    let op = match undo_op(c).expect("undoable") {
        DocOp::Put {
            item,
            expect: Expect::Absent,
            ..
        } => MongoCondOp::Insert(item),
        DocOp::Put {
            item,
            expect: Expect::Holds(h),
            ..
        } => MongoCondOp::Replace(item, h),
        DocOp::Delete {
            expect: Expect::Holds(h),
            ..
        } => MongoCondOp::Delete(h),
        DocOp::Delete { .. } => unreachable!("a delete always holds"),
    };
    MongoCondWrite {
        db: DB.into(),
        coll: coll.into(),
        id: c.key[0].clone(),
        op,
    }
}

async fn read(conn: &Arc<dyn MongoConnection>, coll: &str, id: &Value) -> Option<Value> {
    conn.get_by_ids(DB, coll, vec![id.clone()])
        .await
        .expect("get_by_ids")
        .into_iter()
        .next()
}

#[tokio::test]
async fn undo_and_redo_are_conditional() {
    let Some(conn) = open().await else { return };
    let coll = format!("bt_history_test_{}", std::process::id());
    let atomic = conn.supports_transactions().await;
    eprintln!("server supports transactions: {atomic}");
    let pk = vec!["_id".to_string()];
    let id = json!({"$oid": "65a1b2c3d4e5f60718293a4b"});
    let doc =
        |status: &str| json!({"_id": id.clone(), "status": status, "nested": {"b": 2, "a": 1}});

    // ---- the old document comes back from the write itself ----
    conn.insert_one(DB, &coll, doc("NEW")).await.unwrap();
    let edited = doc("PAID");
    let old = conn
        .replace_returning_old(DB, &coll, id.clone(), edited.clone())
        .await
        .unwrap()
        .expect("the replaced document");
    assert_eq!(old["status"], json!("NEW"));

    // ---- undo the edit ----
    let edit = doc_change(DB, &coll, &pk, Some(&old), Some(&edited)).expect("a change");
    assert_eq!(edit.cols, vec!["status".to_string()]);
    let went = conn
        .conditional_writes(vec![write_for(&coll, &edit)], atomic)
        .await
        .unwrap();
    assert_eq!(went, vec![true]);
    assert_eq!(
        read(&conn, &coll, &id).await.unwrap()["status"],
        json!("NEW")
    );

    // ---- redo after someone else changed it: refused, nothing written ----
    conn.replace_one(DB, &coll, id.clone(), doc("SHIPPED"))
        .await
        .unwrap();
    let went = conn
        .conditional_writes(vec![write_for(&coll, &flip(&edit))], atomic)
        .await
        .unwrap();
    assert_eq!(went, vec![false]);
    assert_eq!(
        read(&conn, &coll, &id).await.unwrap()["status"],
        json!("SHIPPED")
    );

    // ---- delete, undo it while the _id is free, refused once taken ----
    let gone = conn
        .delete_returning_old(DB, &coll, id.clone())
        .await
        .unwrap()
        .expect("the deleted document");
    let delete = doc_change(DB, &coll, &pk, Some(&gone), None).expect("a delete");
    let went = conn
        .conditional_writes(vec![write_for(&coll, &delete)], atomic)
        .await
        .unwrap();
    assert_eq!(went, vec![true]);
    let went = conn
        .conditional_writes(vec![write_for(&coll, &delete)], atomic)
        .await
        .unwrap();
    assert_eq!(went, vec![false], "the _id is taken again");

    // ---- undo an add: removed only while exactly as added ----
    conn.delete_one(DB, &coll, id.clone()).await.unwrap();
    let added = doc("ADDED");
    conn.insert_one(DB, &coll, added.clone()).await.unwrap();
    let add = doc_change(DB, &coll, &pk, None, Some(&added)).expect("an insert");
    let went = conn
        .conditional_writes(vec![write_for(&coll, &add)], atomic)
        .await
        .unwrap();
    assert_eq!(went, vec![true]);
    assert_eq!(read(&conn, &coll, &id).await, None);

    // ---- on a replica set: one refused write rolls the others back ----
    if atomic {
        let a = json!({"_id": "a", "v": 1});
        conn.insert_one(DB, &coll, a.clone()).await.unwrap();
        let add_a = doc_change(DB, &coll, &pk, None, Some(&a)).unwrap();
        let ghost =
            doc_change(DB, &coll, &pk, None, Some(&json!({"_id": "ghost", "v": 1}))).unwrap();
        let went = conn
            .conditional_writes(
                vec![write_for(&coll, &add_a), write_for(&coll, &ghost)],
                true,
            )
            .await
            .unwrap();
        assert_eq!(went, vec![false, false]);
        assert!(
            read(&conn, &coll, &json!("a")).await.is_some(),
            "rolled back"
        );
    }

    let _ = conn.drop_collection(DB, &coll).await;
}

/// The reported bug: a date edited past the millisecond. MongoDB keeps
/// milliseconds, so the stored document equals the old one — the write must
/// record no change (it was recorded, and then read as "nothing to undo").
#[tokio::test]
async fn a_change_the_server_drops_is_not_a_change() {
    let Some(conn) = open().await else { return };
    let coll = format!("bt_history_precision_{}", std::process::id());
    let id = json!({"$oid": "65a1b2c3d4e5f60718293a4c"});
    let doc = |ts: &str| json!({"_id": id.clone(), "ts": {"$date": ts}});
    conn.insert_one(DB, &coll, doc("2026-06-11T20:51:10.074Z"))
        .await
        .unwrap();

    let sent = doc("2026-06-11T20:51:10.074111Z");
    let old = conn
        .replace_returning_old(DB, &coll, id.clone(), sent.clone())
        .await
        .unwrap()
        .expect("replaced");
    let stored = conn.as_stored(&sent);
    assert_eq!(stored["ts"], json!({"$date": "2026-06-11T20:51:10.074Z"}));
    assert_eq!(
        read(&conn, &coll, &id).await.unwrap(),
        stored,
        "as_stored is what the server hands back"
    );
    let pk = vec!["_id".to_string()];
    assert!(
        doc_change(DB, &coll, &pk, Some(&old), Some(&stored)).is_none(),
        "nothing changed in the database, so nothing is recorded"
    );
    let _ = conn.drop_collection(DB, &coll).await;
}
