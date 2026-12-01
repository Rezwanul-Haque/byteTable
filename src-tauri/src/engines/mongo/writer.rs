//! MongoDB write path: insert, update, delete and index management
//! (`MongoWriter`). Mirrors the `ports::mongo` write surface.

use async_trait::async_trait;
use futures_util::TryStreamExt;
use mongodb::bson::{doc, Bson, Document};
use mongodb::error::{ErrorKind, WriteFailure};
use mongodb::options::IndexOptions;
use mongodb::{ClientSession, IndexModel};
use serde_json::Value;

use crate::shared::error::AppError;
use crate::shared::mongo::*;

use super::error::db_err;
use super::value::{bson_to_json, doc_to_json, json_to_bson, json_to_doc};
use super::MongoDbConnection;

#[async_trait]
impl MongoWriter for MongoDbConnection {
    async fn insert_one(&self, db: &str, coll: &str, doc: Value) -> Result<Value, AppError> {
        if !doc.is_object() {
            return Err(AppError::Invalid("document must be a JSON object".into()));
        }
        let res = self
            .coll(db, coll)
            .insert_one(json_to_doc(&doc))
            .await
            .map_err(|e| db_err(&format!("Insert into '{coll}'"), e))?;
        Ok(bson_to_json(&res.inserted_id))
    }

    async fn replace_one(
        &self,
        db: &str,
        coll: &str,
        id: Value,
        doc: Value,
    ) -> Result<WriteResult, AppError> {
        let filter = doc! { "_id": json_to_bson(&id) };
        let res = self
            .coll(db, coll)
            .replace_one(filter, json_to_doc(&doc))
            .await
            .map_err(|e| db_err(&format!("Replace in '{coll}'"), e))?;
        Ok(WriteResult {
            matched: res.matched_count,
            modified: res.modified_count,
        })
    }

    async fn delete_one(&self, db: &str, coll: &str, id: Value) -> Result<DeleteResult, AppError> {
        let res = self
            .coll(db, coll)
            .delete_one(doc! { "_id": json_to_bson(&id) })
            .await
            .map_err(|e| db_err(&format!("Delete from '{coll}'"), e))?;
        Ok(DeleteResult {
            deleted: res.deleted_count,
        })
    }

    async fn delete_many(
        &self,
        db: &str,
        coll: &str,
        ids: Vec<Value>,
    ) -> Result<DeleteResult, AppError> {
        let id_bsons: Vec<_> = ids.iter().map(json_to_bson).collect();
        let res = self
            .coll(db, coll)
            .delete_many(doc! { "_id": { "$in": id_bsons } })
            .await
            .map_err(|e| db_err(&format!("Delete from '{coll}'"), e))?;
        Ok(DeleteResult {
            deleted: res.deleted_count,
        })
    }

    fn as_stored(&self, doc: &Value) -> Value {
        doc_to_json(&json_to_doc(doc))
    }

    async fn replace_returning_old(
        &self,
        db: &str,
        coll: &str,
        id: Value,
        doc: Value,
    ) -> Result<Option<Value>, AppError> {
        if !doc.is_object() {
            return Err(AppError::Invalid("document must be a JSON object".into()));
        }
        // findOneAndReplace hands back the document as it was before, by default.
        let old = self
            .coll(db, coll)
            .find_one_and_replace(doc! { "_id": json_to_bson(&id) }, json_to_doc(&doc))
            .await
            .map_err(|e| db_err(&format!("Replace in '{coll}'"), e))?;
        Ok(old.as_ref().map(doc_to_json))
    }

    async fn delete_returning_old(
        &self,
        db: &str,
        coll: &str,
        id: Value,
    ) -> Result<Option<Value>, AppError> {
        let old = self
            .coll(db, coll)
            .find_one_and_delete(doc! { "_id": json_to_bson(&id) })
            .await
            .map_err(|e| db_err(&format!("Delete from '{coll}'"), e))?;
        Ok(old.as_ref().map(doc_to_json))
    }

    async fn get_by_ids(
        &self,
        db: &str,
        coll: &str,
        ids: Vec<Value>,
    ) -> Result<Vec<Value>, AppError> {
        let ids: Vec<Bson> = ids.iter().map(json_to_bson).collect();
        let docs: Vec<Document> = self
            .coll(db, coll)
            .find(doc! { "_id": { "$in": ids } })
            .await
            .map_err(|e| db_err(&format!("Read from '{coll}'"), e))?
            .try_collect()
            .await
            .map_err(|e| db_err(&format!("Read from '{coll}'"), e))?;
        Ok(docs.iter().map(doc_to_json).collect())
    }

    async fn supports_transactions(&self) -> bool {
        // `hello`: a replica set member names its set; a mongos says "isdbgrid".
        match self
            .client
            .database("admin")
            .run_command(doc! { "hello": 1 })
            .await
        {
            Ok(reply) => reply.get_str("setName").is_ok() || reply.get_str("msg") == Ok("isdbgrid"),
            Err(_) => false,
        }
    }

    async fn conditional_writes(
        &self,
        writes: Vec<MongoCondWrite>,
        atomic: bool,
    ) -> Result<Vec<bool>, AppError> {
        if !atomic {
            let mut out = Vec::with_capacity(writes.len());
            for w in &writes {
                out.push(self.cond_write(w, None).await?);
            }
            return Ok(out);
        }
        let mut session = self
            .client
            .start_session()
            .await
            .map_err(|e| db_err("Start a session", e))?;
        session
            .start_transaction()
            .await
            .map_err(|e| db_err("Start a transaction", e))?;
        for w in &writes {
            match self.cond_write(w, Some(&mut session)).await {
                Ok(true) => {}
                // A condition failed (or the write errored): nothing is kept.
                other => {
                    let _ = session.abort_transaction().await;
                    other?;
                    return Ok(vec![false; writes.len()]);
                }
            }
        }
        session
            .commit_transaction()
            .await
            .map_err(|e| db_err("Commit the transaction", e))?;
        Ok(vec![true; writes.len()])
    }

    async fn insert_many(
        &self,
        db: &str,
        coll: &str,
        docs: Vec<Value>,
    ) -> Result<InsertManyResult, AppError> {
        const CHUNK: usize = 500;
        let collection = self.coll(db, coll);
        let mut inserted = 0u64;
        for chunk in docs.chunks(CHUNK) {
            let batch: Vec<Document> = chunk
                .iter()
                .filter(|v| v.is_object())
                .map(json_to_doc)
                .collect();
            if batch.is_empty() {
                continue;
            }
            let res = collection
                .insert_many(batch)
                .await
                .map_err(|e| db_err(&format!("Insert into '{coll}'"), e))?;
            inserted += res.inserted_ids.len() as u64;
        }
        Ok(InsertManyResult { inserted })
    }

    async fn create_index(
        &self,
        db: &str,
        coll: &str,
        spec: CreateIndexSpec,
    ) -> Result<String, AppError> {
        let mut options = IndexOptions::default();
        options.name = spec.name;
        options.unique = spec.unique;
        options.sparse = spec.sparse;
        let model = IndexModel::builder()
            .keys(json_to_doc(&spec.keys))
            .options(options)
            .build();
        let res = self
            .coll(db, coll)
            .create_index(model)
            .await
            .map_err(|e| db_err(&format!("Create index on '{coll}'"), e))?;
        Ok(res.index_name)
    }

    async fn set_validator(
        &self,
        db: &str,
        coll: &str,
        validator: Option<Value>,
    ) -> Result<(), AppError> {
        let validator_doc = validator.as_ref().map(json_to_doc).unwrap_or_default();
        self.client
            .database(db)
            .run_command(doc! {
                "collMod": coll,
                "validator": validator_doc,
            })
            .await
            .map_err(|e| db_err(&format!("Update validator on '{coll}'"), e))?;
        Ok(())
    }

    async fn create_collection(&self, db: &str, coll: &str) -> Result<(), AppError> {
        self.client
            .database(db)
            .create_collection(coll)
            .await
            .map_err(|e| db_err(&format!("Create collection '{coll}'"), e))
    }

    async fn drop_collection(&self, db: &str, coll: &str) -> Result<(), AppError> {
        self.coll(db, coll)
            .drop()
            .await
            .map_err(|e| db_err(&format!("Drop collection '{coll}'"), e))
    }

    async fn truncate_collection(&self, db: &str, coll: &str) -> Result<u64, AppError> {
        // An empty filter matches every document. `drop` would be faster, but
        // it would also take the indexes and the validator with it — the whole
        // point of truncate is that the collection survives ready to refill.
        let res = self
            .coll(db, coll)
            .delete_many(doc! {})
            .await
            .map_err(|e| db_err(&format!("Empty collection '{coll}'"), e))?;
        Ok(res.deleted_count)
    }

    async fn empty_database(&self, db: &str) -> Result<Vec<String>, AppError> {
        let handle = self.client.database(db);
        let names = handle
            .list_collection_names()
            .await
            .map_err(|e| db_err(&format!("List collections in '{db}'"), e))?;
        // Sequential and fail-fast: a partial result is reported by the error
        // itself naming the collection that refused, so the caller can see how
        // far it got rather than being told the whole thing failed.
        let mut dropped = Vec::with_capacity(names.len());
        for name in names {
            handle
                .collection::<Document>(&name)
                .drop()
                .await
                .map_err(|e| db_err(&format!("Drop collection '{name}'"), e))?;
            dropped.push(name);
        }
        Ok(dropped)
    }

    async fn drop_database(&self, db: &str) -> Result<(), AppError> {
        self.client
            .database(db)
            .drop()
            .await
            .map_err(|e| db_err(&format!("Drop database '{db}'"), e))
    }
}

impl MongoDbConnection {
    /// One conditional write, in `session` when given. `Ok(false)` when its
    /// condition did not hold — nothing matched, or the `_id` was taken.
    async fn cond_write(
        &self,
        w: &MongoCondWrite,
        session: Option<&mut ClientSession>,
    ) -> Result<bool, AppError> {
        let coll = self.coll(&w.db, &w.coll);
        let ctx = format!("Undo in '{}'", w.coll);
        match &w.op {
            MongoCondOp::Insert(doc) => {
                let action = coll.insert_one(json_to_doc(doc));
                let res = match session {
                    Some(s) => action.session(s).await,
                    None => action.await,
                };
                match res {
                    Ok(_) => Ok(true),
                    Err(e) if is_duplicate_key(&e) => Ok(false),
                    Err(e) => Err(db_err(&ctx, e)),
                }
            }
            MongoCondOp::Replace(doc, holds) => {
                let action = coll.replace_one(cond_filter(&w.id, holds), json_to_doc(doc));
                let res = match session {
                    Some(s) => action.session(s).await,
                    None => action.await,
                }
                .map_err(|e| db_err(&ctx, e))?;
                Ok(res.matched_count == 1)
            }
            MongoCondOp::Delete(holds) => {
                let action = coll.delete_one(cond_filter(&w.id, holds));
                let res = match session {
                    Some(s) => action.session(s).await,
                    None => action.await,
                }
                .map_err(|e| db_err(&ctx, e))?;
                Ok(res.deleted_count == 1)
            }
        }
    }
}

/// A write refused for a duplicate `_id` (E11000).
fn is_duplicate_key(e: &mongodb::error::Error) -> bool {
    matches!(e.kind.as_ref(), ErrorKind::Write(WriteFailure::WriteError(w)) if w.code == 11000)
}

/// The filter for a conditional write: this `_id`, and each field holding its
/// value — a held null must BE null (`{f: null}` would also match a missing
/// field), an absent one must not exist.
pub(super) fn cond_filter(id: &Value, holds: &[(String, Option<Value>)]) -> Document {
    let mut f = doc! { "_id": json_to_bson(id) };
    for (field, value) in holds {
        if field == "_id" {
            continue;
        }
        let cond = match value {
            None => Bson::Document(doc! { "$exists": false }),
            Some(Value::Null) => Bson::Document(doc! { "$type": "null" }),
            Some(v) => json_to_bson(v),
        };
        f.insert(field.clone(), cond);
    }
    f
}

#[cfg(test)]
mod cond_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_filter_pins_the_id_and_each_held_field() {
        let id = json!({"$oid": "65a1b2c3d4e5f60718293a4b"});
        let f = cond_filter(
            &id,
            &[
                ("_id".into(), Some(id.clone())),
                ("status".into(), Some(json!("paid"))),
                ("note".into(), Some(Value::Null)),
                ("gone".into(), None),
            ],
        );
        assert!(matches!(f.get("_id"), Some(Bson::ObjectId(_))));
        assert_eq!(f.get_str("status"), Ok("paid"));
        assert_eq!(f.get_document("note").unwrap(), &doc! { "$type": "null" });
        assert_eq!(f.get_document("gone").unwrap(), &doc! { "$exists": false });
        assert_eq!(f.len(), 4, "_id is not repeated");
    }
}
