// Typed invoke() wrappers for the connections slice's Tauri commands, plus
// the TS mirrors of the Rust wire types. Field names are camelCase and enum
// values lowercase per the serde attributes on the Rust side — keep in sync
// with `src-tauri/src/features/connections/domain/mod.rs`. Engine-level
// wire types (EngineInfo, SchemaInfo, query results, …) live in
// `src/shared/api/engine.ts` and are re-exported here for back-compat.
//
// ARCHITECTURE pattern: this module (with state.ts) is the slice's public
// contract — cross-feature consumption of another feature's `api.ts` /
// `state.ts` is sanctioned; reaching into a feature's internals (components,
// hooks) is not.

import { invoke } from "@tauri-apps/api/core";

import type { EngineInfo, SchemaInfo, TableInfo } from "../../shared/api/engine";
import { t } from "../../shared/i18n";
import type { Engine, Env } from "../../shared/types";
import { r2ShortHost } from "./r2";

// Encrypted connection-bundle export / import (M40). Its own module because
// it is a separate backend slice; re-exported here so the slice keeps ONE
// public contract for other features to import from.
export {
  BUNDLE_EXTENSION,
  connectionBundleExport,
  connectionBundleImport,
  connectionBundleInspect,
  type BundleEntryPreview,
  type BundlePreview,
  type ExportOutcome,
  type ImportAction,
  type ImportFailure,
  type ImportOutcome,
} from "./bundle";

export {
  queryRun,
  type CellValue,
  type ColumnMeta,
  type EngineInfo,
  type QueryOptions,
  type QueryResult,
  type SchemaInfo,
  type TableInfo,
} from "../../shared/api/engine";

/**
 * Granular TLS mode for a server connection (M12 Task 3) — mirrors Rust's
 * `TlsMode`, kebab-case on the wire. Replaces the old `tls: boolean`; the
 * backend still reads the legacy boolean from connections saved before Task 3.
 */
export type TlsMode = "disable" | "prefer" | "require" | "verify-ca" | "verify-full";

/**
 * How to authenticate to an SSH bastion (M12 Task 3) — mirrors Rust's
 * `SshAuth`, tagged with `method`. NO secret material: the key passphrase /
 * bastion password are sent separately (transiently) and stored in the OS
 * keychain, never on params.
 */
export type SshAuth =
  | { method: "key"; keyPath: string }
  | { method: "password" }
  | { method: "agent" };

/**
 * An SSH bastion a server connection is tunnelled through (M12 Task 3) —
 * mirrors Rust's `SshConfig`. No secrets here (see {@link SshAuth}).
 */
export interface SshConfig {
  host: string;
  port: number;
  user: string;
  auth: SshAuth;
}

/**
 * Everything needed to reach a database, per engine. Internally tagged with
 * `engine`, mirroring Rust's `ConnectionParams` — so the tag doubles as the
 * discriminant of this union.
 *
 * Server variants have NO password/SSH-secret field by design: secrets go to
 * the OS keychain (M12 Task 3) and never cross the wire as part of params.
 * `tlsMode` carries the granular TLS mode; `ssh` is present when the connection
 * is reached through a bastion.
 */
export type ConnectionParams =
  | { engine: "sqlite"; path: string }
  | {
      // `database` + `user` optional: omitted, MySQL connects with no default
      // schema / the server's default user (passwordless/socket auth).
      engine: "mysql";
      host: string;
      port: number;
      database?: string;
      user?: string;
      tlsMode: TlsMode;
      ssh?: SshConfig;
    }
  | {
      // `database` + `user` optional: omitted, libpq defaults the database to
      // the user name and the user to the OS role.
      engine: "postgres";
      host: string;
      port: number;
      database?: string;
      user?: string;
      tlsMode: TlsMode;
      ssh?: SshConfig;
    }
  | {
      // SQL Server (M21). Same relational shape as MySQL/Postgres — `database`
      // + `user` optional (omitted, the driver connects to the login's default
      // database with the server's default user). Default port 1433. Password +
      // SSH secrets live in the OS keychain.
      engine: "mssql";
      host: string;
      port: number;
      database?: string;
      user?: string;
      tlsMode: TlsMode;
      ssh?: SshConfig;
    }
  | {
      // Redis (M13). No relational `database`; instead a numbered logical db
      // (`dbIndex`, 0–15, default 0). `user` is the optional ACL username
      // (absent → the Redis `default` user). Password + SSH secrets live in the
      // keychain like the SQL server engines.
      engine: "redis";
      host: string;
      port: number;
      dbIndex: number;
      user?: string;
      tlsMode: TlsMode;
      ssh?: SshConfig;
    }
  | {
      // DynamoDB (M17). No relational `database`, no SSH tunnel, no TLS knob
      // (the AWS SDK manages HTTPS). `region` is the AWS region; `endpoint` is
      // set only for DynamoDB Local / LocalStack (absent → real AWS). `auth`
      // picks the credential mode; the secret access key (for `keys` auth) lives
      // in the OS keychain like the SQL server password.
      engine: "dynamodb";
      region: string;
      endpoint?: string;
      auth: DynamoAuth;
    }
  | {
      // MongoDB (M18). Two connect shapes (the modal's Host/port ⇄ Connection
      // string toggle): when `uri` is present it is a full `mongodb://` /
      // `mongodb+srv://` (Atlas SRV) string and host/port/database/user are
      // ignored; otherwise the connector assembles a URI from the fields. The
      // password (either mode) lives in the OS keychain, never in params.
      engine: "mongodb";
      uri?: string;
      host: string;
      port: number;
      database?: string;
      user?: string;
      tlsMode: TlsMode;
    }
  | {
      // Cassandra (M19). A wide-column store reached over the native (CQL)
      // protocol. `contactPoints` is the host (or comma-separated list of hosts)
      // the driver connects to and discovers the ring from; `port` is the native
      // port (default 9042). `keyspace` (optional) is the initial keyspace;
      // `localDatacenter` (optional, e.g. `dc1`) enables token-aware DC-local
      // routing; `user` is the optional auth username. The password lives in the
      // OS keychain, never in params. No SSH tunnel (mirrors DynamoDB / MongoDB).
      engine: "cassandra";
      contactPoints: string;
      port: number;
      keyspace?: string;
      localDatacenter?: string;
      user?: string;
      tlsMode: TlsMode;
    }
  | {
      // ClickHouse (M25). A columnar OLAP store reached over its HTTP interface
      // (default 8123). Same relational shape as MySQL/Postgres/SQL Server —
      // `database` + `user` optional (omitted, the connector targets the
      // `default` database as the `default` user). Optional SSH tunnel + TLS.
      // Password + SSH secrets live in the OS keychain, never in params.
      engine: "clickhouse";
      host: string;
      port: number;
      database?: string;
      user?: string;
      tlsMode: TlsMode;
      ssh?: SshConfig;
    }
  | {
      // Typesense (M30). A search engine reached over HTTP (default 8108).
      // Deliberately unlike every other server variant: NO `user` and NO
      // `tlsMode`. Typesense authenticates with a single API key sent as the
      // `X-TYPESENSE-API-KEY` header — that key is a secret and lives in the OS
      // keychain, never in params — and it has no TLS negotiation, only a
      // `protocol` scheme choice. `defaultCollection` is optional and purely
      // navigational: it picks the collection the workspace opens on and, with a
      // search-only key (which cannot call `GET /collections`), is the only
      // collection name the sidebar can show. SSH tunnel supported.
      engine: "typesense";
      protocol: Protocol;
      host: string;
      port: number;
      defaultCollection?: string;
      /**
       * Peers of the same cluster, comma-separated `host:port`, for the
       * dashboard's node table. Typesense exposes no cluster-membership
       * endpoint, so a client can only show the cluster it is told about —
       * which is exactly what the official Typesense clients require. Purely
       * observational: every read and write still goes to `host`/`port`.
       */
      nodes?: string;
      ssh?: SshConfig;
    }
  | {
      // Consul. A key-value store beside a service catalog, reached over HTTP
      // (default 8500, or 8501 for https). Like Typesense: NO `user` and NO
      // `tlsMode`. The optional ACL token is a secret and lives in the OS
      // keychain, never in params. `datacenter` only chooses which datacenter
      // the workspace opens on (empty means the agent's own); `caCert` is a
      // path to a PEM file for an https agent a private CA signed. SSH tunnel
      // supported.
      engine: "consul";
      protocol: Protocol;
      host: string;
      port: number;
      datacenter?: string;
      caCert?: string;
      ssh?: SshConfig;
    }
  | {
      // MinIO, or any S3-compatible store (default port 9000). No database,
      // user or `tlsMode`. `accessKey` is an identifier and is kept here; the
      // secret key lives in the OS keychain. `region` only signs requests
      // (empty means us-east-1); `pathStyle` puts the bucket after the host.
      engine: "minio";
      protocol: Protocol;
      host: string;
      port: number;
      region?: string;
      accessKey: string;
      pathStyle: boolean;
      caCert?: string;
      ssh?: SshConfig;
    }
  | {
      // Amazon S3. No host: the endpoint follows from the region, and each
      // bucket's own region is found. With a profile nothing secret is stored;
      // with keys the secret (and the session token, on a second line) lives in
      // the OS keychain.
      engine: "s3";
      region: string;
      auth: DynamoAuth;
      /** A VPC endpoint or a local stand-in. */
      endpoint?: string;
      /** Named here when the key may not list buckets. */
      buckets?: string[];
    }
  | {
      // Cloudflare R2. The endpoint is built from the account ID and the
      // jurisdiction. The secret access key lives in the OS keychain.
      engine: "r2";
      accountId: string;
      jurisdiction: Jurisdiction;
      accessKey: string;
      /** Named here when the token may not list buckets. */
      buckets?: string[];
      /** Where a bucket can be read without a key. The S3 API cannot tell, so
       *  it is only what the user entered. */
      publicAddresses?: PublicAddress[];
    }
  | {
      // Elasticsearch, over its REST API (default port 9200). No database and
      // no `tlsMode`: every index the sign-in may see is listed. The API key or
      // the password lives in the OS keychain, never here. `caCert` is a path
      // to a PEM file, for a self-managed cluster that signed its own
      // certificate.
      engine: "elasticsearch";
      protocol: Protocol;
      host: string;
      port: number;
      auth: ElasticAuth;
      caCert?: string;
      ssh?: SshConfig;
    };

/** How an Elasticsearch connection signs in — mirrors Rust's `ElasticAuth`. */
export type ElasticAuth = { mode: "apiKey" } | { mode: "basic"; user: string } | { mode: "none" };

/** Mirrors Rust's `Jurisdiction`: each has its own endpoint. */
export type Jurisdiction = "default" | "eu" | "us" | "fedramp";
export interface PublicAddress {
  bucket: string;
  address: string;
}

/**
 * The URL scheme a Typesense node is reached over (M30) — mirrors Rust's
 * `Protocol`. Typesense has no libpq-style TLS negotiation, so the granular
 * {@link TlsMode} vocabulary is meaningless for it: the only real choice is
 * `http` vs `https`. Rendered as a segmented control, not a dropdown.
 */
export type Protocol = "http" | "https";

/**
 * DynamoDB credential mode (M17) — mirrors Rust's `DynamoAuth`, tagged with
 * `mode`. The `keys` variant carries only the NON-secret access-key id; the
 * secret access key is sent transiently and stored in the keychain.
 */
export type DynamoAuth =
  | { mode: "profile"; profile: string }
  | { mode: "keys"; accessKeyId: string };

/**
 * A connection the user has saved in the registry. Mirrors Rust's
 * `SavedConnection`: `engine` is denormalized from `params` (the backend
 * rejects mismatches), `id` is assigned on first save (send "" for new
 * entries), `createdAt` is epoch milliseconds and absent until first save.
 */
export interface SavedConnection {
  id: string;
  name: string;
  engine: Engine;
  params: ConnectionParams;
  env: Env;
  /**
   * Tile/accent color for this connection (m15 env picker). The new-connection
   * modal stores the env's chosen swatch here; the workspace uses it for the
   * rail tile + sidebar bar (falling back to the auto-cycle palette when
   * absent — connections saved before m15, or the SQLite file auto-open).
   * Optional + omitted-when-absent on the Rust side.
   */
  color?: string;
  /** Optional project label for grouping connections on the connect screen
   *  (absent ⇒ "Ungrouped"). Assigned/created in the new-connection modal. */
  project?: string;
  /**
   * Open this connection as a **read-only workspace**: the backend refuses
   * every mutating command for the whole session, and the workspace hides its
   * mutation affordances (schema sub-workspaces included — they share the
   * handle). Chosen in the new-connection modal and persisted here, so a
   * production connection stays guarded on every connect.
   *
   * Optional + omitted when false on the Rust side, so connections saved
   * before the feature existed load as writable.
   */
  readOnly?: boolean;
  createdAt?: number;
}

/**
 * The engine *family* of an open connection (M13) — the discriminator the
 * renderer routes on: `"sql"` → the relational workspace, `"kv"` → the Redis
 * workspace. Lowercase on the wire, mirroring Rust's `ConnectionKind`.
 */
export type ConnectionKind =
  | "sql"
  | "kv"
  | "document"
  | "mongo"
  | "cassandra"
  | "typesense"
  | "consul"
  | "minio"
  | "elasticsearch";

/**
 * Server identity for the Redis dashboard header — mirrors Rust's
 * `KvServerInfo`. (Re-exported from `browse/redis/api.ts` for the Redis slice.)
 */
export interface KvServerInfo {
  serverVersion: string;
  mode: string;
  role: string;
  respVersion: number;
}

/** Per-database key count from `INFO keyspace` — mirrors Rust's `KvDbInfo`. */
export interface KvDbInfo {
  index: number;
  keyCount: number;
}

/**
 * The initial Redis payload returned alongside the open handle (M13) — mirrors
 * Rust's `KeyspaceOverview`: the dashboard header identity + per-db key counts,
 * so the Redis workspace renders immediately.
 */
export interface KeyspaceOverview {
  serverInfo: KvServerInfo;
  databases: KvDbInfo[];
}

/**
 * What an object store can do — mirrors Rust's `StoreProfile`. The object
 * browser reads this and never tests for a provider by name.
 */
export interface StoreProfile {
  name: string;
  /** Where there is room for one word. */
  shortName: string;
  /** Without this every overwrite and delete is final. */
  versioning: boolean;
  lock: boolean;
  tags: boolean;
  bucketTags: boolean;
  quota: boolean;
  /** `guarded`: a policy, behind a switch that overrules it. `external`: public access is set at the provider, not through a policy. */
  access: "policy" | "guarded" | "external";
  /** The ordinary one first. */
  classes: string[];
  /** The classes an object cannot be read in until it is restored. */
  archived: string[];
  /** Cheaper classes bill for a least number of days. */
  minimumStorage: boolean;
  /** Where a new bucket can be put; empty when there is no choice. */
  places: string[];
  /** Where a new bucket goes unless another place is picked. With one, places
   *  are regions a bucket always is in; without, they are only hints. */
  homePlace: string | null;
  /** A bucket's name is taken for every customer. */
  globalNames: boolean;
  /** It takes a clean-up rule for unfinished uploads. */
  abortRule: boolean;
  /** The server measures its buckets; without this, sizes come from listing. */
  scansUsage: boolean;
  /** Each request is billed, listing included. */
  paidRequests: boolean;
  pathStyle: boolean;
  /** The provider's page about its buckets, ending in a slash. */
  dashboard: string | null;
}

/**
 * What `connection_open` returns — mirrors Rust's `OpenedConnection`: the
 * opaque handle id every follow-up command takes, plus what opening learned.
 *
 * M13 added `kind` (the engine family — drives workspace routing) and the two
 * mutually-exclusive initial payloads:
 * - `kind: "sql"` → `schemas` holds the initial schema list, `keyspace` absent.
 * - `kind: "kv"` → `schemas` is empty, `keyspace` carries the Redis overview
 *   (server identity + per-db key counts). Per-key reads/scans are fetched on
 *   demand via the `kv*` wrappers in `browse/redis/api.ts`.
 *
 * The SQL open-result is unchanged except for the additive `kind`/`keyspace`
 * fields, which a relational renderer can ignore.
 */
export interface OpenResult {
  handleId: string;
  engineInfo: EngineInfo;
  kind: ConnectionKind;
  schemas: SchemaInfo[];
  keyspace?: KeyspaceOverview;
  /** What an object store can do; only for `kind === "minio"`. */
  store?: StoreProfile;
  /**
   * Whether this session is a read-only workspace — the backend's answer, not
   * the saved entry's field, because the backend's is the one with teeth (it
   * refuses every mutating command on `handleId`). Always present on the wire.
   */
  readOnly: boolean;
}

/**
 * What `connection_open` opens:
 *
 * - `{ id }` — a saved entry; params and secrets both come from the registry.
 * - `{ params }` — ad-hoc ("Open SQLite file…"); only a transiently-typed
 *   secret can authenticate it.
 * - `{ params, id }` — these params, authenticated as that saved entry (M36).
 *   The case this exists for is a Redis Cluster peer: a different endpoint of
 *   the *same configured server*, so host and port differ but the password,
 *   ACL user and TLS mode are the saved entry's. Without it the renderer would
 *   have to hold the keychain secret to pass back in.
 */
export type OpenTarget =
  | { id: string; params?: undefined }
  | { params: ConnectionParams; id?: undefined }
  | { params: ConnectionParams; id: string };

export function connectionList(): Promise<SavedConnection[]> {
  return invoke<SavedConnection[]>("connection_list");
}

/**
 * A saved-registry entry this build can't use — mirrors Rust's
 * `UnsupportedConnection`. Almost always a connection whose `engine` is unknown
 * to this build (saved by a newer/experimental build). The connect screen shows
 * it struck-out with a delete action; it is never opened, and stays in the file
 * for a build that supports it. Only non-secret display fields are salvaged.
 */
export interface UnsupportedConnection {
  id: string;
  /** The raw engine string from the file (unknown to this build). */
  engine: string;
  name: string;
  env?: string;
  project?: string;
  color?: string;
  /** Human explanation shown when the user clicks the struck-out card. */
  reason: string;
}

/** Registry entries this build can't parse (unknown engine, etc.), for the
 *  connect screen's struck-out cards (the `connection_list_unsupported` command). */
export function connectionListUnsupported(): Promise<UnsupportedConnection[]> {
  return invoke<UnsupportedConnection[]>("connection_list_unsupported");
}

/**
 * Insert or update; returns the stored value (with assigned id/createdAt).
 *
 * `password` / `sshSecret` are the transient secrets the connect modal typed:
 * when present they are stored in the OS keychain keyed by the (assigned)
 * connection id — the registry file stores only non-secret params. Empty/absent
 * leaves any stored secret untouched (re-save without retyping keeps it).
 */
export function connectionSave(
  connection: SavedConnection,
  secrets?: { password?: string; sshSecret?: string },
): Promise<SavedConnection> {
  return invoke<SavedConnection>("connection_save", {
    connection,
    password: secrets?.password,
    sshSecret: secrets?.sshSecret,
  });
}

/**
 * Copy a saved connection ("Duplicate" on the connect screen) and return the
 * new entry.
 *
 * The copy keeps every non-secret field — including `project`, so it lands in
 * the same group — and is named "Copy of <name>", numbered when that is taken.
 * The backend also copies the original's OS-keychain secrets under the new id,
 * so the duplicate connects without the password being retyped.
 */
export function connectionDuplicate(id: string): Promise<SavedConnection> {
  return invoke<SavedConnection>("connection_duplicate", { id });
}

export function connectionDelete(id: string): Promise<void> {
  return invoke("connection_delete", { id });
}

/**
 * Probe the target without keeping a connection open ("Test connection").
 *
 * `password` / `sshSecret` are the transient secrets typed in the modal, sent
 * only for this call and never persisted. SQLite ignores both.
 *
 * `id` is the saved connection being EDITED, when there is one. The modal
 * deliberately leaves the secret field blank in edit mode (blank = "keep the
 * stored secret"), so without the id there is nothing to authenticate with and
 * the test runs anonymously — which is a silent failure for engines whose
 * health check needs no credentials.
 */
export function connectionTest(
  params: ConnectionParams,
  secrets?: { password?: string; sshSecret?: string },
  id?: string,
): Promise<EngineInfo> {
  return invoke<EngineInfo>("connection_test", {
    params,
    id,
    password: secrets?.password,
    sshSecret: secrets?.sshSecret,
  });
}

/**
 * Open a saved entry by id or ad-hoc params. For a saved id the secrets come
 * from the OS keychain (M12 Task 3); a transiently-typed `password` / `sshSecret`
 * overrides them (first connect before save). SQLite needs no secrets.
 *
 * `readOnly` asks for a read-only workspace for this session — what the modal
 * passes when it opens an entry it has not saved yet, and what an ad-hoc open
 * uses. It can only tighten: a saved entry marked `readOnly` opens read-only
 * whatever is passed here, so the returned {@link OpenResult.readOnly} (not
 * this argument) is the truth about the session.
 */
export function connectionOpen(
  target: OpenTarget,
  secrets?: { password?: string; sshSecret?: string },
  readOnly?: boolean,
): Promise<OpenResult> {
  return invoke<OpenResult>("connection_open", {
    id: target.id,
    params: target.params,
    password: secrets?.password,
    sshSecret: secrets?.sshSecret,
    readOnly,
  });
}

export function connectionClose(handleId: string): Promise<void> {
  return invoke("connection_close", { handleId });
}

/**
 * Set an OPEN session's read-only mode. Session-scoped — the saved connection
 * keeps whatever it was saved with, so the next connect starts from that again.
 *
 * Both directions, unlike the open path: this follows an explicit action on a
 * workspace the user is looking at, not something a code path can do by
 * accident.
 *
 * Call it only from `useHandleReadOnlySync`, which owns the one rule that makes
 * a per-workspace flag work on a shared handle: the handle carries the ACTIVE
 * workspace's mode.
 */
export function connectionSetReadOnly(handleId: string, readOnly: boolean): Promise<void> {
  return invoke("connection_set_read_only", { handleId, readOnly });
}

/**
 * Schemas on an open SQL connection. `includeSystem` appends the engine's
 * server-internal schemas (`mysql`, `pg_catalog`, `sys`, …) after the user
 * ones, each with `isSystem: true` — what the sidebar's "Show system schemas"
 * toggle passes. Engines without internals to expose (SQLite) ignore it.
 */
export function connectionSchemas(handleId: string, includeSystem = false): Promise<SchemaInfo[]> {
  return invoke<SchemaInfo[]>("connection_schemas", { handleId, includeSystem });
}

export function connectionTables(handleId: string, schema: string): Promise<TableInfo[]> {
  return invoke<TableInfo[]>("connection_tables", { handleId, schema });
}

/**
 * Display line for a connection card or workspace header, derived from
 * params: file path for SQLite, "host:port · db" for server engines
 * (replaces the mock `Connection.detail` field).
 */
export function connectionDetail(params: ConnectionParams): string {
  if (params.engine === "sqlite") return params.path;
  // Redis has numbered logical dbs (db{N}) rather than a relational database
  // name (REDIS_SPEC §1: "cache.byteshop.io:6379 · db0").
  if (params.engine === "redis") {
    return params.host + ":" + params.port + " · db" + params.dbIndex;
  }
  // DynamoDB: "<region> · Local" for a custom endpoint, else "<region> · AWS".
  if (params.engine === "dynamodb") {
    return params.region + (params.endpoint ? " · Local" : " · AWS");
  }
  // MongoDB: the connection string itself when in URI mode, else "host:port · db".
  if (params.engine === "mongodb") {
    if (params.uri) return params.uri;
    return params.database
      ? params.host + ":" + params.port + " · " + params.database
      : params.host + ":" + params.port;
  }
  // Cassandra: "<contactPoints>:<port> · <keyspace>" (prototype detail
  // "127.0.0.1:9042 · byteshop"). The contact-points field may already carry a
  // port per host; the modal stores a bare host, so append the native port.
  if (params.engine === "cassandra") {
    const points = params.contactPoints.includes(":")
      ? params.contactPoints
      : params.contactPoints + ":" + params.port;
    return params.keyspace ? points + " · " + params.keyspace : points;
  }
  // Typesense: the node URL, plus the collection the workspace opens on. The
  // scheme matters here (unlike the SQL engines, where the port implies it), so
  // the detail line carries it: "http://localhost:8108 · products".
  if (params.engine === "typesense") {
    const url = params.protocol + "://" + params.host + ":" + params.port;
    return params.defaultCollection ? url + " · " + params.defaultCollection : url;
  }
  // Consul: the agent URL, plus the datacenter the workspace opens on.
  if (params.engine === "consul") {
    const url = params.protocol + "://" + params.host + ":" + params.port;
    return params.datacenter ? url + " · " + params.datacenter : url;
  }
  if (params.engine === "minio" || params.engine === "elasticsearch") {
    return params.protocol + "://" + params.host + ":" + params.port;
  }
  // S3: whose sign-in, and where from.
  if (params.engine === "s3") {
    const who = params.auth.mode === "profile" ? params.auth.profile : params.auth.accessKeyId;
    return (params.endpoint ?? "AWS · " + params.region) + " · " + who;
  }
  // R2: 32 characters of account ID would push out everything else.
  if (params.engine === "r2") return r2ShortHost(params.accountId, params.jurisdiction);
  // database is optional now; omit the " · db" suffix when absent.
  return params.database
    ? params.host + ":" + params.port + " · " + params.database
    : params.host + ":" + params.port;
}

/**
 * Whether a connection is reached through an SSH bastion tunnel (M12 Task 3) —
 * drives the lock indicator in the sidebar header and status bar. Always false
 * for SQLite (it never tunnels) and for direct server connections.
 */
export function connectionIsTunneled(params: ConnectionParams): boolean {
  // Only the server engines carry an `ssh` field; SQLite (local file) and
  // DynamoDB (HTTPS to AWS) never tunnel.
  if (
    params.engine === "sqlite" ||
    params.engine === "dynamodb" ||
    params.engine === "mongodb" ||
    params.engine === "cassandra" ||
    params.engine === "s3" ||
    params.engine === "r2"
  )
    return false;
  return params.ssh !== undefined;
}

/**
 * Hover title for the tunnel-lock indicator, naming the bastion the connection
 * routes through (e.g. "Tunnelled through tunnel@bastion.example.com:22").
 * Returns "" when the connection is not tunnelled.
 */
export function tunnelTitle(params: ConnectionParams): string {
  if (
    params.engine === "sqlite" ||
    params.engine === "dynamodb" ||
    params.engine === "mongodb" ||
    params.engine === "cassandra" ||
    params.engine === "s3" ||
    params.engine === "r2"
  )
    return "";
  if (params.ssh === undefined) return "";
  const { user, host, port } = params.ssh;
  return t("conn.tunnel.title", { user, host, port });
}

/**
 * The login a connection authenticates as, for display in the workspace status
 * bar — or `null` when the connection has no username at all.
 *
 * This is the *configured* user (what the connect modal stored), not what the
 * server reports back: it is already in memory, so the status bar costs no
 * round-trip. The two can differ — MySQL matches logins by host pattern and may
 * authenticate you as a different account than you typed — so this answers
 * "which login did I open this workspace with?", not "who does the server think
 * I am?".
 *
 * `null` for the engines with no user concept (SQLite is a local file;
 * DynamoDB authenticates with an AWS profile or access keys, not a username),
 * and for a blank/whitespace user — every server engine treats the field as
 * optional, and an empty string is absence, not a name.
 */
export function connectionUser(params: ConnectionParams): string | null {
  // Typesense joins the no-username set: it authenticates with a single API key
  // header and has no user concept whatsoever.
  // So does Consul: an ACL token, no user.
  if (
    params.engine === "sqlite" ||
    params.engine === "dynamodb" ||
    params.engine === "typesense" ||
    params.engine === "consul"
  ) {
    return null;
  }
  // The access key is who a MinIO or R2 connection signs in as.
  if (params.engine === "minio" || params.engine === "r2") return params.accessKey || null;
  if (params.engine === "s3") return null;
  if (params.engine === "elasticsearch") {
    return params.auth.mode === "basic" ? params.auth.user || null : null;
  }
  const user = params.user?.trim();
  return user ? user : null;
}
