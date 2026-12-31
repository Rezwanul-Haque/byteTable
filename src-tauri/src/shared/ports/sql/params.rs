// Connection-param + engine-tag types (the stored, secret-free connection
// shapes and their custom engine-tagged (de)serialisation).

use serde::{Deserialize, Serialize};

/// Database engines ByteTable supports. Lowercase on the wire, matching the
/// renderer's `Engine` type in `src/shared/types.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Engine {
    Sqlite,
    Mysql,
    Postgres,
    /// Microsoft SQL Server (M21) — a **fourth relational engine** (T-SQL
    /// dialect). It implements the same SQL [`EngineConnection`] surface as
    /// SQLite/MySQL/Postgres and flows through the relational workspace; only
    /// the dialect differs (bracket-quoted identifiers, `OFFSET…FETCH` paging,
    /// `IDENTITY`, `sys.*` catalog, `dbo` default schema, indexed views for
    /// materialized views, `sqlcmd` terminal). Backed by the `tiberius` TDS
    /// driver in [`crate::engines::mssql`].
    Mssql,
    /// Redis (M13) — a key-value store, NOT relational. It does not implement
    /// the SQL [`EngineConnection`] surface; instead it implements the separate
    /// key-value port family in [`crate::shared::keyvalue`]. See the
    /// [`OpenConnection`] kind seam for how the manager keeps the two apart.
    Redis,
    /// DynamoDB (M17) — a NoSQL key/value + single-table-design store, NOT
    /// relational and NOT the Redis keyspace. It implements its own document
    /// port family in [`crate::shared::document`]; the [`OpenConnection`] kind
    /// seam keeps SQL / key-value / document connections apart.
    Dynamodb,
    /// MongoDB (M18) — a document database (databases → collections → BSON
    /// documents, an aggregation pipeline). NOT relational, NOT the Redis
    /// keyspace, and distinct from DynamoDB's single-table document model. It
    /// implements its own MongoDB port family in [`crate::shared::mongo`]; the
    /// [`OpenConnection`] kind seam keeps it apart from every other family.
    Mongodb,
    /// Cassandra (M19) — a wide-column store (cluster → keyspaces → tables with
    /// partition/clustering keys, denormalized `*_by_*` query tables, CQL). NOT
    /// relational and distinct from every NoSQL family above: CQL's
    /// partition-key / clustering / `ALLOW FILTERING` semantics warrant their own
    /// port family in [`crate::shared::widecolumn`]; the [`OpenConnection`] kind
    /// seam keeps it apart from SQL / key-value / document / MongoDB.
    Cassandra,
    /// ClickHouse (M25) — a columnar OLAP store. SQL, but NOT OLTP: no
    /// transactions, no foreign keys, no per-row primary key. Tables use a table
    /// ENGINE (MergeTree family) with an `ORDER BY` sort key (the sparse primary
    /// index) and an optional `PARTITION BY`. Despite that it is relational
    /// enough to implement the same SQL [`EngineConnection`] surface as
    /// SQLite/MySQL/Postgres/SQL Server and flow through the relational
    /// workspace; only the dialect differs (backtick-free identifier quoting,
    /// `system.*` catalog, ENGINE + ORDER BY DDL, `ALTER TABLE … UPDATE/DELETE`
    /// mutations, `clickhouse-client` terminal). Reached over HTTP (8123) by the
    /// `clickhouse` crate in [`crate::engines::clickhouse`].
    Clickhouse,
    /// Typesense (M30) — a **search engine**, not a table store. Collections
    /// replace databases, documents are JSON, and every read is a search call
    /// over an HTTP API (default 8108): no SQL, no transactions, no row cursor,
    /// no user/password (a single API key travels as `X-TYPESENSE-API-KEY`). It
    /// implements its own search port family in [`crate::shared::search`]; the
    /// [`OpenConnection`] kind seam keeps it apart from SQL / key-value /
    /// document / MongoDB / wide-column. Reached with `reqwest` — the same
    /// pure-Rust HTTP transport the ClickHouse adapter uses — in
    /// [`crate::engines::typesense`].
    Typesense,
    /// Consul — a key-value store beside a service catalog (services, nodes,
    /// health checks, intentions, sessions, ACL), reached over an HTTP API
    /// (default 8500). No SQL, no user/password: an optional ACL token travels
    /// as `X-Consul-Token`. It implements its own port family in
    /// [`crate::shared::registry`]; the [`OpenConnection`] kind seam keeps it
    /// apart from every other family. Reached with `reqwest` in
    /// [`crate::engines::consul`].
    Consul,
    /// MinIO — object storage: buckets of files, each under a key, reached over
    /// the S3 API (default 9000). No tables, no SQL, no user/password: an access
    /// key and a secret key sign each request. The same adapter serves any
    /// S3-compatible store. It implements its own port family in
    /// [`crate::shared::object_store`]; the [`OpenConnection`] kind seam keeps it
    /// apart from every other family. Opened by
    /// [`crate::engines::minio`] on the S3 adapter.
    Minio,
    /// Amazon S3 — object storage in AWS regions. The same port family as MinIO,
    /// with the adapter and the connector in [`crate::engines::s3`].
    S3,
    /// Cloudflare R2 — object storage over the S3 API, without versions, tags or
    /// bucket policies. The same port family as MinIO, opened by
    /// [`crate::engines::r2`] on the S3 adapter.
    R2,
    /// Elasticsearch — indices, data streams and aliases holding JSON documents,
    /// reached over a REST API (default 9200). No SQL and no database: an API
    /// key, a user and password, or nothing. It implements its own port family
    /// in [`crate::shared::index_store`]; the [`OpenConnection`] kind seam keeps
    /// it apart from every other family. Reached with `reqwest` in
    /// [`crate::engines::elasticsearch`].
    Elasticsearch,
}

impl Engine {
    /// Human display name for error messages and UI copy.
    pub fn display_name(self) -> &'static str {
        match self {
            Self::Sqlite => "SQLite",
            Self::Mysql => "MySQL",
            Self::Postgres => "PostgreSQL",
            Self::Mssql => "SQL Server",
            Self::Redis => "Redis",
            Self::Dynamodb => "DynamoDB",
            Self::Mongodb => "MongoDB",
            Self::Cassandra => "Cassandra",
            Self::Clickhouse => "ClickHouse",
            Self::Typesense => "Typesense",
            Self::Consul => "Consul",
            Self::Minio => "MinIO",
            Self::S3 => "Amazon S3",
            Self::R2 => "Cloudflare R2",
            Self::Elasticsearch => "Elasticsearch",
        }
    }
}

/// The URL scheme a Typesense node is reached over (M30 Task 5b).
///
/// Typesense has no libpq-style TLS negotiation, so the granular [`TlsMode`]
/// vocabulary (`prefer` / `require` / `verify-full`) is meaningless for it: the
/// API is plain HTTP and the only real choice is whether the URL is `http://`
/// or `https://`. The connect form renders this as a two-option segmented
/// control rather than the TLS-mode dropdown.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Protocol {
    /// Plain HTTP — the default for a local / tunnelled node.
    #[default]
    Http,
    /// HTTPS, validating the certificate chain (rustls).
    Https,
}

impl Protocol {
    /// The URL scheme token (`"http"` / `"https"`).
    pub fn as_scheme(self) -> &'static str {
        match self {
            Self::Http => "http",
            Self::Https => "https",
        }
    }
}

/// The granular TLS mode for a server connection (M12 Task 3). Mirrors the
/// renderer's connect-modal dropdown (`disable` / `prefer` / `require` /
/// `verify-ca` / `verify-full`) and is threaded all the way to the sqlx
/// adapters' `ssl_mode_from_token`, replacing the M12-Task-1/2 `tls: bool`.
///
/// Lowercase-with-dashes on the wire (matching the modal's option values and
/// libpq's `sslmode` vocabulary). [`Default`] is `Prefer` — opportunistic TLS,
/// libpq's own default, and the safe choice when migrating an old saved
/// connection whose `tls: true` boolean carried no finer intent.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum TlsMode {
    /// No TLS — plaintext only.
    Disable,
    /// Use TLS if the server offers it, else plaintext (libpq default).
    #[default]
    Prefer,
    /// Require TLS, but do not verify the server certificate.
    Require,
    /// Require TLS and verify the certificate chain (not the hostname).
    VerifyCa,
    /// Require TLS and verify both the chain and the hostname.
    VerifyFull,
}

impl TlsMode {
    /// The wire/CLI token for this mode — the exact string the adapters'
    /// `ssl_mode_from_token` accepts and the renderer's `<select>` emits.
    pub fn as_token(self) -> &'static str {
        match self {
            Self::Disable => "disable",
            Self::Prefer => "prefer",
            Self::Require => "require",
            Self::VerifyCa => "verify-ca",
            Self::VerifyFull => "verify-full",
        }
    }
}

/// How to authenticate to an SSH bastion when tunnelling (M12 Task 3).
///
/// Security: the variants carry NO secret material. The private-key
/// *passphrase* and the SSH *password* are secrets and live in the OS keychain
/// (account `{connection_id}:ssh`), never on the wire or on disk — exactly like
/// the database password. The key *path* and the choice of method are not
/// secret, so they live here.
///
/// Tagged with `method` (lowercase) on the wire:
/// `{ "method": "key", "keyPath": "~/.ssh/id_ed25519" }`,
/// `{ "method": "password" }`, `{ "method": "agent" }`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "method",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
pub enum SshAuth {
    /// A private key on disk. The optional passphrase is a keychain secret.
    Key { key_path: String },
    /// Password auth — the password is a keychain secret.
    Password,
    /// Delegate to the local ssh-agent (no secret stored by ByteTable).
    Agent,
}

impl SshAuth {
    /// Which auth method this is, for friendly messages.
    pub fn method_name(&self) -> &'static str {
        match self {
            Self::Key { .. } => "private key",
            Self::Password => "password",
            Self::Agent => "ssh-agent",
        }
    }
}

/// An SSH tunnel ("jump host" / bastion) a server connection is reached
/// through (M12 Task 3). When present on a server [`ConnectionParams`], the
/// connector opens a local-forward tunnel to the bastion FIRST and points the
/// driver at the local tunnel endpoint instead of the real `host`/`port`.
///
/// Security: no secrets here — see [`SshAuth`]. The bastion host/port/user and
/// the auth *method* are non-secret connection metadata stored in the JSON
/// registry; the SSH password / key passphrase go to the keychain.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshConfig {
    pub host: String,
    pub port: u16,
    pub user: String,
    pub auth: SshAuth,
}

/// How to authenticate to AWS DynamoDB (M17). Tagged with `mode` (lowercase)
/// on the wire, mirroring the connect modal's credential picker:
/// `{ "mode": "profile", "profile": "default" }` or
/// `{ "mode": "keys", "accessKeyId": "AKIA…" }`.
///
/// Security: the `Keys` variant carries only the NON-secret access-key id. The
/// secret access key is a secret and lives in the OS keychain (account `{id}`),
/// threaded transiently exactly like a database password — never here, never in
/// the JSON registry. `Profile` resolves credentials from `~/.aws/credentials`
/// at connect time; nothing secret is stored by ByteTable.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "mode",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
pub enum DynamoAuth {
    /// A named profile from the shared AWS credentials file.
    Profile { profile: String },
    /// Static access keys — the secret access key is a keychain secret.
    Keys { access_key_id: String },
}

/// Everything needed to reach a database, per engine.
///
/// Internally tagged with `engine` (lowercase) so the wire shape is
/// `{ "engine": "sqlite", "path": "…" }` — the tag doubles as the engine
/// discriminant the renderer already uses.
///
/// Security: server variants intentionally have NO password field, and the
/// [`SshConfig`] they may carry holds no SSH secret either. Both the database
/// password and the SSH password/passphrase live in the OS keychain (M12 Task
/// 3), keyed by the saved-connection id; only non-secret metadata is stored
/// here and in the JSON registry.
///
/// # TLS wire shape + old-bool migration (M12 Task 3)
///
/// Server variants carry a granular [`TlsMode`] (`tlsMode` on the wire). The
/// custom [`Deserialize`] also accepts the M12-Task-1/2 `tls: bool` shape for
/// connections saved before this task: `true` → [`TlsMode::Prefer`], `false`
/// → [`TlsMode::Disable`]. New saves always emit `tlsMode`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "engine",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
pub enum ConnectionParams {
    /// A SQLite database file on disk. No secrets, no TLS, no tunnel.
    Sqlite { path: String },
    /// A MySQL server (M12). Password + SSH secrets live in the keychain.
    /// `database` and `user` are optional: omitted, the driver connects with no
    /// default schema / the server's default user (passwordless/socket auth).
    Mysql {
        host: String,
        port: u16,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        database: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        user: Option<String>,
        tls_mode: TlsMode,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ssh: Option<SshConfig>,
    },
    /// A PostgreSQL server (M12). Password + SSH secrets live in the keychain.
    /// `database` and `user` are optional: omitted, libpq defaults the database
    /// to the user name and the user to the OS role.
    Postgres {
        host: String,
        port: u16,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        database: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        user: Option<String>,
        tls_mode: TlsMode,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ssh: Option<SshConfig>,
    },
    /// A Microsoft SQL Server (M21). Same relational shape as MySQL/Postgres —
    /// password + SSH secrets live in the OS keychain, never here. `database`
    /// and `user` are optional: omitted, the driver connects to the login's
    /// default database with the server's default user. Default port 1433.
    Mssql {
        host: String,
        port: u16,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        database: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        user: Option<String>,
        tls_mode: TlsMode,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ssh: Option<SshConfig>,
    },
    /// A Redis server (M13). Like the SQL server engines, the password and any
    /// SSH secret live in the OS keychain — never here. Redis has no relational
    /// "database" name; instead it has 16 numbered logical databases (db0–db15),
    /// so this variant carries a `db_index` (the default/initial db) rather than
    /// a `database`. The ACL `user` is optional — `None` means the Redis
    /// `default` user (the common single-password setup). `db_index` defaults to
    /// 0 and `port` to 6379 on the wire (see the custom [`Deserialize`]).
    Redis {
        host: String,
        port: u16,
        /// The initial logical database (0–15). Default 0. The renderer can
        /// switch dbs per-operation via the key-value commands.
        db_index: u8,
        /// The ACL username, when the server uses a named user. `None` → the
        /// Redis `default` user.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        user: Option<String>,
        tls_mode: TlsMode,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ssh: Option<SshConfig>,
    },
    /// AWS DynamoDB (M17) — a NoSQL document store. No relational `database`,
    /// no SSH tunnel, no TLS knob (the AWS SDK manages HTTPS). Carries the AWS
    /// `region`, an optional custom `endpoint` (set for DynamoDB Local /
    /// LocalStack; `None` = real AWS), and the credential mode ([`DynamoAuth`]).
    /// The secret access key (for `Keys` auth) lives in the OS keychain.
    Dynamodb {
        region: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        endpoint: Option<String>,
        auth: DynamoAuth,
    },
    /// MongoDB (M18) — a document database. Two connect shapes (the modal's
    /// Host/port ⇄ Connection string toggle): when `uri` is `Some` it is a full
    /// `mongodb://` / `mongodb+srv://` (Atlas SRV) connection string and the
    /// host/port/database/user fields are ignored; otherwise the connector
    /// assembles a URI from `host`/`port`/`database`/`user`/`tls_mode`. The
    /// password (either mode) lives in the OS keychain, never here.
    Mongodb {
        /// A full `mongodb://` / `mongodb+srv://` URI (connection-string mode).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        uri: Option<String>,
        host: String,
        port: u16,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        database: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        user: Option<String>,
        tls_mode: TlsMode,
    },
    /// Cassandra (M19) — a wide-column store reached over the native (CQL)
    /// protocol. `contact_points` is the host (or comma-separated list of hosts)
    /// the driver connects to and discovers the rest of the ring from; `port` is
    /// the native-protocol port (default 9042). `keyspace` (optional) is the
    /// initial keyspace; `local_datacenter` (optional, e.g. `dc1`) enables
    /// token-aware, DC-local routing. `user` is the optional auth username; the
    /// password (PasswordAuthenticator) lives in the OS keychain, never here. No
    /// SSH tunnel (mirrors DynamoDB / MongoDB).
    Cassandra {
        contact_points: String,
        port: u16,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        keyspace: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        local_datacenter: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        user: Option<String>,
        tls_mode: TlsMode,
    },
    /// ClickHouse (M25) — a columnar OLAP store reached over HTTP (default 8123;
    /// native TCP 9000 also accepted). Same relational shape as MySQL/Postgres/
    /// SQL Server: password + SSH secrets live in the OS keychain, never here.
    /// `database` and `user` are optional: omitted, the connector targets the
    /// `default` database as the `default` user. Optional SSH tunnel + TLS
    /// (secure variants 8443 HTTP / 9440 native) exactly like the SQL engines.
    Clickhouse {
        host: String,
        port: u16,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        database: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        user: Option<String>,
        tls_mode: TlsMode,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ssh: Option<SshConfig>,
    },
    /// Typesense (M30) — a search engine reached over HTTP (default 8108).
    ///
    /// Deliberately unlike every other server variant: there is **no `user`**
    /// and **no `tls_mode`**. Typesense authenticates with a single API key sent
    /// as the `X-TYPESENSE-API-KEY` header — that key is the secret and lives in
    /// the OS keychain (account `{id}`), never here; and it has no TLS
    /// negotiation, only a [`Protocol`] scheme choice. `default_collection` is
    /// optional and purely navigational: it chooses which collection the
    /// workspace opens on, and (for a search-only key, which cannot call
    /// `GET /collections`) is the only collection the sidebar can show. An SSH
    /// tunnel stays available — private Typesense nodes are commonly reached
    /// through a bastion.
    Typesense {
        protocol: Protocol,
        host: String,
        port: u16,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        default_collection: Option<String>,
        /// Peers of the same cluster, comma-separated `host:port`, for the
        /// dashboard's node table.
        ///
        /// Typesense exposes **no cluster-membership endpoint** — peers are
        /// configured out of band in the server's `--nodes` file, and every API
        /// call answers only for the node you dialled. So a client that wants to
        /// show the cluster has to be told its members, which is exactly what
        /// the official Typesense clients do (`new Client({ nodes: [...] })`).
        ///
        /// Purely observational: all reads and writes still go to `host`/`port`
        /// (followers proxy writes to the leader themselves). Absent for a
        /// single-node server, which is the common case.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        nodes: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ssh: Option<SshConfig>,
    },
    /// Consul — reached over its HTTP API (default 8500, or 8501 for https).
    ///
    /// Like Typesense there is **no `user`** and **no `tls_mode`**: the
    /// [`Protocol`] scheme is the whole transport choice. The ACL token is
    /// optional (a dev agent runs with ACLs off); when there is one it is the
    /// secret and lives in the OS keychain (account `{id}`), never here.
    /// `datacenter` is optional and only chooses which datacenter the workspace
    /// opens on — empty means the agent's own. `ca_cert` is a path to a PEM
    /// file, for an https agent whose certificate a private CA signed.
    Consul {
        protocol: Protocol,
        host: String,
        port: u16,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        datacenter: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ca_cert: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ssh: Option<SshConfig>,
    },
    /// MinIO, or any S3-compatible store — reached over the S3 API (default
    /// port 9000).
    ///
    /// No database, user, password or `tls_mode`: the [`Protocol`] scheme is the
    /// whole transport choice. `access_key` is an identifier, not a secret, and
    /// lives here; the **secret key** lives in the OS keychain (account `{id}`).
    /// `region` only signs requests (empty means `us-east-1`). `path_style`
    /// puts the bucket after the host (`host:9000/bucket/key`), which is what a
    /// MinIO without a domain needs; off puts it in front (`bucket.host/key`).
    /// `ca_cert` is a path to a PEM file, for https with a private CA.
    Minio {
        protocol: Protocol,
        host: String,
        port: u16,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        region: Option<String>,
        access_key: String,
        path_style: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ca_cert: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ssh: Option<SshConfig>,
    },
    /// Amazon S3. There is no host: the endpoint follows from the region, and each
    /// bucket's own region is found.
    ///
    /// With a shared profile nothing is stored: the profile is read at each
    /// connect. With keys, the secret access key lives in the OS keychain
    /// (account `{id}`), and a session token shares its entry on a second line:
    /// the two are only valid together. `endpoint` is for a VPC endpoint or a
    /// stand-in. `buckets` names the buckets of a key that may not list them.
    S3 {
        region: String,
        auth: DynamoAuth,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        endpoint: Option<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        buckets: Vec<String>,
    },
    /// Cloudflare R2. The endpoint is built from `account_id` and
    /// `jurisdiction`, never typed. `access_key` is an identifier and lives here;
    /// the **secret access key** lives in the OS keychain (account `{id}`).
    ///
    /// `buckets` names the buckets of a token that may not list them.
    /// `public_addresses` says which bucket can be read at which host: the S3 API
    /// cannot tell, so it is only what the user entered.
    R2 {
        account_id: String,
        jurisdiction: Jurisdiction,
        access_key: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        buckets: Vec<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        public_addresses: Vec<PublicAddress>,
    },
    /// Elasticsearch — reached over its REST API (default port 9200).
    ///
    /// There is **no database** and **no `tls_mode`**: the [`Protocol`] scheme is
    /// the whole transport choice, and every index the sign-in may see is
    /// listed. The API key or the password is the secret and lives in the OS
    /// keychain (account `{id}`), never here. `ca_cert` is a path to a PEM file,
    /// for a self-managed cluster that signed its own certificate.
    Elasticsearch {
        protocol: Protocol,
        host: String,
        port: u16,
        auth: ElasticAuth,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ca_cert: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ssh: Option<SshConfig>,
    },
}

/// How an Elasticsearch connection signs in. The secret half is never here.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "mode",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ElasticAuth {
    /// An API key, in the encoded form Elasticsearch hands out.
    ApiKey,
    /// A user and password.
    Basic { user: String },
    /// Security is turned off on the cluster.
    None,
}

/// Where Cloudflare promises to keep an R2 bucket's data. Each has its own
/// endpoint, and lists only its own buckets.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Jurisdiction {
    #[default]
    Default,
    Eu,
    Us,
    Fedramp,
}

impl Jurisdiction {
    /// The token Cloudflare uses for it, in a host name and in the dashboard.
    pub fn token(self) -> &'static str {
        match self {
            Self::Default => "default",
            Self::Eu => "eu",
            Self::Us => "us",
            Self::Fedramp => "fedramp",
        }
    }

    /// The S3 host of an account in this jurisdiction.
    pub fn r2_host(self, account_id: &str) -> String {
        match self {
            Self::Default => format!("{account_id}.r2.cloudflarestorage.com"),
            other => format!("{account_id}.{}.r2.cloudflarestorage.com", other.token()),
        }
    }
}

/// A bucket and the host anyone can read it at: a custom domain or an r2.dev
/// address.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicAddress {
    pub bucket: String,
    pub address: String,
}

impl ConnectionParams {
    /// The engine these parameters target.
    pub fn engine(&self) -> Engine {
        match self {
            Self::Sqlite { .. } => Engine::Sqlite,
            Self::Mysql { .. } => Engine::Mysql,
            Self::Postgres { .. } => Engine::Postgres,
            Self::Mssql { .. } => Engine::Mssql,
            Self::Redis { .. } => Engine::Redis,
            Self::Dynamodb { .. } => Engine::Dynamodb,
            Self::Mongodb { .. } => Engine::Mongodb,
            Self::Cassandra { .. } => Engine::Cassandra,
            Self::Clickhouse { .. } => Engine::Clickhouse,
            Self::Typesense { .. } => Engine::Typesense,
            Self::Consul { .. } => Engine::Consul,
            Self::Minio { .. } => Engine::Minio,
            Self::S3 { .. } => Engine::S3,
            Self::R2 { .. } => Engine::R2,
            Self::Elasticsearch { .. } => Engine::Elasticsearch,
        }
    }

    /// The SSH tunnel config, when this is a server connection reached through
    /// a bastion. `None` for SQLite and for direct server connections.
    pub fn ssh(&self) -> Option<&SshConfig> {
        match self {
            Self::Sqlite { .. }
            | Self::Dynamodb { .. }
            | Self::Mongodb { .. }
            | Self::Cassandra { .. }
            | Self::S3 { .. }
            | Self::R2 { .. } => None,
            Self::Mysql { ssh, .. }
            | Self::Postgres { ssh, .. }
            | Self::Mssql { ssh, .. }
            | Self::Clickhouse { ssh, .. }
            | Self::Typesense { ssh, .. }
            | Self::Consul { ssh, .. }
            | Self::Minio { ssh, .. }
            | Self::Elasticsearch { ssh, .. }
            | Self::Redis { ssh, .. } => ssh.as_ref(),
        }
    }

    /// Whether this engine authenticates with a password/secret kept in the OS
    /// keychain. Server engines do; SQLite does not. DynamoDB only does for
    /// `Keys` auth (the secret access key) — `Profile` auth resolves from the
    /// shared credentials file, so it must NOT read the keychain (skipping the
    /// needless OS access prompt, exactly like SQLite). Typesense does: its
    /// `X-TYPESENSE-API-KEY` is the secret and rides the same keychain slot a
    /// database password would. So does Consul: its optional ACL token is the
    /// secret (a connection saved without one simply finds the slot empty).
    /// MinIO's secret key is one too, and so are R2's and, with keys, S3's.
    pub fn uses_password(&self) -> bool {
        match self {
            Self::Sqlite { .. } => false,
            Self::Dynamodb { auth, .. } | Self::S3 { auth, .. } => {
                matches!(auth, DynamoAuth::Keys { .. })
            }
            // A cluster with security turned off has nothing to look up.
            Self::Elasticsearch { auth, .. } => !matches!(auth, ElasticAuth::None),
            _ => true,
        }
    }
}

/// Custom deserialize for [`ConnectionParams`] that accepts BOTH the current
/// `tlsMode` shape and the legacy `tls: bool` shape (old saved connections),
/// mapping `true` → [`TlsMode::Prefer`], `false` → [`TlsMode::Disable`]. SSH
/// is always optional. Implemented by hand (rather than `#[derive]`) so the
/// migration lives in one place and the rest of the file keeps deriving
/// `Serialize` for the canonical `tlsMode` output.
impl<'de> Deserialize<'de> for ConnectionParams {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        use serde::de::Error as _;

        // Intermediate shape: deserialize the tagged enum into a JSON value,
        // then read fields tolerantly so both `tlsMode` and legacy `tls` work.
        let value = serde_json::Value::deserialize(deserializer)?;
        let engine = value
            .get("engine")
            .and_then(|e| e.as_str())
            .ok_or_else(|| D::Error::custom("connection params missing 'engine' tag"))?;

        match engine {
            "sqlite" => {
                let path = value
                    .get("path")
                    .and_then(|p| p.as_str())
                    .ok_or_else(|| D::Error::custom("sqlite params missing 'path'"))?
                    .to_string();
                Ok(ConnectionParams::Sqlite { path })
            }
            "mysql" | "postgres" | "mssql" | "clickhouse" => {
                let str_field = |k: &str| -> Result<String, D::Error> {
                    value
                        .get(k)
                        .and_then(|v| v.as_str())
                        .map(str::to_string)
                        .ok_or_else(|| D::Error::custom(format!("server params missing '{k}'")))
                };
                // database / user are optional (absent or blank → None).
                let opt_str_field = |k: &str| -> Option<String> {
                    value
                        .get(k)
                        .and_then(|v| v.as_str())
                        .map(str::to_string)
                        .filter(|s| !s.is_empty())
                };
                let host = str_field("host")?;
                let database = opt_str_field("database");
                let user = opt_str_field("user");
                let port = value
                    .get("port")
                    .and_then(serde_json::Value::as_u64)
                    .and_then(|p| u16::try_from(p).ok())
                    .ok_or_else(|| D::Error::custom("server params missing/invalid 'port'"))?;
                // Granular mode first; fall back to the legacy bool.
                let tls_mode = match value.get("tlsMode") {
                    Some(m) => TlsMode::deserialize(m.clone()).map_err(D::Error::custom)?,
                    None => match value.get("tls").and_then(serde_json::Value::as_bool) {
                        Some(true) => TlsMode::Prefer,
                        Some(false) => TlsMode::Disable,
                        None => TlsMode::default(),
                    },
                };
                let ssh = match value.get("ssh") {
                    Some(serde_json::Value::Null) | None => None,
                    Some(s) => Some(SshConfig::deserialize(s.clone()).map_err(D::Error::custom)?),
                };
                match engine {
                    "mysql" => Ok(ConnectionParams::Mysql {
                        host,
                        port,
                        database,
                        user,
                        tls_mode,
                        ssh,
                    }),
                    "mssql" => Ok(ConnectionParams::Mssql {
                        host,
                        port,
                        database,
                        user,
                        tls_mode,
                        ssh,
                    }),
                    "clickhouse" => Ok(ConnectionParams::Clickhouse {
                        host,
                        port,
                        database,
                        user,
                        tls_mode,
                        ssh,
                    }),
                    _ => Ok(ConnectionParams::Postgres {
                        host,
                        port,
                        database,
                        user,
                        tls_mode,
                        ssh,
                    }),
                }
            }
            "redis" => {
                // Redis differs from the SQL server engines: no `database` name
                // (it has numbered logical dbs via `dbIndex`), `user` is
                // optional (ACL user; absent → the `default` user), `port`
                // defaults to 6379 and `dbIndex` to 0. TLS + SSH are read
                // exactly like the SQL engines (granular `tlsMode`, with the
                // legacy `tls` bool tolerated).
                let host = value
                    .get("host")
                    .and_then(|v| v.as_str())
                    .map(str::to_string)
                    .ok_or_else(|| D::Error::custom("redis params missing 'host'"))?;
                let port = value
                    .get("port")
                    .and_then(serde_json::Value::as_u64)
                    .and_then(|p| u16::try_from(p).ok())
                    .unwrap_or(6379);
                let db_index = value
                    .get("dbIndex")
                    .and_then(serde_json::Value::as_u64)
                    .and_then(|d| u8::try_from(d).ok())
                    .unwrap_or(0);
                let user = value
                    .get("user")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                let tls_mode = match value.get("tlsMode") {
                    Some(m) => TlsMode::deserialize(m.clone()).map_err(D::Error::custom)?,
                    None => match value.get("tls").and_then(serde_json::Value::as_bool) {
                        Some(true) => TlsMode::Prefer,
                        Some(false) => TlsMode::Disable,
                        None => TlsMode::default(),
                    },
                };
                let ssh = match value.get("ssh") {
                    Some(serde_json::Value::Null) | None => None,
                    Some(s) => Some(SshConfig::deserialize(s.clone()).map_err(D::Error::custom)?),
                };
                Ok(ConnectionParams::Redis {
                    host,
                    port,
                    db_index,
                    user,
                    tls_mode,
                    ssh,
                })
            }
            "dynamodb" => {
                // DynamoDB carries a `region`, an optional custom `endpoint`
                // (DynamoDB Local), and a tagged `auth` ({mode:"profile"|"keys"}).
                // No TLS/SSH/database fields. The serde-derived `DynamoAuth`
                // deserializer reads the tagged auth object directly.
                let region = value
                    .get("region")
                    .and_then(|v| v.as_str())
                    .map(str::to_string)
                    .ok_or_else(|| D::Error::custom("dynamodb params missing 'region'"))?;
                let endpoint = value
                    .get("endpoint")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                let auth = value
                    .get("auth")
                    .ok_or_else(|| D::Error::custom("dynamodb params missing 'auth'"))?;
                let auth = DynamoAuth::deserialize(auth.clone()).map_err(D::Error::custom)?;
                Ok(ConnectionParams::Dynamodb {
                    region,
                    endpoint,
                    auth,
                })
            }
            "mongodb" => {
                // MongoDB carries either a full `uri` (connection-string mode)
                // or host/port/database/user (+ tlsMode) fields. `port` defaults
                // to 27017, host to "localhost". TLS reads like the SQL engines
                // (granular `tlsMode`, legacy `tls` bool tolerated). No SSH.
                let uri = value
                    .get("uri")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                let host = value
                    .get("host")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .unwrap_or("localhost")
                    .to_string();
                let port = value
                    .get("port")
                    .and_then(serde_json::Value::as_u64)
                    .and_then(|p| u16::try_from(p).ok())
                    .unwrap_or(27017);
                let opt_str = |k: &str| {
                    value
                        .get(k)
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                };
                let tls_mode = match value.get("tlsMode") {
                    Some(m) => TlsMode::deserialize(m.clone()).map_err(D::Error::custom)?,
                    None => match value.get("tls").and_then(serde_json::Value::as_bool) {
                        Some(true) => TlsMode::Prefer,
                        Some(false) => TlsMode::Disable,
                        None => TlsMode::default(),
                    },
                };
                Ok(ConnectionParams::Mongodb {
                    uri,
                    host,
                    port,
                    database: opt_str("database"),
                    user: opt_str("user"),
                    tls_mode,
                })
            }
            "cassandra" => {
                // Cassandra carries the contact points (host or comma-separated
                // hosts), the native port (default 9042), an optional initial
                // keyspace + local datacenter, an optional auth user, and the
                // granular `tlsMode` (legacy `tls` bool tolerated). No SSH.
                let contact_points = value
                    .get("contactPoints")
                    .and_then(|v| v.as_str())
                    .map(str::to_string)
                    .ok_or_else(|| D::Error::custom("cassandra params missing 'contactPoints'"))?;
                let port = value
                    .get("port")
                    .and_then(serde_json::Value::as_u64)
                    .and_then(|p| u16::try_from(p).ok())
                    .unwrap_or(9042);
                let opt_str = |k: &str| {
                    value
                        .get(k)
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                };
                let tls_mode = match value.get("tlsMode") {
                    Some(m) => TlsMode::deserialize(m.clone()).map_err(D::Error::custom)?,
                    None => match value.get("tls").and_then(serde_json::Value::as_bool) {
                        Some(true) => TlsMode::Prefer,
                        Some(false) => TlsMode::Disable,
                        None => TlsMode::default(),
                    },
                };
                Ok(ConnectionParams::Cassandra {
                    contact_points,
                    port,
                    keyspace: opt_str("keyspace"),
                    local_datacenter: opt_str("localDatacenter"),
                    user: opt_str("user"),
                    tls_mode,
                })
            }
            "typesense" => {
                // Typesense carries a `protocol` scheme instead of a `tlsMode`,
                // an optional `defaultCollection` (the collection the workspace
                // opens on) and an optional SSH tunnel. Deliberately NO `user`
                // and no password field — the API key is a keychain secret. Port
                // defaults to 8108, host to "localhost", protocol to `http`.
                let host = value
                    .get("host")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .unwrap_or("localhost")
                    .to_string();
                let port = value
                    .get("port")
                    .and_then(serde_json::Value::as_u64)
                    .and_then(|p| u16::try_from(p).ok())
                    .unwrap_or(8108);
                let protocol = match value.get("protocol") {
                    Some(p) => Protocol::deserialize(p.clone()).map_err(D::Error::custom)?,
                    None => Protocol::default(),
                };
                let default_collection = value
                    .get("defaultCollection")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                let ssh = match value.get("ssh") {
                    Some(serde_json::Value::Null) | None => None,
                    Some(s) => Some(SshConfig::deserialize(s.clone()).map_err(D::Error::custom)?),
                };
                let nodes = value
                    .get("nodes")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.trim().is_empty())
                    .map(str::to_string);
                Ok(ConnectionParams::Typesense {
                    protocol,
                    host,
                    port,
                    default_collection,
                    nodes,
                    ssh,
                })
            }
            "consul" => {
                // Consul carries a `protocol` scheme, an optional `datacenter`
                // (the one the workspace opens on), an optional `caCert` path
                // and an optional SSH tunnel. No `user`, no password field —
                // the ACL token is a keychain secret. Host defaults to
                // "localhost", protocol to `http`, and the port to the one
                // Consul uses for that protocol.
                let host = value
                    .get("host")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .unwrap_or("localhost")
                    .to_string();
                let protocol = match value.get("protocol") {
                    Some(p) => Protocol::deserialize(p.clone()).map_err(D::Error::custom)?,
                    None => Protocol::default(),
                };
                let port = value
                    .get("port")
                    .and_then(serde_json::Value::as_u64)
                    .and_then(|p| u16::try_from(p).ok())
                    .unwrap_or(match protocol {
                        Protocol::Http => 8500,
                        Protocol::Https => 8501,
                    });
                let opt_str = |k: &str| {
                    value
                        .get(k)
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                };
                let ssh = match value.get("ssh") {
                    Some(serde_json::Value::Null) | None => None,
                    Some(s) => Some(SshConfig::deserialize(s.clone()).map_err(D::Error::custom)?),
                };
                Ok(ConnectionParams::Consul {
                    protocol,
                    host,
                    port,
                    datacenter: opt_str("datacenter"),
                    ca_cert: opt_str("caCert"),
                    ssh,
                })
            }
            "minio" => {
                // MinIO carries a `protocol` scheme, an `accessKey` (an
                // identifier; the secret key is a keychain secret), an optional
                // signing `region`, an optional `caCert` path and an optional
                // SSH tunnel. `pathStyle` defaults to true, the port to 9000.
                let opt_str = |k: &str| {
                    value
                        .get(k)
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                };
                let protocol = match value.get("protocol") {
                    Some(p) => Protocol::deserialize(p.clone()).map_err(D::Error::custom)?,
                    None => Protocol::default(),
                };
                let ssh = match value.get("ssh") {
                    Some(serde_json::Value::Null) | None => None,
                    Some(s) => Some(SshConfig::deserialize(s.clone()).map_err(D::Error::custom)?),
                };
                Ok(ConnectionParams::Minio {
                    protocol,
                    host: opt_str("host").unwrap_or_else(|| "localhost".to_string()),
                    port: value
                        .get("port")
                        .and_then(serde_json::Value::as_u64)
                        .and_then(|p| u16::try_from(p).ok())
                        .unwrap_or(9000),
                    region: opt_str("region"),
                    access_key: opt_str("accessKey").unwrap_or_default(),
                    path_style: value
                        .get("pathStyle")
                        .and_then(serde_json::Value::as_bool)
                        .unwrap_or(true),
                    ca_cert: opt_str("caCert"),
                    ssh,
                })
            }
            "s3" => {
                let text = |k: &str| {
                    value
                        .get(k)
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                };
                Ok(ConnectionParams::S3 {
                    region: text("region").unwrap_or_else(|| "us-east-1".to_string()),
                    auth: match value.get("auth") {
                        Some(a) => DynamoAuth::deserialize(a.clone()).map_err(D::Error::custom)?,
                        None => DynamoAuth::Profile {
                            profile: "default".to_string(),
                        },
                    },
                    endpoint: text("endpoint"),
                    buckets: value
                        .get("buckets")
                        .and_then(|v| v.as_array())
                        .into_iter()
                        .flatten()
                        .filter_map(|b| b.as_str())
                        .map(|b| b.trim().to_string())
                        .filter(|b| !b.is_empty())
                        .collect(),
                })
            }
            "r2" => {
                let text = |v: Option<&serde_json::Value>| {
                    v.and_then(|v| v.as_str())
                        .map(str::trim)
                        .unwrap_or_default()
                        .to_string()
                };
                let list = |k: &str| {
                    value
                        .get(k)
                        .and_then(|v| v.as_array())
                        .into_iter()
                        .flatten()
                };
                Ok(ConnectionParams::R2 {
                    account_id: text(value.get("accountId")),
                    jurisdiction: match value.get("jurisdiction") {
                        Some(j) => {
                            Jurisdiction::deserialize(j.clone()).map_err(D::Error::custom)?
                        }
                        None => Jurisdiction::default(),
                    },
                    access_key: text(value.get("accessKey")),
                    buckets: list("buckets")
                        .map(|b| text(Some(b)))
                        .filter(|b| !b.is_empty())
                        .collect(),
                    public_addresses: list("publicAddresses")
                        .map(|p| PublicAddress {
                            bucket: text(p.get("bucket")),
                            address: text(p.get("address")),
                        })
                        .filter(|p| !p.bucket.is_empty() && !p.address.is_empty())
                        .collect(),
                })
            }
            "elasticsearch" => {
                let text = |k: &str| {
                    value
                        .get(k)
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                };
                Ok(ConnectionParams::Elasticsearch {
                    protocol: match value.get("protocol") {
                        Some(p) => Protocol::deserialize(p.clone()).map_err(D::Error::custom)?,
                        // Since version 8 a cluster expects https.
                        None => Protocol::Https,
                    },
                    host: text("host").unwrap_or_else(|| "localhost".to_string()),
                    port: value
                        .get("port")
                        .and_then(serde_json::Value::as_u64)
                        .and_then(|p| u16::try_from(p).ok())
                        .unwrap_or(9200),
                    auth: match value.get("auth") {
                        Some(a) => ElasticAuth::deserialize(a.clone()).map_err(D::Error::custom)?,
                        None => ElasticAuth::ApiKey,
                    },
                    ca_cert: text("caCert"),
                    ssh: match value.get("ssh") {
                        Some(serde_json::Value::Null) | None => None,
                        Some(s) => {
                            Some(SshConfig::deserialize(s.clone()).map_err(D::Error::custom)?)
                        }
                    },
                })
            }
            other => Err(D::Error::custom(format!("unknown engine tag '{other}'"))),
        }
    }
}
