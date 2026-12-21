//! An in-memory Consul for tests, here and in the change history slice.

use std::collections::BTreeMap;
use std::sync::Mutex;

use async_trait::async_trait;
use base64::Engine as _;

use crate::shared::engine::{Engine, EngineInfo};
use crate::shared::registry::{RegistryReader, RegistryWriter};

use std::sync::Arc;

use crate::shared::error::AppError;
use crate::shared::registry::{
    AclPolicy, AclToken, AgentInfo, HealthCheck, HttpConsoleRequest, HttpConsoleResponse,
    Intention, KvEntry, KvTxnOp, NodeInfo, RaftPeer, RegistryConnection, ServiceInstance,
    ServiceSummary, SessionInfo, TxnOutcome,
};

/// A Consul key-value store in memory, with real index semantics: every write
/// bumps one index, `cas` compares against a key's `ModifyIndex`, and a
/// transaction applies all of its operations or none.
#[derive(Default)]
pub(crate) struct FakeConsul {
    pub(crate) kv: Mutex<BTreeMap<String, KvEntry>>,
    index: Mutex<u64>,
    /// How many transactions were sent, to check import batching.
    pub(crate) txns: Mutex<Vec<usize>>,
}

impl FakeConsul {
    fn next(&self) -> u64 {
        let mut i = self.index.lock().unwrap();
        *i += 1;
        *i
    }

    pub(crate) fn store(&self, key: &str, bytes: &[u8], flags: u64) {
        let index = self.next();
        let mut kv = self.kv.lock().unwrap();
        let create_index = kv.get(key).map_or(index, |e| e.create_index);
        let (value, binary) = match String::from_utf8(bytes.to_vec()) {
            Ok(s) => (s, false),
            Err(_) => (String::new(), true),
        };
        kv.insert(
            key.to_string(),
            KvEntry {
                key: key.to_string(),
                value,
                binary,
                size: bytes.len() as u64,
                flags,
                create_index,
                modify_index: index,
                lock_index: 0,
                session: None,
                raw: base64::engine::general_purpose::STANDARD.encode(bytes),
            },
        );
    }

    pub(crate) fn index_of(&self, key: &str) -> u64 {
        self.kv
            .lock()
            .unwrap()
            .get(key)
            .map_or(0, |e| e.modify_index)
    }

    pub(crate) fn value_of(&self, key: &str) -> Option<String> {
        self.kv.lock().unwrap().get(key).map(|e| e.value.clone())
    }
}

#[async_trait]
impl RegistryReader for FakeConsul {
    async fn datacenters(&self) -> Result<Vec<String>, AppError> {
        Ok(vec!["dc1".into()])
    }
    async fn kv_keys(&self, _dc: Option<&str>, prefix: &str) -> Result<Vec<String>, AppError> {
        Ok(self
            .kv
            .lock()
            .unwrap()
            .keys()
            .filter(|k| k.starts_with(prefix))
            .cloned()
            .collect())
    }
    async fn kv_get(&self, _dc: Option<&str>, key: &str) -> Result<Option<KvEntry>, AppError> {
        Ok(self.kv.lock().unwrap().get(key).cloned())
    }
    async fn kv_recurse(&self, _dc: Option<&str>, prefix: &str) -> Result<Vec<KvEntry>, AppError> {
        Ok(self
            .kv
            .lock()
            .unwrap()
            .values()
            .filter(|e| e.key.starts_with(prefix))
            .cloned()
            .collect())
    }
    async fn kv_can_write(&self, _dc: Option<&str>, _key: &str) -> Result<bool, AppError> {
        Ok(true)
    }
    async fn services(&self, _dc: Option<&str>) -> Result<Vec<ServiceSummary>, AppError> {
        Ok(Vec::new())
    }
    async fn service_instances(
        &self,
        _dc: Option<&str>,
        _name: &str,
    ) -> Result<Vec<ServiceInstance>, AppError> {
        Ok(Vec::new())
    }
    async fn checks(&self, _dc: Option<&str>) -> Result<Vec<HealthCheck>, AppError> {
        Ok(Vec::new())
    }
    async fn nodes(&self, _dc: Option<&str>) -> Result<Vec<NodeInfo>, AppError> {
        Ok(Vec::new())
    }
    async fn raft_peers(&self, _dc: Option<&str>) -> Result<Vec<RaftPeer>, AppError> {
        Ok(Vec::new())
    }
    async fn intentions(&self, _dc: Option<&str>) -> Result<Vec<Intention>, AppError> {
        Ok(Vec::new())
    }
    async fn sessions(&self, _dc: Option<&str>) -> Result<Vec<SessionInfo>, AppError> {
        Ok(Vec::new())
    }
    async fn acl_tokens(&self, _dc: Option<&str>) -> Result<Vec<AclToken>, AppError> {
        Ok(Vec::new())
    }
    async fn acl_policies(&self, _dc: Option<&str>) -> Result<Vec<AclPolicy>, AppError> {
        Ok(Vec::new())
    }
    async fn acl_policy(&self, _dc: Option<&str>, _id: &str) -> Result<AclPolicy, AppError> {
        Err(AppError::NotFound("policy".into()))
    }
    async fn raw_http(&self, _r: HttpConsoleRequest) -> Result<HttpConsoleResponse, AppError> {
        Err(AppError::Unsupported("not in the fake".into()))
    }
}

#[async_trait]
impl RegistryWriter for FakeConsul {
    async fn kv_put(
        &self,
        _dc: Option<&str>,
        key: &str,
        value: &[u8],
        flags: u64,
        cas: Option<u64>,
    ) -> Result<bool, AppError> {
        if cas.is_some_and(|c| c != self.index_of(key)) {
            return Ok(false);
        }
        self.store(key, value, flags);
        Ok(true)
    }
    async fn kv_delete(
        &self,
        _dc: Option<&str>,
        key: &str,
        cas: Option<u64>,
    ) -> Result<bool, AppError> {
        if cas.is_some_and(|c| c != self.index_of(key)) {
            return Ok(false);
        }
        self.kv.lock().unwrap().remove(key);
        Ok(true)
    }
    async fn kv_delete_tree(&self, _dc: Option<&str>, prefix: &str) -> Result<(), AppError> {
        self.kv
            .lock()
            .unwrap()
            .retain(|k, _| !k.starts_with(prefix));
        Ok(())
    }
    async fn kv_txn(&self, _dc: Option<&str>, ops: &[KvTxnOp]) -> Result<TxnOutcome, AppError> {
        self.txns.lock().unwrap().push(ops.len());
        // Check every operation first: all or none.
        let mut refused = Vec::new();
        for op in ops {
            match op {
                KvTxnOp::Cas { key, index, .. } | KvTxnOp::DeleteCas { key, index } => {
                    if self.index_of(key) != *index {
                        refused.push(format!("index is stale for {key}"));
                    }
                }
                KvTxnOp::Set { .. } | KvTxnOp::Delete { .. } => {}
            }
        }
        if !refused.is_empty() {
            return Ok(TxnOutcome::Refused(refused));
        }
        for op in ops {
            match op {
                KvTxnOp::Set { key, value, flags }
                | KvTxnOp::Cas {
                    key, value, flags, ..
                } => self.store(key, value, *flags),
                KvTxnOp::Delete { key } | KvTxnOp::DeleteCas { key, .. } => {
                    self.kv.lock().unwrap().remove(key);
                }
            }
        }
        Ok(TxnOutcome::Applied)
    }
}

#[async_trait]
impl RegistryConnection for FakeConsul {
    fn engine_info(&self) -> EngineInfo {
        EngineInfo {
            engine: Engine::Consul,
            server_version: "1.20.6".into(),
        }
    }
    fn agent(&self) -> AgentInfo {
        AgentInfo {
            datacenter: "dc1".into(),
            node_name: "n1".into(),
            version: "1.20.6".into(),
            server: true,
            base_url: "http://localhost:8500".into(),
        }
    }
    async fn close(&self) -> Result<(), AppError> {
        Ok(())
    }
}

/// A fresh fake behind the port trait.
pub(crate) fn fake() -> Arc<FakeConsul> {
    Arc::new(FakeConsul::default())
}
