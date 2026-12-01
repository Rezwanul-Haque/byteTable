//! Live DynamoDB tests for the change history's DynamoDB path: the old item
//! comes back from the write itself, undo is one conditional transaction, and
//! a change made since the review makes DynamoDB write nothing.
//!
//! Gated behind `BYTETABLE_TEST_DYNAMODB_URL`, like `dynamo_integration`:
//!
//! ```sh
//! BYTETABLE_TEST_DYNAMODB_URL='dynamodb://localhost:8000' \
//!   cargo test --test dynamo_change_history -- --nocapture
//! ```
//!
//! Writes only items under a unique test partition key in the seeded `ShopApp`
//! table, and deletes them at the end.

use std::sync::Arc;

use serde_json::{json, Value};

use bytetable_lib::engines::dynamo::DynamoConnector;
use bytetable_lib::features::change_history::domain::document::{
    doc_change, undo_op, DocOp, Expect,
};
use bytetable_lib::features::change_history::domain::{flip, Change};
use bytetable_lib::shared::document::{ConditionalOp, ConditionalWrite, DocumentStoreConnection};
use bytetable_lib::shared::engine::{ConnectSecret, ConnectionParams, Connector, DynamoAuth};

const TABLE: &str = "ShopApp";

fn gate() -> Option<(ConnectionParams, ConnectSecret)> {
    let url = match std::env::var("BYTETABLE_TEST_DYNAMODB_URL") {
        Ok(u) if !u.is_empty() => u,
        _ => {
            eprintln!("SKIP: BYTETABLE_TEST_DYNAMODB_URL not set (DynamoDB Local required)");
            return None;
        }
    };
    let rest = url.strip_prefix("dynamodb://").expect("dynamodb:// scheme");
    let hostport = rest.split('/').next().unwrap_or(rest);
    Some((
        ConnectionParams::Dynamodb {
            region: "us-east-1".into(),
            endpoint: Some(format!("http://{hostport}")),
            auth: DynamoAuth::Keys {
                access_key_id: "local".into(),
            },
        },
        ConnectSecret::new("local"),
    ))
}

async fn open() -> Option<Arc<dyn DocumentStoreConnection>> {
    let (params, secret) = gate()?;
    Some(
        DynamoConnector
            .open_with_secret(&params, Some(&secret))
            .await
            .expect("open dynamodb")
            .into_document()
            .expect("document store"),
    )
}

/// The write an undo (or redo) of `c` sends — what the app's DynamoDB path
/// builds from the same pure pieces.
fn write_for(c: &Change) -> ConditionalWrite {
    let (table, op, expect) = match undo_op(c).expect("undoable") {
        DocOp::Put {
            table,
            item,
            expect,
        } => (table, ConditionalOp::Put(item), expect),
        DocOp::Delete { table, key, expect } => (table, ConditionalOp::Delete(key), expect),
    };
    ConditionalWrite {
        table,
        op,
        key_attr: c.pk[0].clone(),
        holds: match expect {
            Expect::Absent => None,
            Expect::Holds(h) => Some(h),
        },
    }
}

async fn read(conn: &Arc<dyn DocumentStoreConnection>, key: &Value) -> Option<Value> {
    conn.get_items(TABLE, vec![key.clone()])
        .await
        .expect("get_items")
        .into_iter()
        .next()
}

#[tokio::test]
async fn undo_and_redo_are_conditional_transactions() {
    let Some(conn) = open().await else { return };
    let pk = {
        let d = conn.describe_table(TABLE).await.expect("describe ShopApp");
        std::iter::once(d.key_schema.pk)
            .chain(d.key_schema.sk)
            .collect::<Vec<_>>()
    };
    assert_eq!(pk.len(), 2, "ShopApp has a composite key");
    let run = format!("BT-HISTORY-TEST#{}", std::process::id());
    let key = json!({ pk[0].clone(): run, pk[1].clone(): "ITEM#1" });
    let item = |status: &str| {
        let mut v = key.clone();
        v["status"] = json!(status);
        v["nested"] = json!({"b": 2, "a": [1, 2]});
        v
    };

    // ---- the old item comes back from the write itself ----
    let first = item("NEW");
    assert_eq!(
        conn.put_item_returning_old(TABLE, first.clone())
            .await
            .unwrap(),
        None,
        "nothing was there before"
    );
    let edited = item("PAID");
    let old = conn
        .put_item_returning_old(TABLE, edited.clone())
        .await
        .unwrap()
        .expect("the replaced item");
    assert_eq!(old["status"], json!("NEW"));

    // ---- undo the edit: one transaction, back to the old item ----
    let edit = doc_change("", TABLE, &pk, Some(&old), Some(&edited)).expect("a change");
    assert_eq!(edit.cols, vec!["status".to_string()]);
    assert!(conn.transact_write(vec![write_for(&edit)]).await.unwrap());
    assert_eq!(read(&conn, &key).await.unwrap()["status"], json!("NEW"));

    // ---- redo while someone else changed it: DynamoDB writes nothing ----
    conn.put_item(TABLE, item("SHIPPED")).await.unwrap();
    let redone = conn
        .transact_write(vec![write_for(&flip(&edit))])
        .await
        .unwrap();
    assert!(!redone, "the condition must refuse the redo");
    assert_eq!(
        read(&conn, &key).await.unwrap()["status"],
        json!("SHIPPED"),
        "nothing written"
    );

    // ---- delete, then undo it while the key is free; again once it is taken ----
    let gone = conn
        .delete_item_returning_old(TABLE, key.clone())
        .await
        .unwrap()
        .expect("the deleted item");
    let delete = doc_change("", TABLE, &pk, Some(&gone), None).expect("a delete");
    assert!(conn.transact_write(vec![write_for(&delete)]).await.unwrap());
    assert_eq!(read(&conn, &key).await.unwrap()["status"], json!("SHIPPED"));
    assert!(
        !conn.transact_write(vec![write_for(&delete)]).await.unwrap(),
        "the key exists again, so the re-create is refused"
    );

    // ---- undo an add: deleted only while it is exactly as added ----
    conn.delete_item(TABLE, key.clone()).await.unwrap();
    let added = item("ADDED");
    conn.put_item(TABLE, added.clone()).await.unwrap();
    let add = doc_change("", TABLE, &pk, None, Some(&added)).expect("an insert");
    assert!(conn.transact_write(vec![write_for(&add)]).await.unwrap());
    assert_eq!(read(&conn, &key).await, None);

    // Clean up (already gone, but be sure).
    let _ = conn.delete_item(TABLE, key).await;
}
