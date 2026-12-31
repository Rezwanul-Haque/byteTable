//! The gateway on each engine that is not SQL, against the Docker fixtures
//! (`make db-up`). Each test is gated behind the engine's usual
//! `BYTETABLE_TEST_*_URL` and skips without it.
//!
//! Read-only: nothing here changes a fixture.

use super::*;
use crate::engines::cassandra::CassandraConnector;
use crate::engines::dynamo::DynamoConnector;
use crate::engines::elasticsearch::ElasticsearchConnector;
use crate::engines::mongo::MongoConnector;
use crate::engines::redis::RedisConnector;
use crate::engines::typesense::TypesenseConnector;
use crate::features::agent_access::domain::find::FindArgs;
use crate::shared::engine::{DynamoAuth, ElasticAuth, Protocol, TlsMode};

struct OneSecret(Option<String>);

impl SecretStore for OneSecret {
    fn set(&self, _account: &str, _secret: &str) -> Result<(), AppError> {
        Ok(())
    }
    fn get(&self, _account: &str) -> Result<Option<String>, AppError> {
        Ok(self.0.clone())
    }
    fn delete(&self, _account: &str) -> Result<(), AppError> {
        Ok(())
    }
}

struct Live {
    gateway: Gateway,
    settings: Arc<Mutex<Settings>>,
    levels: Arc<FakeLevels>,
    log: Arc<FakeLog>,
}

fn env(name: &str) -> Option<String> {
    let found = std::env::var(name).ok().filter(|v| !v.is_empty());
    if found.is_none() {
        eprintln!("SKIP: {name} not set");
    }
    found
}

/// A gateway over one saved connection, "db", at Read-only.
fn live(engine: Engine, params: ConnectionParams, secret: Option<&str>) -> Live {
    let repository = Arc::new(FakeRepository::default());
    repository
        .save(&SavedConnection {
            id: "db".into(),
            name: "db".into(),
            engine,
            params,
            env: Env::Dev,
            color: None,
            project: None,
            read_only: false,
            created_at: None,
        })
        .unwrap();
    let settings = Arc::new(Mutex::new(Settings::default()));
    settings.lock().unwrap().agent.mcp_on = true;
    let levels = Arc::new(FakeLevels::default());
    levels.set("db", Level::Read).unwrap();
    let log = Arc::new(FakeLog::default());
    let mut registry = ConnectorRegistry::new();
    registry.register(Engine::Cassandra, Arc::new(CassandraConnector));
    registry.register(Engine::Dynamodb, Arc::new(DynamoConnector));
    registry.register(Engine::Elasticsearch, Arc::new(ElasticsearchConnector));
    registry.register(Engine::Mongodb, Arc::new(MongoConnector));
    registry.register(Engine::Redis, Arc::new(RedisConnector));
    registry.register(Engine::Typesense, Arc::new(TypesenseConnector));
    let dir = std::env::temp_dir().join(format!("bt-agent-live-{}", uuid::Uuid::new_v4()));
    let gateway = Gateway::new(
        repository,
        Box::new(FakeSettings(Arc::clone(&settings))),
        Arc::clone(&levels) as Arc<dyn LevelStore>,
        Arc::clone(&log) as Arc<dyn ActivityLog>,
        Arc::new(DirPendingStore::new(dir)),
        registry,
        Arc::new(OneSecret(secret.map(str::to_string))),
    );
    Live {
        gateway,
        settings,
        levels,
        log,
    }
}

impl Live {
    async fn search(&self, query: Option<&str>) -> Value {
        self.gateway
            .search("a", "db", None, query)
            .await
            .expect("search")
    }
    async fn query(&self, sql: &str) -> Reply {
        self.gateway.run_query("a", "db", None, sql, false).await
    }
    async fn find(&self, args: FindArgs) -> Reply {
        self.gateway.find_documents("a", "db", &args).await
    }
    fn cap(&self, rows: u32) {
        self.settings.lock().unwrap().agent.mcp_row_cap = rows;
    }
    fn last(&self) -> ActivityEntry {
        self.log.0.lock().unwrap().last().cloned().unwrap()
    }
}

fn of(collection: &str) -> FindArgs {
    FindArgs {
        collection: collection.into(),
        ..FindArgs::default()
    }
}

fn names(body: &Value, noun: &str) -> Vec<String> {
    body[noun]
        .as_array()
        .unwrap_or_else(|| panic!("no {noun} in {body}"))
        .iter()
        .map(|t| t["name"].as_str().unwrap().to_string())
        .collect()
}

/// No email address reached the agent. The fixtures are full of them.
fn no_email(body: &Value) {
    let text = body.to_string();
    let leaked = regex::Regex::new(r"[A-Za-z0-9._]+@[A-Za-z0-9-]+\.[a-z]{2,}").unwrap();
    assert!(!leaked.is_match(&text), "an address in {text}");
}

#[tokio::test]
async fn cassandra() {
    let Some(url) = env("BYTETABLE_TEST_CASSANDRA_URL") else {
        return;
    };
    let (host, port) = url.split_once(':').expect("host:port");
    let live = live(
        Engine::Cassandra,
        ConnectionParams::Cassandra {
            contact_points: host.into(),
            port: port.parse().unwrap(),
            keyspace: Some("byteshop".into()),
            local_datacenter: None,
            user: None,
            tls_mode: TlsMode::Disable,
        },
        None,
    );
    let body = live.search(Some("email")).await;
    assert!(names(&body, "tables").contains(&"users_by_id".to_string()));

    live.cap(2);
    let body = live.query("SELECT * FROM users_by_id").await.unwrap();
    assert_eq!(body["row_count"], 2);
    assert_eq!(body["truncated"], true);
    assert_eq!(body["masked_columns"], json!(["email"]));
    no_email(&body);
    // The whole row as one JSON text is masked inside.
    let body = live.query("SELECT JSON * FROM users_by_id").await.unwrap();
    no_email(&body);

    for refused in [
        "SELECT * FROM users_by_id WHERE country = 'US' ALLOW FILTERING",
        "SELECT count(*) FROM users_by_id",
        "SELECT * FROM system_auth.roles",
        "DELETE FROM users_by_id WHERE user_id = 1",
        "TRUNCATE users_by_id",
    ] {
        assert!(live.query(refused).await.is_err(), "{refused}");
        assert_eq!(live.last().outcome, Outcome::Refused, "{refused}");
    }
    live.gateway.shutdown().await;
}

#[tokio::test]
async fn dynamodb() {
    let Some(url) = env("BYTETABLE_TEST_DYNAMODB_URL") else {
        return;
    };
    let live = live(
        Engine::Dynamodb,
        ConnectionParams::Dynamodb {
            region: "us-east-1".into(),
            endpoint: Some(url.replace("dynamodb://", "http://")),
            auth: DynamoAuth::Keys {
                access_key_id: "local".into(),
            },
        },
        Some("local"),
    );
    assert!(names(&live.search(None).await, "tables").contains(&"ShopApp".to_string()));
    let body = live.search(Some("shopapp")).await;
    assert!(body["tables"][0]["partition_key"].is_string());

    live.cap(3);
    let body = live.query("SELECT * FROM \"ShopApp\"").await.unwrap();
    assert_eq!(body["row_count"], 3);
    assert_eq!(body["truncated"], true);
    no_email(&body);
    assert!(live
        .query("DELETE FROM \"ShopApp\" WHERE PK = 'x'")
        .await
        .is_err());
    let explain = live
        .gateway
        .run_query("a", "db", None, "SELECT * FROM \"ShopApp\"", true)
        .await;
    assert!(explain.unwrap_err().contains("no query plan"));
}

#[tokio::test]
async fn mongodb() {
    let Some(url) = env("BYTETABLE_TEST_MONGO_URL") else {
        return;
    };
    let live = live(
        Engine::Mongodb,
        ConnectionParams::Mongodb {
            uri: Some(url),
            host: "localhost".into(),
            port: 27017,
            database: Some("byteshop".into()),
            user: None,
            tls_mode: TlsMode::Disable,
        },
        None,
    );
    let body = live.search(Some("users")).await;
    assert!(names(&body, "collections").contains(&"users".to_string()));
    no_email(&body);

    let body = live
        .find(FindArgs {
            limit: Some(2),
            sort: Some(json!({ "_id": -1 })),
            ..of("users")
        })
        .await
        .unwrap();
    assert_eq!(body["count"], 2);
    assert_eq!(body["truncated"], true);
    assert!(body["masked_fields"]
        .as_array()
        .unwrap()
        .contains(&json!("email")));
    no_email(&body);

    let body = live
        .find(FindArgs {
            fields: vec!["name".into()],
            limit: Some(1),
            ..of("users")
        })
        .await
        .unwrap();
    assert!(body["documents"][0].get("email").is_none());

    let code = live
        .find(FindArgs {
            filter: Some(json!({ "$where": "true" })),
            ..of("users")
        })
        .await;
    assert!(code.unwrap_err().contains("$where"));
    let wrong = live.query("SELECT 1").await.unwrap_err();
    assert_eq!(
        wrong,
        "run_query does not work on MongoDB. Use find_documents instead."
    );
}

#[tokio::test]
async fn elasticsearch() {
    let Some(url) = env("BYTETABLE_TEST_ELASTICSEARCH_URL") else {
        return;
    };
    let rest = url.strip_prefix("http://").expect("an http URL");
    let (auth, at) = rest.split_once('@').expect("user:password@host");
    let (user, password) = auth.split_once(':').unwrap();
    let (host, port) = at.trim_end_matches('/').split_once(':').unwrap();
    let live = live(
        Engine::Elasticsearch,
        ConnectionParams::Elasticsearch {
            protocol: Protocol::Http,
            host: host.into(),
            port: port.parse().unwrap(),
            auth: ElasticAuth::Basic { user: user.into() },
            ca_cert: None,
            ssh: None,
        },
        Some(password),
    );
    let listed = names(&live.search(None).await, "indexes");
    assert!(!listed.is_empty() && listed.iter().all(|n| !n.starts_with('.')));
    for name in &listed {
        let body = live
            .find(FindArgs {
                limit: Some(2),
                ..of(name)
            })
            .await
            .unwrap_or_else(|e| panic!("{name}: {e}"));
        assert!(body["count"].as_u64().unwrap() <= 2);
        no_email(&body);
    }
    let body = live
        .find(FindArgs {
            text: Some("a".into()),
            filter: Some(json!({ "match_all": {} })),
            ..of(&listed[0])
        })
        .await;
    assert!(body.is_ok(), "{body:?}");
    for name in ["*", "_all", ".security", ".security-7", "nope"] {
        assert!(live.find(of(name)).await.is_err(), "{name}");
        assert_eq!(live.last().outcome, Outcome::Refused, "{name}");
    }
}

#[tokio::test]
async fn typesense() {
    let Some(url) = env("BYTETABLE_TEST_TYPESENSE_URL") else {
        return;
    };
    let key = std::env::var("BYTETABLE_TEST_TYPESENSE_KEY").unwrap_or("bytetable".into());
    let rest = url.trim_start_matches("http://").trim_end_matches('/');
    let (host, port) = rest.split_once(':').unwrap();
    let live = live(
        Engine::Typesense,
        ConnectionParams::Typesense {
            protocol: Protocol::Http,
            host: host.into(),
            port: port.parse().unwrap(),
            default_collection: None,
            nodes: None,
            ssh: None,
        },
        Some(&key),
    );
    let listed = names(&live.search(None).await, "collections");
    assert!(listed.contains(&"products".to_string()));
    let body = live
        .find(FindArgs {
            limit: Some(3),
            filter: Some(json!("price:>1")),
            sort: Some(json!("price:desc")),
            ..of("products")
        })
        .await
        .unwrap();
    assert_eq!(body["count"], 3);
    // Past one page of 250, when the collection has that many.
    let body = live.find(of("products")).await.unwrap();
    let total = body["total_matching"].as_u64().unwrap();
    assert_eq!(body["count"].as_u64().unwrap(), total.min(500));
    let body = live
        .find(FindArgs {
            text: Some("keyboard".into()),
            fields: vec!["name".into()],
            ..of("products")
        })
        .await
        .unwrap();
    for doc in body["documents"].as_array().unwrap() {
        assert!(doc.as_object().unwrap().keys().all(|k| k == "name"));
    }
    for name in ["../keys", "products/documents/export?"] {
        assert!(live.find(of(name)).await.is_err(), "{name}");
    }
}

#[tokio::test]
async fn redis() {
    let Some(url) = env("BYTETABLE_TEST_REDIS_URL") else {
        return;
    };
    let rest = url.strip_prefix("redis://:").expect("redis://:password@");
    let (password, at) = rest.split_once('@').unwrap();
    let (host, port) = at.split_once(':').unwrap();
    let live = live(
        Engine::Redis,
        ConnectionParams::Redis {
            host: host.into(),
            port: port.parse().unwrap(),
            db_index: 0,
            user: None,
            tls_mode: TlsMode::Disable,
            ssh: None,
        },
        Some(password),
    );
    let body = live.search(None).await;
    no_email(&body);
    let keys = body["keys"].as_array().unwrap().clone();
    assert!(!keys.is_empty());
    let mut read = 0;
    for key in &keys {
        let name = key["key"].as_str().unwrap();
        if name.contains('•') {
            continue;
        }
        let body = live
            .gateway
            .read_key("a", "db", None, name)
            .await
            .unwrap_or_else(|e| panic!("{name}: {e}"));
        assert_eq!(body["type"], key["type"], "{name}");
        no_email(&body);
        read += 1;
    }
    assert!(read > 0);
    let gone = live.gateway.read_key("a", "db", None, "no:such:key").await;
    assert!(gone.is_err());
    let bad = live.gateway.read_key("a", "db", Some("shop"), "x").await;
    assert!(bad.unwrap_err().contains("database number"));

    // Key names are data: Schema only does not show them.
    live.levels.set("db", Level::Schema).unwrap();
    let refused = live.gateway.search("a", "db", None, None).await;
    assert!(refused.unwrap_err().contains("Read-only"));
}

/// No Docker needed: the refusal comes before any connection is opened.
#[tokio::test]
async fn an_engine_not_supported_yet_is_said_so_over_mcp() {
    use crate::features::agent_access::server::{handle_message, Session};
    let live = live(
        Engine::Consul,
        serde_json::from_value(json!({
            "engine": "consul", "scheme": "http", "protocol": "http",
            "host": "127.0.0.1", "port": 1,
        }))
        .expect("consul params"),
        None,
    );
    let mut session = Session::default();
    for (name, arguments) in [
        ("search", json!({ "connection": "db" })),
        (
            "run_query",
            json!({ "connection": "db", "sql": "SELECT 1" }),
        ),
        (
            "find_documents",
            json!({ "connection": "db", "collection": "x", "limit": 1 }),
        ),
        ("read_key", json!({ "connection": "db", "key": "x" })),
    ] {
        let message = json!({
            "jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": { "name": name, "arguments": arguments },
        });
        let reply = handle_message(&live.gateway, &mut session, &message, &mut |_| false)
            .await
            .expect("a reply");
        assert_eq!(reply["result"]["isError"], true);
        let text = reply["result"]["content"][0]["text"].as_str().unwrap();
        assert!(
            text.contains("does not support agent access to Consul yet"),
            "{name}: {text}"
        );
        assert_eq!(live.last().outcome, Outcome::Refused);
    }
    // And up front, before any is tried.
    let body = live.gateway.list_connections("a").await.unwrap();
    assert_eq!(body["connections"], json!([]));
    assert!(body["engines_not_supported_yet"]
        .as_array()
        .unwrap()
        .contains(&json!("Consul")));
}
