//! Write side of the Consul adapter: the key-value store only.

use async_trait::async_trait;
use base64::Engine as _;
use serde_json::{json, Value};

use crate::shared::error::AppError;
use crate::shared::registry::{KvTxnOp, RegistryWriter, TxnOutcome, TXN_LIMIT};

use super::error::map_status;
use super::http::{encode_key, with_query};
use super::ConsulConnection;

fn dc_param(dc: Option<&str>) -> (&'static str, Option<String>) {
    ("dc", dc.filter(|d| !d.is_empty()).map(str::to_string))
}

fn b64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

/// One operation as `PUT /v1/txn` reads it.
pub(super) fn txn_op(op: &KvTxnOp) -> Value {
    let kv = match op {
        KvTxnOp::Set { key, value, flags } => {
            json!({ "Verb": "set", "Key": key, "Value": b64(value), "Flags": flags })
        }
        KvTxnOp::Cas {
            key,
            value,
            flags,
            index,
        } => json!({
            "Verb": "cas", "Key": key, "Value": b64(value), "Flags": flags, "Index": index
        }),
        KvTxnOp::Delete { key } => json!({ "Verb": "delete", "Key": key }),
        KvTxnOp::DeleteCas { key, index } => {
            json!({ "Verb": "delete-cas", "Key": key, "Index": index })
        }
    };
    json!({ "KV": kv })
}

#[async_trait]
impl RegistryWriter for ConsulConnection {
    async fn kv_put(
        &self,
        dc: Option<&str>,
        key: &str,
        value: &[u8],
        flags: u64,
        cas: Option<u64>,
    ) -> Result<bool, AppError> {
        let path = with_query(
            &format!("/v1/kv/{}", encode_key(key)),
            &[
                ("flags", Some(flags.to_string()).filter(|_| flags != 0)),
                ("cas", cas.map(|c| c.to_string())),
                dc_param(dc),
            ],
        );
        self.http
            .write_flag("PUT", &path, Some(value.to_vec()), "write this key")
            .await
    }

    async fn kv_delete(
        &self,
        dc: Option<&str>,
        key: &str,
        cas: Option<u64>,
    ) -> Result<bool, AppError> {
        let path = with_query(
            &format!("/v1/kv/{}", encode_key(key)),
            &[("cas", cas.map(|c| c.to_string())), dc_param(dc)],
        );
        self.http
            .write_flag("DELETE", &path, None, "delete this key")
            .await
    }

    async fn kv_delete_tree(&self, dc: Option<&str>, prefix: &str) -> Result<(), AppError> {
        let path = with_query(
            &format!("/v1/kv/{}", encode_key(prefix)),
            &[("recurse", Some(String::new())), dc_param(dc)],
        );
        self.http
            .write_flag("DELETE", &path, None, "delete this folder")
            .await
            .map(|_| ())
    }

    async fn kv_txn(&self, dc: Option<&str>, ops: &[KvTxnOp]) -> Result<TxnOutcome, AppError> {
        if ops.is_empty() {
            return Ok(TxnOutcome::Applied);
        }
        if ops.len() > TXN_LIMIT {
            return Err(AppError::Invalid(format!(
                "a Consul transaction takes at most {TXN_LIMIT} operations, not {}",
                ops.len()
            )));
        }
        let path = with_query("/v1/txn", &[dc_param(dc)]);
        let body = Value::Array(ops.iter().map(txn_op).collect()).to_string();
        let response = self.http.raw("PUT", &path, Some(body.into_bytes())).await?;
        if response.is_success() {
            return Ok(TxnOutcome::Applied);
        }
        // 409: Consul rolled the transaction back and says why, per operation.
        if response.status == 409 {
            let reasons = serde_json::from_str::<Value>(&response.body)
                .ok()
                .and_then(|v| v.get("Errors").and_then(Value::as_array).cloned())
                .unwrap_or_default()
                .iter()
                .filter_map(|e| e.get("What").and_then(Value::as_str))
                .map(str::to_string)
                .collect();
            return Ok(TxnOutcome::Refused(reasons));
        }
        Err(map_status(
            response.status,
            "/v1/txn",
            &response.body,
            "write these keys",
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_set_carries_its_value_as_base64() {
        let op = txn_op(&KvTxnOp::Set {
            key: "app/a".into(),
            value: b"hello".to_vec(),
            flags: 3,
        });
        assert_eq!(
            op,
            json!({ "KV": { "Verb": "set", "Key": "app/a", "Value": "aGVsbG8=", "Flags": 3 } })
        );
    }

    #[test]
    fn a_checked_write_and_a_checked_delete_carry_the_index() {
        let cas = txn_op(&KvTxnOp::Cas {
            key: "b".into(),
            value: vec![],
            flags: 0,
            index: 0,
        });
        assert_eq!(cas["KV"]["Verb"], "cas");
        assert_eq!(cas["KV"]["Index"], 0);
        let del = txn_op(&KvTxnOp::DeleteCas {
            key: "a".into(),
            index: 42,
        });
        assert_eq!(
            del,
            json!({ "KV": { "Verb": "delete-cas", "Key": "a", "Index": 42 } })
        );
    }
}
