//! Read side of the Consul adapter: maps Consul's PascalCase payloads onto the
//! camelCase DTOs of [`crate::shared::registry`].
//!
//! Every read is tolerant: a field Consul leaves out (older agents, a feature
//! turned off) becomes an empty string or zero rather than a failed view.

use std::collections::BTreeMap;

use async_trait::async_trait;
use base64::Engine as _;
use serde_json::{json, Value};

use crate::shared::error::AppError;
use crate::shared::registry::{
    AclPolicy, AclToken, CheckStatus, HealthCheck, HttpConsoleRequest, HttpConsoleResponse,
    Intention, KvEntry, NodeInfo, RaftPeer, RegistryReader, ServiceInstance, ServiceSummary,
    SessionInfo,
};

use super::http::{encode_key, encode_part, with_query};
use super::ConsulConnection;

fn text(v: &Value, field: &str) -> String {
    v.get(field)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string()
}

fn number(v: &Value, field: &str) -> u64 {
    v.get(field).and_then(Value::as_u64).unwrap_or(0)
}

fn flag(v: &Value, field: &str) -> bool {
    v.get(field).and_then(Value::as_bool).unwrap_or(false)
}

fn strings(v: &Value, field: &str) -> Vec<String> {
    v.get(field)
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

fn list(v: Value) -> Vec<Value> {
    match v {
        Value::Array(items) => items,
        _ => Vec::new(),
    }
}

fn dc_param(dc: Option<&str>) -> (&'static str, Option<String>) {
    ("dc", dc.filter(|d| !d.is_empty()).map(str::to_string))
}

/// One KV entry from Consul's `{Key, Value (base64 or null), Flags, …}`.
pub(super) fn kv_entry(v: &Value) -> KvEntry {
    let raw = text(v, "Value");
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(raw.as_bytes())
        .unwrap_or_default();
    let size = bytes.len() as u64;
    let (value, binary) = match String::from_utf8(bytes) {
        Ok(s) => (s, false),
        Err(_) => (String::new(), true),
    };
    KvEntry {
        key: text(v, "Key"),
        value,
        binary,
        size,
        flags: number(v, "Flags"),
        create_index: number(v, "CreateIndex"),
        modify_index: number(v, "ModifyIndex"),
        lock_index: number(v, "LockIndex"),
        session: v
            .get("Session")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string),
        raw,
    }
}

fn health_check(v: &Value) -> HealthCheck {
    HealthCheck {
        id: text(v, "CheckID"),
        node: text(v, "Node"),
        name: text(v, "Name"),
        status: CheckStatus::parse(&text(v, "Status")),
        output: text(v, "Output").trim().to_string(),
        notes: text(v, "Notes"),
        service_id: text(v, "ServiceID"),
        service_name: text(v, "ServiceName"),
        check_type: text(v, "Type"),
        interval: text(v, "Interval"),
    }
}

/// Serf's member status numbers, as words.
fn member_status(code: u64) -> &'static str {
    match code {
        1 => "alive",
        2 => "leaving",
        3 => "left",
        4 => "failed",
        _ => "unknown",
    }
}

#[async_trait]
impl RegistryReader for ConsulConnection {
    async fn datacenters(&self) -> Result<Vec<String>, AppError> {
        let v = self
            .http
            .get_json("/v1/catalog/datacenters", "list datacenters")
            .await?;
        Ok(list(v)
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_string)
            .collect())
    }

    async fn kv_keys(&self, dc: Option<&str>, prefix: &str) -> Result<Vec<String>, AppError> {
        let path = with_query(
            &format!("/v1/kv/{}", encode_key(prefix)),
            &[("keys", Some(String::new())), dc_param(dc)],
        );
        let found = self.http.get_if_found(&path, "read keys").await?;
        Ok(found
            .map(list)
            .unwrap_or_default()
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_string)
            .collect())
    }

    async fn kv_get(&self, dc: Option<&str>, key: &str) -> Result<Option<KvEntry>, AppError> {
        let path = with_query(&format!("/v1/kv/{}", encode_key(key)), &[dc_param(dc)]);
        let found = self.http.get_if_found(&path, "read this key").await?;
        Ok(found.map(list).and_then(|l| l.first().map(kv_entry)))
    }

    async fn kv_recurse(&self, dc: Option<&str>, prefix: &str) -> Result<Vec<KvEntry>, AppError> {
        let path = with_query(
            &format!("/v1/kv/{}", encode_key(prefix)),
            &[("recurse", Some(String::new())), dc_param(dc)],
        );
        let found = self.http.get_if_found(&path, "read keys").await?;
        Ok(found
            .map(list)
            .unwrap_or_default()
            .iter()
            .map(kv_entry)
            .collect())
    }

    async fn kv_can_write(&self, dc: Option<&str>, key: &str) -> Result<bool, AppError> {
        // The endpoint Consul's own UI asks. It is internal, so every way it
        // can fail to answer (ACLs off, an older agent, a refusal) means "not
        // known" — and then the write itself is the test.
        let path = with_query("/v1/internal/acl/authorize", &[dc_param(dc)]);
        let body = json!([{ "Resource": "key", "Access": "write", "Segment": key }]).to_string();
        let response = self
            .http
            .raw("POST", &path, Some(body.into_bytes()))
            .await?;
        if !response.is_success() {
            return Ok(true);
        }
        let allowed = serde_json::from_str::<Value>(&response.body)
            .ok()
            .and_then(|v| {
                v.get(0)
                    .and_then(|r| r.get("Allow"))
                    .and_then(Value::as_bool)
            });
        Ok(allowed.unwrap_or(true))
    }

    async fn services(&self, dc: Option<&str>) -> Result<Vec<ServiceSummary>, AppError> {
        let path = with_query("/v1/catalog/services", &[dc_param(dc)]);
        let v = self.http.get_json(&path, "read services").await?;
        let mut out: Vec<ServiceSummary> = v
            .as_object()
            .map(|m| {
                m.iter()
                    .map(|(name, tags)| ServiceSummary {
                        name: name.clone(),
                        tags: tags
                            .as_array()
                            .map(|a| {
                                a.iter()
                                    .filter_map(Value::as_str)
                                    .map(str::to_string)
                                    .collect()
                            })
                            .unwrap_or_default(),
                    })
                    .collect()
            })
            .unwrap_or_default();
        out.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(out)
    }

    async fn service_instances(
        &self,
        dc: Option<&str>,
        name: &str,
    ) -> Result<Vec<ServiceInstance>, AppError> {
        let path = with_query(
            &format!("/v1/health/service/{}", encode_part(name)),
            &[dc_param(dc)],
        );
        let v = self.http.get_json(&path, "read this service").await?;
        Ok(list(v)
            .iter()
            .map(|row| {
                let node = row.get("Node").cloned().unwrap_or(Value::Null);
                let svc = row.get("Service").cloned().unwrap_or(Value::Null);
                let checks: Vec<HealthCheck> = row
                    .get("Checks")
                    .and_then(Value::as_array)
                    .map(|a| a.iter().map(health_check).collect())
                    .unwrap_or_default();
                let own = text(&svc, "Address");
                ServiceInstance {
                    id: text(&svc, "ID"),
                    service: text(&svc, "Service"),
                    node: text(&node, "Node"),
                    address: if own.is_empty() {
                        text(&node, "Address")
                    } else {
                        own
                    },
                    port: u16::try_from(number(&svc, "Port")).unwrap_or(0),
                    tags: strings(&svc, "Tags"),
                    status: checks
                        .iter()
                        .fold(CheckStatus::Passing, |a, c| a.worst(c.status)),
                    kind: text(&svc, "Kind"),
                    checks,
                }
            })
            .collect())
    }

    async fn checks(&self, dc: Option<&str>) -> Result<Vec<HealthCheck>, AppError> {
        let path = with_query("/v1/health/state/any", &[dc_param(dc)]);
        let v = self.http.get_json(&path, "read health checks").await?;
        Ok(list(v).iter().map(health_check).collect())
    }

    async fn nodes(&self, dc: Option<&str>) -> Result<Vec<NodeInfo>, AppError> {
        let path = with_query("/v1/catalog/nodes", &[dc_param(dc)]);
        let v = self.http.get_json(&path, "read nodes").await?;

        // The gossip members are the agent's own LAN pool, so they describe
        // only the agent's datacenter. Reading them needs `agent:read`, which a
        // key-only token lacks: their absence is normal.
        let local = dc.is_none_or(|d| d.is_empty() || d == self.agent.datacenter);
        let members: BTreeMap<String, Value> = if local {
            self.http
                .get_optional("/v1/agent/members")
                .await?
                .map(list)
                .unwrap_or_default()
                .into_iter()
                .map(|m| (text(&m, "Name"), m))
                .collect()
        } else {
            BTreeMap::new()
        };

        Ok(list(v)
            .iter()
            .map(|n| {
                let name = text(n, "Node");
                let member = members.get(&name);
                let tags = member.and_then(|m| m.get("Tags"));
                NodeInfo {
                    id: text(n, "ID"),
                    address: text(n, "Address"),
                    datacenter: text(n, "Datacenter"),
                    meta: n
                        .get("Meta")
                        .and_then(Value::as_object)
                        .map(|m| {
                            m.iter()
                                .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string())))
                                .collect()
                        })
                        .unwrap_or_default(),
                    member_status: member.map(|m| member_status(number(m, "Status")).to_string()),
                    role: tags.map(|t| {
                        if text(t, "role") == "consul" {
                            "server".to_string()
                        } else {
                            "client".to_string()
                        }
                    }),
                    version: tags
                        .map(|t| text(t, "build"))
                        .map(|b| b.split(':').next().unwrap_or_default().to_string())
                        .filter(|b| !b.is_empty()),
                    name,
                }
            })
            .collect())
    }

    async fn raft_peers(&self, dc: Option<&str>) -> Result<Vec<RaftPeer>, AppError> {
        let path = with_query("/v1/operator/raft/configuration", &[dc_param(dc)]);
        let v = self.http.get_json(&path, "read the Raft peers").await?;
        Ok(v.get("Servers")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .map(|s| RaftPeer {
                        node: text(s, "Node"),
                        address: text(s, "Address"),
                        leader: flag(s, "Leader"),
                        voter: flag(s, "Voter"),
                    })
                    .collect()
            })
            .unwrap_or_default())
    }

    async fn intentions(&self, dc: Option<&str>) -> Result<Vec<Intention>, AppError> {
        let path = with_query("/v1/connect/intentions", &[dc_param(dc)]);
        let v = self.http.get_json(&path, "read intentions").await?;
        Ok(list(v)
            .iter()
            .map(|i| Intention {
                source: text(i, "SourceName"),
                destination: text(i, "DestinationName"),
                action: Some(text(i, "Action")).filter(|a| !a.is_empty()),
                precedence: number(i, "Precedence"),
                description: text(i, "Description"),
            })
            .collect())
    }

    async fn sessions(&self, dc: Option<&str>) -> Result<Vec<SessionInfo>, AppError> {
        let path = with_query("/v1/session/list", &[dc_param(dc)]);
        let v = self.http.get_json(&path, "read sessions").await?;
        Ok(list(v)
            .iter()
            .map(|s| {
                // Newer agents split checks into node and service checks;
                // older ones send one `Checks` list.
                let mut checks = strings(s, "NodeChecks");
                if let Some(svc) = s.get("ServiceChecks").and_then(Value::as_array) {
                    checks.extend(svc.iter().map(|c| text(c, "ID")).filter(|c| !c.is_empty()));
                }
                if checks.is_empty() {
                    checks = strings(s, "Checks");
                }
                SessionInfo {
                    id: text(s, "ID"),
                    name: text(s, "Name"),
                    node: text(s, "Node"),
                    ttl: text(s, "TTL"),
                    behavior: text(s, "Behavior"),
                    checks,
                }
            })
            .collect())
    }

    async fn acl_tokens(&self, dc: Option<&str>) -> Result<Vec<AclToken>, AppError> {
        let path = with_query("/v1/acl/tokens", &[dc_param(dc)]);
        let v = self.http.get_json(&path, "read ACL tokens").await?;
        // Field by field on purpose: Consul includes `SecretID` for a caller
        // allowed to see it, and it must not reach the renderer.
        Ok(list(v)
            .iter()
            .map(|t| AclToken {
                accessor_id: text(t, "AccessorID"),
                description: text(t, "Description"),
                policies: t
                    .get("Policies")
                    .and_then(Value::as_array)
                    .map(|a| a.iter().map(|p| text(p, "Name")).collect())
                    .unwrap_or_default(),
                local: flag(t, "Local"),
                create_time: text(t, "CreateTime"),
            })
            .collect())
    }

    async fn acl_policies(&self, dc: Option<&str>) -> Result<Vec<AclPolicy>, AppError> {
        let path = with_query("/v1/acl/policies", &[dc_param(dc)]);
        let v = self.http.get_json(&path, "read ACL policies").await?;
        Ok(list(v)
            .iter()
            .map(|p| AclPolicy {
                id: text(p, "ID"),
                name: text(p, "Name"),
                description: text(p, "Description"),
                rules: None,
            })
            .collect())
    }

    async fn acl_policy(&self, dc: Option<&str>, id: &str) -> Result<AclPolicy, AppError> {
        let path = with_query(
            &format!("/v1/acl/policy/{}", encode_part(id)),
            &[dc_param(dc)],
        );
        let p = self.http.get_json(&path, "read this ACL policy").await?;
        Ok(AclPolicy {
            id: text(&p, "ID"),
            name: text(&p, "Name"),
            description: text(&p, "Description"),
            rules: Some(text(&p, "Rules")),
        })
    }

    async fn raw_http(&self, request: HttpConsoleRequest) -> Result<HttpConsoleResponse, AppError> {
        let path = if request.path.starts_with('/') {
            request.path.clone()
        } else {
            format!("/{}", request.path)
        };
        let response = self
            .http
            .raw(
                &request.method.trim().to_ascii_uppercase(),
                &path,
                request.body.map(String::into_bytes),
            )
            .await?;
        let body = serde_json::from_str::<Value>(&response.body)
            .unwrap_or_else(|_| Value::String(response.body.trim().to_string()));
        Ok(HttpConsoleResponse {
            status: response.status,
            body,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_text_value_is_decoded() {
        let e = kv_entry(&json!({
            "Key": "app/a", "Value": "aGVsbG8=", "Flags": 7,
            "CreateIndex": 18, "ModifyIndex": 21, "LockIndex": 1, "Session": "abc"
        }));
        assert_eq!(e.value, "hello");
        assert!(!e.binary);
        assert_eq!(e.size, 5);
        assert_eq!((e.flags, e.create_index, e.modify_index), (7, 18, 21));
        assert_eq!(e.session.as_deref(), Some("abc"));
        assert_eq!(e.raw, "aGVsbG8=");
    }

    #[test]
    fn a_null_value_is_an_empty_one() {
        let e = kv_entry(&json!({ "Key": "app/dir/", "Value": null }));
        assert_eq!(e.value, "");
        assert!(!e.binary);
        assert_eq!(e.size, 0);
        assert!(e.session.is_none());
    }

    #[test]
    fn bytes_that_are_not_text_are_marked_binary_and_keep_their_raw_form() {
        // 0xFF 0xFE is not UTF-8.
        let e = kv_entry(&json!({ "Key": "bin", "Value": "//4=" }));
        assert!(e.binary);
        assert_eq!(e.value, "");
        assert_eq!(e.size, 2);
        assert_eq!(e.raw, "//4=");
    }

    #[test]
    fn a_check_is_read_with_its_output_trimmed() {
        let c = health_check(&json!({
            "Node": "n1", "CheckID": "service:web", "Name": "web alive",
            "Status": "warning", "Output": "slow\n", "ServiceID": "web-1",
            "ServiceName": "web", "Type": "http", "Interval": "10s"
        }));
        assert_eq!(c.status, CheckStatus::Warning);
        assert_eq!(c.output, "slow");
        assert_eq!(c.check_type, "http");
    }

    #[test]
    fn member_status_codes_read_as_words() {
        assert_eq!(member_status(1), "alive");
        assert_eq!(member_status(4), "failed");
        assert_eq!(member_status(9), "unknown");
    }
}
