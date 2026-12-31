// New-connection modal — ported from the prototype's connect.jsx
// NewConnectionModal (spec §3.2): engine picker (3 cards), General / SSH
// tunnel section tabs (server engines only), SQLite file variant, and a
// Test connection / Save footer, all on the shared Modal primitive
// (scrim/Esc/focus handling).
//
// M12 Task 3 made the server forms fully real: the typed password (and SSH
// key passphrase / bastion password) are sent transiently to test/open and
// persisted to the OS keychain on Save (never to the registry file); the TLS
// dropdown carries its granular mode (`disable`/`prefer`/`require`/
// `verify-full`) through to the params; and the SSH tunnel section wires real
// `ssh` config (host/port/user + key/password/agent auth) so a connection can
// be reached through a bastion.
//
// State: a single `useReducer` (the M2 backlog refactor). Every params-relevant
// field edit resets the test verdict to idle in ONE place (the reducer's
// default case), with an explicit opt-out list of actions that must NOT reset
// it (switching the section tab, the verdict transitions themselves, the
// saving flag). Secrets live in the reducer too but are NEVER part of the saved
// params — they travel separately to the backend.
//
// This component is part of the slice's public surface alongside api.ts /
// state.ts — the workspaces connect screen mounts it directly (the modal is
// a connections concern; the screen that hosts it is not).

import { useEffect, useId, useReducer, useRef, useState, type KeyboardEvent } from "react";

import { isAppErrorPayload } from "../../../shared/api/error";
import { expandTilde, tildify, useHomeDir } from "../../../shared/homeDir";
import { useT } from "../../../shared/i18n/useT";
import type { BadgeEngine, Engine, Env } from "../../../shared/types";
import { Btn } from "../../../shared/ui/Btn";
import { Icon } from "../../../shared/ui/Icon";
import { IconBtn } from "../../../shared/ui/IconBtn";
import { InfoHint } from "../../../shared/ui/InfoHint";
import { ENV_COLOR, ENV_SWATCHES } from "../../../shared/ui/envColors";
import { Modal, ModalActions, ModalTitle } from "../../../shared/ui/Modal";
import { Select } from "../../../shared/ui/Select";
import { useToast } from "../../../shared/ui/toastContext";
import {
  connectionTest,
  type ConnectionParams,
  type ElasticAuth,
  type Jurisdiction,
  type PublicAddress,
  type SavedConnection,
  type SshAuth,
  type Protocol,
  type SshConfig,
  type TlsMode,
} from "../api";
import { pickCertificateFile, pickPrivateKeyFile, pickSqliteFile } from "../dialog";
import { bareHost, isR2Account, JURISDICTIONS, r2Endpoint, readR2Account } from "../r2";
import { useConnectionsStore } from "../state";
import type { ImportedConnection } from "../urlImport";
import { ImportUrlSheet } from "./ImportUrlSheet";
import "./NewConnectionModal.css";
import { EnginePager } from "./EnginePager";
import { OpenDataFileSheet } from "../../data_file/components/OpenDataFileSheet";
import { useOpenDataFile } from "../../data_file/open";

// The engines the picker offers, in the order it shows them, with their tile
// labels. The picker splits this list into pages of ten (`enginePages.ts`).
const ENGINES: { engine: BadgeEngine; label: string }[] = [
  { engine: "sqlite", label: "SQLite" },
  { engine: "mysql", label: "MySQL" },
  { engine: "postgres", label: "PostgreSQL" },
  { engine: "mssql", label: "SQL Server" },
  { engine: "redis", label: "Redis" },
  { engine: "dynamodb", label: "DynamoDB" },
  { engine: "mongodb", label: "MongoDB" },
  { engine: "cassandra", label: "Cassandra" },
  { engine: "clickhouse", label: "ClickHouse" },
  { engine: "typesense", label: "Typesense" },
  { engine: "consul", label: "Consul" },
  { engine: "minio", label: "MinIO" },
  { engine: "s3", label: "Amazon S3" },
  { engine: "r2", label: "R2" },
  { engine: "elasticsearch", label: "Elasticsearch" },
  { engine: "csv", label: "CSV" },
];
/** A saved connection can change engine, but not become a file. */
const EDIT_ENGINES = ENGINES.filter((e) => e.engine !== "csv");

/** AWS regions offered in the DynamoDB and S3 forms. */
const AWS_REGIONS = [
  "us-east-1",
  "us-east-2",
  "us-west-1",
  "us-west-2",
  "eu-central-1",
  "eu-west-1",
  "eu-west-2",
  "eu-north-1",
  "ap-south-1",
  "ap-southeast-1",
  "ap-southeast-2",
  "ap-northeast-1",
  "sa-east-1",
  "ca-central-1",
  "eu-west-3",
  "eu-south-1",
  "eu-south-2",
  "eu-central-2",
  "ap-east-1",
  "ap-south-2",
  "ap-northeast-2",
  "ap-northeast-3",
  "ap-southeast-3",
  "ap-southeast-4",
  "ca-west-1",
  "me-south-1",
  "me-central-1",
  "il-central-1",
  "af-south-1",
  "mx-central-1",
];

const DEFAULT_PORTS: Partial<Record<Engine, string>> = {
  postgres: "5432",
  mysql: "3306",
  mssql: "1433",
  redis: "6379",
  mongodb: "27017",
  cassandra: "9042",
  // ClickHouse (M25): the HTTP interface (the adapter speaks HTTP, not native
  // TCP 9000). Kept standard so the local Docker fixture works as-is.
  clickhouse: "8123",
  // Typesense (M30): the HTTP API port.
  typesense: "8108",
  // Consul: the HTTP API port. Choosing https moves it to 8501.
  consul: "8500",
  // MinIO: the S3 API port. 9001 is its web console.
  minio: "9000",
  // Elasticsearch: the REST API port. 9300 is between nodes.
  elasticsearch: "9200",
};

// The conventional superuser each engine ships with — prefilled into the User
// field so the common case is one click. Untouched switches re-default it (like
// the port); once the user edits the field it is left alone.
const DEFAULT_USERS: Partial<Record<Engine, string>> = {
  postgres: "postgres",
  mysql: "root",
  // SQL Server's built-in sysadmin login.
  mssql: "sa",
  // ClickHouse's built-in default user.
  clickhouse: "default",
};

/**
 * The environment picker's segmented choices (prototype connect.jsx
 * `CONN_ENVS`): the canonical {@link Env} ids plus their display label and the
 * Material icon shown in the segment. `short` is the EnvTag text (identical to
 * the id for all three).
 */
const CONN_ENVS: { id: Env; label: string; short: string; icon: string }[] = [
  { id: "dev", label: "Development", short: "dev", icon: "code" },
  { id: "staging", label: "Staging", short: "staging", icon: "science" },
  { id: "production", label: "Production", short: "production", icon: "public" },
];

const TLS_MODES: TlsMode[] = ["disable", "prefer", "require", "verify-full"];
type SshAuthMethod = SshAuth["method"];

/**
 * Footer status: idle → testing (spinner) → "Connection OK · <version>" or
 * an inline §5-style error sentence (backend message or local validation).
 */
type TestState =
  | { phase: "idle" }
  | { phase: "testing" }
  | { phase: "ok"; serverVersion: string }
  | { phase: "err"; message: string };

const IDLE: TestState = { phase: "idle" };

// -- Reducer ----------------------------------------------------------------

interface FormState {
  engine: Engine;
  section: "general" | "tunnel";
  name: string;
  /** Project label for grouping on the connect screen ("" ⇒ Ungrouped). */
  project: string;
  host: string;
  port: string;
  // True once the user edited the port — switching engines then keeps it.
  portTouched: boolean;
  db: string;
  user: string;
  // True once the user edited the username — switching engines then keeps it
  // (mirrors portTouched).
  userTouched: boolean;
  file: string;
  tls: TlsMode;
  // DynamoDB (M17). `ddbMode` toggles AWS vs a Local endpoint; `region` is the
  // AWS region (a label only in Local mode); `ddbEndpoint` is the DynamoDB Local
  // URL; `awsAuth` picks the credential mode; `awsProfile` / `awsAccessKeyId` are
  // its non-secret inputs (the secret access key reuses the `password` field).
  ddbMode: "aws" | "local";
  region: string;
  ddbEndpoint: string;
  awsAuth: "profile" | "keys";
  awsProfile: string;
  awsAccessKeyId: string;
  // MongoDB (M18). `mongoConnMode` toggles the Host/port form vs a single
  // connection-string field; `mongoUri` is the `mongodb://` / `mongodb+srv://`
  // string used in URI mode.
  mongoConnMode: "fields" | "uri";
  mongoUri: string;
  // Cassandra (M19). `datacenter` is the optional local datacenter for
  // token-aware routing (`dc1`); the contact points reuse `host`, the keyspace
  // reuses `db`, and the user/password/TLS fields are shared with the server
  // engines.
  datacenter: string;
  // Typesense (M30). `protocol` replaces the TLS-mode dropdown (Typesense has no
  // TLS negotiation, only an http/https scheme). The default collection reuses
  // `db` and the API key reuses `password` — it is a transient secret bound for
  // the keychain, exactly like a database password.
  protocol: Protocol;
  /** Typesense peers (comma-separated `host:port`) for the node table. */
  tsNodes: string;
  /** MinIO and R2: the identifier half of the key pair. The secret half is `password`. */
  accessKey: string;
  /** MinIO: the region requests are signed for. */
  s3Region: string;
  /** MinIO: the bucket goes in the path (true) or in front of the host. */
  pathStyle: boolean;
  /** Elasticsearch: what the sign-in is. The user reuses `user`, and the key or
   *  the password reuses `password`. */
  esAuth: ElasticAuth["mode"];
  /** Consul, MinIO and Elasticsearch over https: a PEM file with the CA that signed the server's certificate. */
  caCert: string;
  /** S3: only for temporary credentials. A secret, like `password`. */
  s3Token: string;
  /** S3: a VPC endpoint or a local stand-in. */
  s3Endpoint: string;
  /** R2: 32 characters; with the jurisdiction it makes the endpoint. */
  r2Account: string;
  r2Jurisdiction: Jurisdiction;
  /** S3 and R2: comma-separated, for a key that may not list buckets. */
  bucketNames: string;
  /** R2: at least one row, so there is always one to fill in. */
  r2Public: PublicAddress[];
  // Transient secrets — sent to the backend, never part of saved params.
  password: string;
  // A password or API key that came in on an imported URL (M34). It is kept
  // out of `password` so the input never displays a secret the user did not
  // type; `secrets()` falls back to it, so it still reaches the keychain on
  // save. Editing the password field clears it (see the `field` reducer case).
  importedSecret: string;
  // SSH tunnel.
  useSsh: boolean;
  sshHost: string;
  sshPort: string;
  sshUser: string;
  sshAuth: SshAuthMethod;
  sshKey: string;
  sshPassword: string;
  // Environment (m15 env picker). `env` is the chosen deployment env; `envColors`
  // is the per-env swatch (seeded from ENV_COLOR, overridable). Neither affects
  // whether the connection works, so editing them does NOT reset the test
  // verdict — they live on their own actions in the opt-out list.
  env: Env;
  envColors: Record<Env, string>;
  /**
   * Open this connection as a read-only workspace. Like the env picker it says
   * nothing about whether the connection *works*, so toggling it does not reset
   * the test verdict — the backend's `connection_test` is a read either way.
   */
  readOnly: boolean;
  // Footer.
  test: TestState;
  saving: boolean;
}

const INITIAL: FormState = {
  engine: "postgres",
  section: "general",
  name: "",
  project: "",
  host: "localhost",
  port: "5432",
  portTouched: false,
  db: "",
  user: "postgres",
  userTouched: false,
  file: "",
  tls: "disable",
  ddbMode: "aws",
  region: "eu-central-1",
  ddbEndpoint: "http://localhost:8000",
  awsAuth: "profile",
  awsProfile: "default",
  awsAccessKeyId: "",
  mongoConnMode: "fields",
  mongoUri: "mongodb://localhost:27017",
  datacenter: "dc1",
  protocol: "http",
  tsNodes: "",
  accessKey: "",
  s3Region: "",
  pathStyle: true,
  caCert: "",
  esAuth: "apiKey",
  s3Token: "",
  s3Endpoint: "",
  r2Account: "",
  r2Jurisdiction: "default",
  bucketNames: "",
  r2Public: [{ bucket: "", address: "" }],
  password: "",
  importedSecret: "",
  useSsh: false,
  sshHost: "",
  sshPort: "22",
  sshUser: "",
  sshAuth: "key",
  sshKey: "~/.ssh/id_ed25519",
  sshPassword: "",
  env: "dev",
  envColors: { ...ENV_COLOR },
  readOnly: false,
  test: IDLE,
  saving: false,
};

type Action =
  // A single generic field edit. Listed in the reducer's default branch, so it
  // ALWAYS resets the test verdict (a green "OK" must describe current values).
  | { type: "field"; patch: Partial<FormState> }
  // Edits that must NOT reset the verdict (the explicit opt-out list).
  | { type: "section"; section: FormState["section"] }
  | { type: "saving"; saving: boolean }
  | { type: "test"; test: TestState }
  // Env picker: choosing an env / recoloring it does not change the params, so
  // it never invalidates the test verdict.
  | { type: "env"; env: Env }
  | { type: "envColor"; color: string }
  // Read-only is a session policy, not a param — it cannot make a working
  // connection fail, so it stays out of the verdict-resetting path too.
  | { type: "readOnly"; readOnly: boolean }
  // Project label is connect-screen metadata — never invalidates the verdict.
  | { type: "project"; project: string }
  // Engine switch: resets section + auto-fills the default port when untouched.
  | { type: "engine"; engine: Engine };

function reducer(state: FormState, action: Action): FormState {
  switch (action.type) {
    // -- opt-out list: these do NOT reset the test verdict ------------------
    case "section":
      return { ...state, section: action.section };
    case "saving":
      return { ...state, saving: action.saving };
    case "test":
      return { ...state, test: action.test };
    case "env":
      return { ...state, env: action.env };
    case "readOnly":
      return { ...state, readOnly: action.readOnly };
    case "project":
      return { ...state, project: action.project };
    case "envColor":
      // Recolor only the currently-selected env (prototype `setEnvColors`).
      return { ...state, envColors: { ...state.envColors, [state.env]: action.color } };
    case "engine": {
      const defaultPort = DEFAULT_PORTS[action.engine];
      return {
        ...state,
        engine: action.engine,
        section: "general",
        port: defaultPort !== undefined && !state.portTouched ? defaultPort : state.port,
        user: !state.userTouched ? (DEFAULT_USERS[action.engine] ?? "") : state.user,
        // "Datacenter" means two things: Cassandra's local datacenter, which
        // defaults to dc1, and Consul's, where empty means the agent's own.
        datacenter:
          action.engine === "consul"
            ? ""
            : state.engine === "consul"
              ? INITIAL.datacenter
              : state.datacenter,
        // Consul's default port depends on the scheme, so start from http.
        protocol: ["consul", "minio", "elasticsearch"].includes(action.engine)
          ? "http"
          : state.protocol,
        test: IDLE,
      };
    }
    // -- everything else is a params-relevant edit → reset the verdict ------
    case "field": {
      const next = { ...state, ...action.patch, test: IDLE };
      // Typing in the password field replaces an imported secret: what the user
      // can see always wins over what they cannot.
      if ("password" in action.patch && !("importedSecret" in action.patch)) {
        next.importedSecret = "";
      }
      return next;
    }
  }
}

/** Derive the form state from an existing saved connection (edit mode). Secrets
 *  are NOT prefilled — they live in the keychain; leaving the password blank
 *  keeps the stored secret (the backend only overwrites when a non-empty secret
 *  is supplied). */
function formStateFromConnection(c: SavedConnection): FormState {
  const p = c.params;
  const base: FormState = {
    ...INITIAL,
    engine: c.engine,
    name: c.name,
    project: c.project ?? "",
    env: c.env,
    readOnly: c.readOnly ?? false,
    portTouched: true,
    userTouched: true,
    envColors: { ...ENV_COLOR, [c.env]: c.color ?? ENV_COLOR[c.env] },
  };
  if (p.engine === "sqlite") {
    return { ...base, file: p.path };
  }
  if (p.engine === "dynamodb") {
    return {
      ...base,
      ddbMode: p.endpoint ? "local" : "aws",
      region: p.region,
      ddbEndpoint: p.endpoint ?? INITIAL.ddbEndpoint,
      awsAuth: p.auth.mode,
      awsProfile: p.auth.mode === "profile" ? p.auth.profile : INITIAL.awsProfile,
      awsAccessKeyId: p.auth.mode === "keys" ? p.auth.accessKeyId : "",
    };
  }
  if (p.engine === "mongodb") {
    return {
      ...base,
      mongoConnMode: p.uri ? "uri" : "fields",
      mongoUri: p.uri ?? INITIAL.mongoUri,
      host: p.host,
      port: String(p.port),
      db: p.database ?? "",
      user: p.user ?? "",
      tls: p.tlsMode,
    };
  }
  if (p.engine === "cassandra") {
    return {
      ...base,
      host: p.contactPoints,
      port: String(p.port),
      db: p.keyspace ?? "",
      datacenter: p.localDatacenter ?? "",
      user: p.user ?? "",
      tls: p.tlsMode,
    };
  }
  // S3: no secret is prefilled; blank fields keep the stored pair.
  if (p.engine === "s3") {
    return {
      ...base,
      region: p.region,
      awsAuth: p.auth.mode,
      awsProfile: p.auth.mode === "profile" ? p.auth.profile : INITIAL.awsProfile,
      awsAccessKeyId: p.auth.mode === "keys" ? p.auth.accessKeyId : "",
      s3Endpoint: p.endpoint ?? "",
      bucketNames: (p.buckets ?? []).join(", "),
    };
  }
  // R2: the secret is NOT prefilled; a blank field keeps the stored one.
  if (p.engine === "r2") {
    return {
      ...base,
      accessKey: p.accessKey,
      r2Account: p.accountId,
      r2Jurisdiction: p.jurisdiction,
      bucketNames: (p.buckets ?? []).join(", "),
      r2Public: p.publicAddresses?.length ? p.publicAddresses : INITIAL.r2Public,
    };
  }
  const sshFields = p.ssh
    ? {
        useSsh: true,
        sshHost: p.ssh.host,
        sshPort: String(p.ssh.port),
        sshUser: p.ssh.user,
        sshAuth: p.ssh.auth.method,
        sshKey: p.ssh.auth.method === "key" ? p.ssh.auth.keyPath : INITIAL.sshKey,
      }
    : {};
  if (p.engine === "redis") {
    return {
      ...base,
      host: p.host,
      port: String(p.port),
      db: String(p.dbIndex),
      user: p.user ?? "",
      tls: p.tlsMode,
      ...sshFields,
    };
  }
  // Typesense (M30): no user, no TLS mode. The API key is NOT prefilled — it
  // lives in the keychain and the blank field means "keep the stored key".
  if (p.engine === "typesense") {
    return {
      ...base,
      protocol: p.protocol,
      host: p.host,
      port: String(p.port),
      db: p.defaultCollection ?? "",
      tsNodes: p.nodes ?? "",
      ...sshFields,
    };
  }
  // Consul: no user, no TLS mode, no database. The ACL token is NOT prefilled —
  // it lives in the keychain and the blank field means "keep the stored token".
  if (p.engine === "consul") {
    return {
      ...base,
      protocol: p.protocol,
      host: p.host,
      port: String(p.port),
      datacenter: p.datacenter ?? "",
      caCert: p.caCert ?? "",
      ...sshFields,
    };
  }
  // MinIO: the secret key is NOT prefilled; a blank field keeps the stored one.
  if (p.engine === "minio") {
    return {
      ...base,
      protocol: p.protocol,
      host: p.host,
      port: String(p.port),
      s3Region: p.region ?? "",
      accessKey: p.accessKey,
      pathStyle: p.pathStyle,
      caCert: p.caCert ?? "",
      ...sshFields,
    };
  }
  // Elasticsearch: the key or password is NOT prefilled; a blank field keeps the
  // stored one.
  if (p.engine === "elasticsearch") {
    return {
      ...base,
      protocol: p.protocol,
      host: p.host,
      port: String(p.port),
      esAuth: p.auth.mode,
      user: p.auth.mode === "basic" ? p.auth.user : "",
      caCert: p.caCert ?? "",
      ...sshFields,
    };
  }
  return {
    ...base,
    host: p.host,
    port: String(p.port),
    db: p.database ?? "",
    user: p.user ?? "",
    tls: p.tlsMode,
    ...sshFields,
  };
}

interface NewConnectionModalProps {
  onClose: () => void;
  /** When set, the modal edits this saved connection (prefilled, saved back to
   *  the same id) instead of creating a new one. */
  edit?: SavedConnection;
}

/** Project picker (ported from the prototype's ProjectField): a dropdown of
 *  "Ungrouped" + known project labels, with an inline "New project…" add. */
function ProjectField({
  value,
  onChange,
  known,
}: {
  value: string;
  onChange: (value: string) => void;
  known: string[];
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState("");
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        setOpen(false);
        setAdding(false);
      }
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [open]);

  const commitNew = () => {
    const v = draft.trim();
    if (v) onChange(v);
    setAdding(false);
    setDraft("");
    setOpen(false);
  };
  // A value the user typed that isn't in the known list yet (shown as selected).
  const isNew = value !== "" && !known.includes(value);

  return (
    // A <div>, NOT a <label>: a <label> forwards clicks on any inner element to
    // its first control (the select button), which would re-toggle the dropdown
    // shut when you click "New project…".
    <div className="form-field">
      <span className="form-field-label">Project</span>
      <div className="proj-select" ref={ref}>
        <button type="button" className="proj-select-btn" onClick={() => setOpen((o) => !o)}>
          <Icon
            name={value ? "folder" : "folder_off"}
            size={13}
            style={{ color: value ? "var(--accent)" : "var(--text-faint)" }}
          />
          <span className={"proj-select-val" + (value ? "" : " empty")}>
            {value || "Ungrouped"}
          </span>
          <Icon name="expand_more" size={14} style={{ color: "var(--text-faint)" }} />
        </button>
        {open ? (
          <div className="proj-dd">
            <button
              type="button"
              className={"proj-dd-item" + (!value ? " on" : "")}
              onClick={() => {
                onChange("");
                setOpen(false);
              }}
            >
              <Icon name="folder_off" size={13} /> Ungrouped
            </button>
            {known.map((p) => (
              <button
                key={p}
                type="button"
                className={"proj-dd-item" + (value === p ? " on" : "")}
                onClick={() => {
                  onChange(p);
                  setOpen(false);
                }}
              >
                <Icon name="folder" size={13} style={{ color: "var(--accent)" }} /> {p}
              </button>
            ))}
            {isNew ? (
              <div className="proj-dd-item on">
                <Icon name="folder" size={13} style={{ color: "var(--accent)" }} /> {value}
              </div>
            ) : null}
            <div className="proj-dd-sep" />
            {adding ? (
              <div className="proj-dd-add">
                <input
                  autoFocus
                  value={draft}
                  placeholder={t("conn.project.newPlaceholder")}
                  spellCheck={false}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") commitNew();
                    if (e.key === "Escape") {
                      e.preventDefault();
                      setAdding(false);
                    }
                  }}
                />
                <button type="button" className="proj-dd-addbtn" onClick={commitNew}>
                  <Icon name="check" size={14} />
                </button>
              </div>
            ) : (
              <button
                type="button"
                className="proj-dd-item create"
                onClick={() => {
                  setAdding(true);
                  setDraft("");
                }}
              >
                <Icon name="add" size={13} /> New project…
              </button>
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function NewConnectionModal({ onClose, edit }: NewConnectionModalProps) {
  const t = useT();
  const home = useHomeDir();
  const [state, dispatch] = useReducer(reducer, edit ? formStateFromConnection(edit) : INITIAL);
  const nameRef = useRef<HTMLInputElement>(null);
  const {
    engine,
    section,
    name,
    project,
    host,
    port,
    db,
    user,
    file,
    tls,
    ddbMode,
    region,
    ddbEndpoint,
    awsAuth,
    awsProfile,
    awsAccessKeyId,
    mongoConnMode,
    mongoUri,
    datacenter,
    protocol,
    tsNodes,
    accessKey,
    s3Region,
    pathStyle,
    caCert,
    esAuth,
    s3Token,
    s3Endpoint,
    r2Account,
    r2Jurisdiction,
    bucketNames,
    r2Public,
    password,
    importedSecret,
    useSsh,
    sshHost,
    sshPort,
    sshUser,
    sshAuth,
    sshKey,
    sshPassword,
    env,
    envColors,
    readOnly,
    test: testState,
    saving,
  } = state;

  // The chosen env's color — drives the env tag, the swatch active ring, and
  // the color persisted on the saved connection.
  const envColor = envColors[env];

  const saveConnection = useConnectionsStore((s) => s.save);
  const removeConnection = useConnectionsStore((s) => s.remove);
  // Existing project labels (for the ProjectField dropdown).
  const savedConnections = useConnectionsStore((s) => s.savedConnections);
  const knownProjects = [
    ...new Set(savedConnections.map((c) => c.project).filter((p): p is string => !!p)),
  ].sort((a, b) => a.localeCompare(b));
  const toast = useToast();
  // Two-click delete confirm (edit mode only) — destructive, so the first click
  // arms it and the second removes.
  const [confirmDelete, setConfirmDelete] = useState(false);
  const sshToggleId = useId();
  const envLabelId = useId();
  const protocolLabelId = useId();

  // Convenience: a params-relevant field edit (resets the verdict).
  const field = (patch: Partial<FormState>) => dispatch({ type: "field", patch });

  // "Import URL": the paste sheet is a separate modal (it stacks on top of
  // this one), so this only holds whether it is open.
  const [impOpen, setImpOpen] = useState(false);

  /**
   * Fill the form from a parsed connection string (see `../urlImport`).
   *
   * Only what the paste actually carried is written, so a partial URL never
   * blanks a field the user already filled — and importing the same string
   * twice is idempotent. The one value that does not land in a form field is
   * the password: it goes to `importedSecret`, which reaches the keychain on
   * save but is never rendered.
   */
  const applyImport = (p: ImportedConnection) => {
    // Switch the engine through its own action first, so the new engine's
    // default user and port land before the URL's own values overwrite them.
    dispatch({ type: "engine", engine: p.engine });
    const secret = p.password ?? p.apiKey;
    field({
      ...(p.host ? { host: p.host } : {}),
      ...(p.port ? { port: p.port, portTouched: true } : {}),
      ...(p.db ? { db: p.db } : {}),
      ...(p.file ? { file: p.file } : {}),
      ...(p.user ? { user: p.user, userTouched: true } : {}),
      ...(p.tls ? { tls: p.tls } : {}),
      ...(p.datacenter ? { datacenter: p.datacenter } : {}),
      // Typesense has no TLS negotiation — the scheme *is* the protocol.
      ...(["typesense", "consul", "minio", "elasticsearch"].includes(p.engine)
        ? { protocol: p.scheme === "https" ? "https" : "http" }
        : {}),
      ...(p.engine === "minio" && p.user ? { accessKey: p.user } : {}),
      ...(p.engine === "elasticsearch"
        ? { esAuth: p.apiKey || !p.user ? ("apiKey" as const) : ("basic" as const) }
        : {}),
      // Mongo keeps the URI verbatim, which only means anything in URI mode.
      ...(p.uri ? { mongoUri: p.uri, mongoConnMode: "uri" as const } : {}),
      // Secrets never enter the form as plaintext: the password input keeps
      // showing whatever the user typed (nothing), and this rides along to the
      // keychain instead. See `secrets()`.
      ...(secret ? { importedSecret: secret } : {}),
      // Name it after what it points at, unless the user already named it.
      ...(name.trim() || !(p.db || p.host) ? {} : { name: p.db || p.host || "" }),
      section: "general",
    });
    toast(
      "Filled from " +
        (p.kv ? "connection string" : p.scheme + ":// URL") +
        (p.password ? " · password held in the keychain" : "") +
        (p.apiKey ? " · API key held in the keychain" : ""),
      "ok",
    );
  };

  // ARIA tabs wiring (tab ↔ tabpanel) plus refs for arrow-key focus moves.
  const tabsBaseId = useId();
  const generalTabId = tabsBaseId + "-tab-general";
  const tunnelTabId = tabsBaseId + "-tab-tunnel";
  const generalPanelId = tabsBaseId + "-panel-general";
  const tunnelPanelId = tabsBaseId + "-panel-tunnel";
  const generalTabRef = useRef<HTMLButtonElement>(null);
  const tunnelTabRef = useRef<HTMLButtonElement>(null);

  // Left/Right arrows move between the two tabs (selection follows focus,
  // per the ARIA tabs pattern); with exactly two tabs both arrows toggle.
  const onTablistKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const next = section === "general" ? "tunnel" : "general";
    dispatch({ type: "section", section: next });
    (next === "general" ? generalTabRef : tunnelTabRef).current?.focus();
  };

  const isFileBased = engine === "sqlite";
  // Redis (REDIS_SPEC §1): a numbered logical db (0–15) in place of a relational
  // database name, and an optional ACL user (the Redis `default` user otherwise).
  const isRedis = engine === "redis";
  // DynamoDB (M17): its own AWS/Local + region + credential form; no SSH tab.
  const isDynamo = engine === "dynamodb";
  // MongoDB (M18): its own Host/port ⇄ Connection string form; no SSH tab.
  const isMongo = engine === "mongodb";
  // Cassandra (M19): contact points + native port + optional keyspace + local
  // datacenter; no SSH tab (the driver discovers the ring).
  const isCassandra = engine === "cassandra";
  // ClickHouse (M25): a columnar OLAP store over the shared host/port + SSH form
  // (like SQL Server); an OLAP form-note, a `default`-placeholder Database field.
  const isClickHouse = engine === "clickhouse";
  // Typesense (M30): a search engine, so the generic SQL field set is wrong for
  // it (Task 5b). Its General panel is its own — Protocol segmented control,
  // Host, Port, Default collection, API key — with no User, Password or TLS
  // mode. The SSH tunnel tab is shared, since private nodes are commonly
  // reached through a bastion.
  const isTypesense = engine === "typesense";
  // Consul: its own field set too — Protocol, Host, Port, Datacenter, ACL
  // token and (for https) a CA certificate. No database, user, password or
  // TLS mode, because Consul has none of them. The SSH tunnel tab is shared.
  const isConsul = engine === "consul";
  // MinIO: Protocol, Host, Port, Region, the key pair and how buckets are
  // addressed. The SSH tunnel tab is shared.
  const isMinio = engine === "minio";
  // Elasticsearch: Protocol, Host, Port, how to sign in and (for https) a CA
  // certificate. No database and no TLS mode. The SSH tunnel tab is shared.
  const isElastic = engine === "elasticsearch";
  // Cloudflare R2: its own form. The endpoint is built from the account ID and
  // the jurisdiction, so there is no host or port, and no tunnel.
  const isR2 = engine === "r2";
  // Amazon S3: a region and a way to sign in. No host, and no tunnel.
  const isS3 = engine === "s3";
  const setPublic = (i: number, patch: Partial<PublicAddress>) =>
    field({ r2Public: r2Public.map((p, j) => (j === i ? { ...p, ...patch } : p)) });

  // A CSV has nothing to fill in here: its tile opens the data-file sheet over
  // the form, and cancelling that comes back to the form as it was.
  const [dataFileOpen, setDataFileOpen] = useState(false);
  const openDataFile = useOpenDataFile();
  const pickEngine = (next: BadgeEngine) => {
    if (next === "csv") setDataFileOpen(true);
    else dispatch({ type: "engine", engine: next });
  };

  /**
   * Build the SSH config for the params (no secrets — those travel separately),
   * or a §5-style sentence naming the first missing SSH field. Only called for
   * server engines with the tunnel enabled.
   */
  const buildSsh = (): { ssh: SshConfig } | { error: string } => {
    if (!sshHost.trim()) return { error: "SSH host is required" };
    const sshPortNumber = Number(sshPort.trim());
    if (!Number.isInteger(sshPortNumber) || sshPortNumber < 1 || sshPortNumber > 65535) {
      return { error: "SSH port must be a number between 1 and 65535" };
    }
    if (!sshUser.trim()) return { error: "SSH user is required" };
    let auth: SshAuth;
    if (sshAuth === "key") {
      if (!sshKey.trim()) return { error: "SSH private key path is required" };
      auth = { method: "key", keyPath: sshKey.trim() };
    } else if (sshAuth === "password") {
      auth = { method: "password" };
    } else {
      auth = { method: "agent" };
    }
    return {
      ssh: { host: sshHost.trim(), port: sshPortNumber, user: sshUser.trim(), auth },
    };
  };

  /**
   * Validate the current form into wire params, or a §5-style sentence naming
   * the first missing field.
   */
  const buildParams = (): { params: ConnectionParams } | { error: string } => {
    if (engine === "sqlite") {
      if (!file.trim()) return { error: "Database file is required" };
      return { params: { engine: "sqlite", path: file.trim() } };
    }
    // DynamoDB (M17): region + credential mode + an optional Local endpoint. No
    // host/port/database/TLS/SSH. The secret access key (keys auth) is a secret
    // and travels via `secrets()`, never in params.
    if (engine === "dynamodb") {
      if (!region.trim()) return { error: "Region is required" };
      if (ddbMode === "local" && !ddbEndpoint.trim()) {
        return { error: "Endpoint URL is required for a Local connection" };
      }
      const auth =
        awsAuth === "profile"
          ? { mode: "profile" as const, profile: awsProfile.trim() || "default" }
          : { mode: "keys" as const, accessKeyId: awsAccessKeyId.trim() };
      if (auth.mode === "keys" && !auth.accessKeyId) {
        return { error: "Access key ID is required" };
      }
      return {
        params: {
          engine: "dynamodb",
          region: region.trim(),
          ...(ddbMode === "local" ? { endpoint: ddbEndpoint.trim() } : {}),
          auth,
        },
      };
    }
    // MongoDB (M18): connection-string mode validates only the URI; host/port
    // mode validates host + port and carries the discrete fields. The password
    // (either mode) is a secret and travels via `secrets()`, never in params.
    if (engine === "mongodb") {
      if (mongoConnMode === "uri") {
        const uri = mongoUri.trim();
        if (!uri) return { error: "Connection string is required" };
        if (!uri.startsWith("mongodb://") && !uri.startsWith("mongodb+srv://")) {
          return { error: "Connection string must start with mongodb:// or mongodb+srv://" };
        }
        return {
          params: {
            engine: "mongodb",
            uri,
            host: host.trim() || "localhost",
            port: Number(port.trim()) || 27017,
            tlsMode: tls,
          },
        };
      }
      if (!host.trim()) return { error: "Host is required" };
      const mongoPort = Number(port.trim());
      if (!Number.isInteger(mongoPort) || mongoPort < 1 || mongoPort > 65535) {
        return { error: "Port must be a number between 1 and 65535" };
      }
      return {
        params: {
          engine: "mongodb",
          host: host.trim(),
          port: mongoPort,
          ...(db.trim() ? { database: db.trim() } : {}),
          ...(user.trim() ? { user: user.trim() } : {}),
          tlsMode: tls,
        },
      };
    }
    // Cassandra (M19): contact points (host or comma-separated hosts) + native
    // port, an optional keyspace + local datacenter, and an optional auth user.
    // The password is a secret and travels via `secrets()`, never in params.
    if (engine === "cassandra") {
      if (!host.trim()) return { error: "Contact points are required" };
      const cassPort = Number(port.trim());
      if (!Number.isInteger(cassPort) || cassPort < 1 || cassPort > 65535) {
        return { error: "Port must be a number between 1 and 65535" };
      }
      return {
        params: {
          engine: "cassandra",
          contactPoints: host.trim(),
          port: cassPort,
          ...(db.trim() ? { keyspace: db.trim() } : {}),
          ...(datacenter.trim() ? { localDatacenter: datacenter.trim() } : {}),
          ...(user.trim() ? { user: user.trim() } : {}),
          tlsMode: tls,
        },
      };
    }
    const buckets = bucketNames.split(/[\s,]+/).filter(Boolean);
    // S3: the secret access key and the session token travel via `secrets()`.
    if (engine === "s3") {
      const auth =
        awsAuth === "profile"
          ? { mode: "profile" as const, profile: awsProfile.trim() || "default" }
          : { mode: "keys" as const, accessKeyId: awsAccessKeyId.trim() };
      if (auth.mode === "keys" && !auth.accessKeyId) {
        return { error: "Access key ID is required" };
      }
      if (auth.mode === "keys" && s3Token.trim() && !password.trim()) {
        return { error: "Enter the secret access key with its session token" };
      }
      return {
        params: {
          engine: "s3",
          region: region.trim(),
          auth,
          ...(s3Endpoint.trim() ? { endpoint: s3Endpoint.trim() } : {}),
          ...(buckets.length ? { buckets } : {}),
        },
      };
    }
    // R2: the secret access key travels via `secrets()`, never in params.
    if (engine === "r2") {
      if (!isR2Account(r2Account)) {
        return { error: "Account ID is 32 letters and digits, from the R2 overview page" };
      }
      if (!accessKey.trim()) return { error: "Access key ID is required" };
      const rows = r2Public.map((p) => ({ bucket: p.bucket.trim(), address: bareHost(p.address) }));
      if (rows.some((p) => !p.bucket !== !p.address)) {
        return { error: "A public address needs both the bucket and the address" };
      }
      const publicAddresses = rows.filter((p) => p.bucket);
      return {
        params: {
          engine: "r2",
          accountId: r2Account,
          jurisdiction: r2Jurisdiction,
          accessKey: accessKey.trim(),
          ...(buckets.length ? { buckets } : {}),
          ...(publicAddresses.length ? { publicAddresses } : {}),
        },
      };
    }

    if (!host.trim()) return { error: "Host is required" };
    const portNumber = Number(port.trim());
    if (!Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65535) {
      return { error: "Port must be a number between 1 and 65535" };
    }

    let ssh: SshConfig | undefined;
    if (useSsh) {
      const built = buildSsh();
      if ("error" in built) return { error: built.error };
      ssh = built.ssh;
    }

    // Redis (M13) is key-value, not relational: `db` is the numbered logical
    // db index (0–15) rather than a database name, and the ACL user is
    // optional. The dedicated Redis form fields land with the renderer slice
    // (Tasks 2–4); this branch keeps the params shape type-correct meanwhile.
    if (engine === "redis") {
      const dbIndex = Number(db.trim() || "0");
      if (!Number.isInteger(dbIndex) || dbIndex < 0 || dbIndex > 15) {
        return { error: "DB index must be a number between 0 and 15" };
      }
      return {
        params: {
          engine: "redis",
          host: host.trim(),
          port: portNumber,
          dbIndex,
          ...(user.trim() ? { user: user.trim() } : {}),
          tlsMode: tls,
          ...(ssh ? { ssh } : {}),
        },
      };
    }

    // Typesense (M30): protocol + host + port + an optional default collection.
    // No user and no TLS mode — the API key is a secret and travels via
    // `secrets()`, never in params.
    if (engine === "typesense") {
      return {
        params: {
          engine: "typesense",
          protocol,
          host: host.trim(),
          port: portNumber,
          ...(db.trim() ? { defaultCollection: db.trim() } : {}),
          ...(tsNodes.trim() ? { nodes: tsNodes.trim() } : {}),
          ...(ssh ? { ssh } : {}),
        },
      };
    }

    // Consul: protocol + host + port, an optional datacenter and, for https, an
    // optional CA certificate. The ACL token is a secret and travels via
    // `secrets()`, never in params.
    if (engine === "consul") {
      return {
        params: {
          engine: "consul",
          protocol,
          host: host.trim(),
          port: portNumber,
          ...(datacenter.trim() ? { datacenter: datacenter.trim() } : {}),
          ...(protocol === "https" && caCert.trim() ? { caCert: caCert.trim() } : {}),
          ...(ssh ? { ssh } : {}),
        },
      };
    }

    // MinIO: the secret key travels via `secrets()`, never in params.
    if (engine === "minio") {
      if (!accessKey.trim()) return { error: "Access key is required for MinIO" };
      return {
        params: {
          engine: "minio",
          protocol,
          host: host.trim(),
          port: portNumber,
          ...(s3Region.trim() ? { region: s3Region.trim() } : {}),
          accessKey: accessKey.trim(),
          pathStyle,
          ...(protocol === "https" && caCert.trim() ? { caCert: caCert.trim() } : {}),
          ...(ssh ? { ssh } : {}),
        },
      };
    }

    // Elasticsearch: the key or password travels via `secrets()`, never in
    // params. An edit may leave it blank to keep the stored one, unless it now
    // signs in another way: then the stored one is the wrong kind.
    if (engine === "elasticsearch") {
      const before = edit?.params.engine === "elasticsearch" ? edit.params.auth.mode : null;
      if (esAuth === "basic" && !user.trim()) return { error: "User is required" };
      if (esAuth !== "none" && before !== esAuth && !password && !importedSecret) {
        return { error: esAuth === "apiKey" ? "API key is required" : "Password is required" };
      }
      return {
        params: {
          engine: "elasticsearch",
          protocol,
          host: host.trim(),
          port: portNumber,
          auth: esAuth === "basic" ? { mode: "basic", user: user.trim() } : { mode: esAuth },
          ...(protocol === "https" && caCert.trim() ? { caCert: caCert.trim() } : {}),
          ...(ssh ? { ssh } : {}),
        },
      };
    }

    // Postgres and SQL Server each bind a connection to ONE database with no
    // in-session switch, so a blank database strands the user in the login's
    // default db (libpq's username-default for Postgres; `master` for SQL Server
    // `sa`), which can't reach the intended database's schemas/tables. Require
    // it. MySQL stays optional (schema == database there; the adapter qualifies
    // every reference).
    if (engine === "postgres" && !db.trim()) {
      return { error: "Database is required for PostgreSQL" };
    }
    if (engine === "mssql" && !db.trim()) {
      return { error: "Database is required for SQL Server" };
    }

    // database + user are optional (MySQL: no default schema / default user;
    // Postgres handled above). Omit when blank.
    return {
      params: {
        engine,
        host: host.trim(),
        port: portNumber,
        ...(db.trim() ? { database: db.trim() } : {}),
        ...(user.trim() ? { user: user.trim() } : {}),
        tlsMode: tls,
        ...(ssh ? { ssh } : {}),
      },
    };
  };

  /** The transient secrets to send with test/save (empty strings → omitted). */
  const secrets = (): { password?: string; sshSecret?: string } => ({
    // A typed password wins; an imported one is the fallback so a URL's
    // credential still reaches the keychain without ever being displayed.
    // S3's session token is only valid with its secret, so the two are kept as
    // one keychain entry: the token on a second line.
    password:
      (isS3 && password && s3Token.trim() ? password.trim() + "\n" + s3Token.trim() : password) ||
      importedSecret ||
      undefined,
    // The SSH secret only applies when tunnelling with password/key auth.
    sshSecret: useSsh && sshAuth === "password" ? sshPassword || undefined : undefined,
  });

  const test = async () => {
    const built = buildParams();
    if ("error" in built) {
      dispatch({ type: "test", test: { phase: "err", message: built.error } });
      return;
    }
    dispatch({ type: "test", test: { phase: "testing" } });
    try {
      // `edit?.id` lets the backend fall back to this entry's keychain secret:
      // the secret field is intentionally blank in edit mode, so without it the
      // test would authenticate with nothing.
      const info = await connectionTest(built.params, secrets(), edit?.id);
      dispatch({ type: "test", test: { phase: "ok", serverVersion: info.serverVersion } });
    } catch (error) {
      if (isAppErrorPayload(error)) {
        // Real backend verdict — exact message, inline per spec §5.
        dispatch({ type: "test", test: { phase: "err", message: error.message } });
      } else {
        // Plain browser dev: no Tauri IPC at all.
        dispatch({ type: "test", test: IDLE });
        toast("Test connection requires the desktop app", "info");
      }
    }
  };

  const save = async () => {
    if (!name.trim()) {
      dispatch({ type: "test", test: { phase: "err", message: "Name is required" } });
      return;
    }
    const built = buildParams();
    if ("error" in built) {
      dispatch({ type: "test", test: { phase: "err", message: built.error } });
      return;
    }
    dispatch({ type: "saving", saving: true });
    try {
      // The env picker (m15) carries the chosen env + its color onto the saved
      // connection: the EnvTag/dot read `env`, and the workspace tile reads
      // `color` (falling back to the auto-cycle palette when absent — it never
      // is here). Secrets travel to the OS keychain via the store, never to the
      // registry file.
      await saveConnection(
        {
          // Editing reuses the existing id so the backend updates in place
          // (keeping created_at + the keychain secret); "" creates a new entry.
          id: edit ? edit.id : "",
          name: name.trim(),
          engine,
          params: built.params,
          env,
          color: envColor,
          ...(project.trim() ? { project: project.trim() } : {}),
          // Only sent when on: the Rust side omits a false flag from the
          // registry file, so writable connections keep their current JSON.
          ...(readOnly ? { readOnly: true } : {}),
        },
        secrets(),
      );
    } catch (error) {
      if (isAppErrorPayload(error)) toast(error.message, "err");
      else toast("Saving connections requires the desktop app", "info");
      dispatch({ type: "saving", saving: false });
      return;
    }
    toast("Connection “" + name.trim() + "” saved", "ok");
    onClose();
  };

  // Delete the connection being edited (removes it + its keychain secrets). The
  // first click arms (confirmDelete); this runs on the second.
  const remove = async () => {
    if (!edit) return;
    try {
      await removeConnection(edit.id);
    } catch (error) {
      if (isAppErrorPayload(error)) toast(error.message, "err");
      else toast("Deleting connections requires the desktop app", "info");
      return;
    }
    toast("Connection “" + edit.name + "” deleted", "ok");
    onClose();
  };

  const browseDatabaseFile = async () => {
    try {
      const path = await pickSqliteFile();
      if (path !== null) field({ file: path });
    } catch (error) {
      if (isAppErrorPayload(error)) toast(error.message, "err");
      else toast("Native file dialog requires the desktop app", "info");
    }
  };

  const browseCaFile = async () => {
    try {
      const path = await pickCertificateFile();
      if (path !== null) field({ caCert: path });
    } catch (error) {
      if (isAppErrorPayload(error)) toast(error.message, "err");
      else toast("Native file dialog requires the desktop app", "info");
    }
  };

  const browseKeyFile = async () => {
    try {
      const path = await pickPrivateKeyFile();
      // The key path is a params field (it is stored), so reset the verdict.
      if (path !== null) field({ sshKey: path });
    } catch (error) {
      if (isAppErrorPayload(error)) toast(error.message, "err");
      else toast("Native file dialog requires the desktop app", "info");
    }
  };

  return (
    <>
      <Modal
        label={edit ? "Edit connection" : "New connection"}
        onClose={onClose}
        initialFocusRef={nameRef}
      >
        <ModalTitle>
          <span>{edit ? t("connect.edit") : t("connect.new")}</span>
          {/* A chip in the title row rather than a field in the form: it is a
              one-bit policy for the whole connection, not another parameter,
              and the form has no vertical room to spare. `margin-left: auto`
              on the first chip parks the pair at the right end of the row; the
              info hint carries the explanation a label would have cost three
              lines to print.

              The pill is a SPAN wrapping two controls, not one button: the hint
              is focusable in its own right (that is how it opens by keyboard),
              and a focusable element nested inside a <button> is both invalid
              and unreachable by Tab. So the border/fill live on the wrapper and
              the toggle inside it is borderless — one pill on screen, two
              properly separate controls in the accessibility tree. */}
          <span className={"conn-ro-chip" + (readOnly ? " on" : "")}>
            <button
              type="button"
              className="conn-ro-toggle"
              aria-pressed={readOnly}
              onClick={() => dispatch({ type: "readOnly", readOnly: !readOnly })}
              title={t("conn.readOnly.hint")}
            >
              <Icon name={readOnly ? "lock" : "lock_open"} size={13} />
              {t("conn.readOnly.chip")}
            </button>
            <InfoHint text={t("conn.readOnly.hint")} />
          </span>
          <button
            type="button"
            className="imp-trigger"
            onClick={() => setImpOpen(true)}
            title={t("conn.importFromUrlTitle")}
          >
            <Icon name="content_paste_go" size={13} /> Import From URL
          </button>
          <IconBtn icon="close" onClick={onClose} title={t("common.close")} />
        </ModalTitle>

        <div className="form-grid name-grid">
          <label>
            Name
            {/* First focus goes here via the Modal's initialFocusRef (an
                `autoFocus` loses to the Modal's own first-tabbable focus, which
                landed on the Read-only chip in the title row). */}
            <input
              ref={nameRef}
              value={name}
              onChange={(e) => field({ name: e.target.value })}
              placeholder="my_database"
              spellCheck={false}
            />
          </label>
          <ProjectField
            value={project}
            onChange={(v) => dispatch({ type: "project", project: v })}
            known={knownProjects}
          />
        </div>

        <div className="ee-block">
          {/* Two rows of tiles, in pages: the form keeps its height however
              many engines there are. */}
          <EnginePager
            engines={edit ? EDIT_ENGINES : ENGINES}
            engine={engine}
            onPick={pickEngine}
          />
        </div>

        <div className="ee-block">
          <span className="form-section-label" id={envLabelId}>
            Environment
          </span>
          <div className="env-seg" role="radiogroup" aria-labelledby={envLabelId}>
            {CONN_ENVS.map((e) => {
              const isActive = env === e.id;
              return (
                <button
                  key={e.id}
                  type="button"
                  role="radio"
                  aria-checked={isActive}
                  className={"env-seg-btn" + (isActive ? " active" : "")}
                  style={{
                    borderColor: isActive ? envColors[e.id] : "var(--border)",
                    background: isActive ? envColors[e.id] + "16" : "var(--bg1)",
                    color: isActive ? "var(--text)" : "var(--text-dim)",
                  }}
                  onClick={() => dispatch({ type: "env", env: e.id })}
                >
                  <span className="env-dot" style={{ background: envColors[e.id] }} />
                  <Icon name={e.icon} size={14} />
                  {e.label}
                </button>
              );
            })}
          </div>
          <div className="env-colors">
            <span className="env-colors-label">Color</span>
            {ENV_SWATCHES.map((c) => (
              <button
                key={c}
                type="button"
                className={"env-swatch" + (envColor === c ? " active" : "")}
                style={{ background: c }}
                title={c}
                aria-label={"Set color " + c}
                aria-pressed={envColor === c}
                onClick={() => dispatch({ type: "envColor", color: c })}
              />
            ))}
          </div>
          {env === "production" ? (
            <div className="env-warn" role="alert">
              <Icon name="gpp_maybe" size={15} /> Production — destructive actions (DROP, DELETE,
              TRUNCATE, FLUSHDB) will require confirmation.
            </div>
          ) : null}
        </div>

        {!isFileBased && !isDynamo && !isMongo && !isCassandra && !isR2 && !isS3 ? (
          <div
            className="modal-tabs"
            role="tablist"
            aria-label={t("conn.tabsAria")}
            onKeyDown={onTablistKeyDown}
          >
            <button
              ref={generalTabRef}
              type="button"
              role="tab"
              id={generalTabId}
              aria-selected={section === "general"}
              aria-controls={generalPanelId}
              tabIndex={section === "general" ? 0 : -1}
              className={"modal-tab" + (section === "general" ? " active" : "")}
              onClick={() => dispatch({ type: "section", section: "general" })}
            >
              General
            </button>
            <button
              ref={tunnelTabRef}
              type="button"
              role="tab"
              id={tunnelTabId}
              aria-selected={section === "tunnel"}
              aria-controls={tunnelPanelId}
              tabIndex={section === "tunnel" ? 0 : -1}
              className={"modal-tab" + (section === "tunnel" ? " active" : "")}
              onClick={() => dispatch({ type: "section", section: "tunnel" })}
            >
              SSH tunnel {useSsh ? <span className="modal-tab-dot" /> : null}
            </button>
          </div>
        ) : null}

        {isDynamo ? (
          <div className="form-grid">
            <div className="span-2 seg ddb-mode-seg">
              <button
                type="button"
                className={"seg-btn" + (ddbMode === "aws" ? " active" : "")}
                onClick={() => field({ ddbMode: "aws" })}
              >
                <Icon name="cloud" size={14} /> AWS
              </button>
              <button
                type="button"
                className={"seg-btn" + (ddbMode === "local" ? " active" : "")}
                onClick={() => field({ ddbMode: "local" })}
              >
                <Icon name="hard_drive" size={14} /> Local endpoint
              </button>
            </div>
            {ddbMode === "aws" ? (
              <>
                {/* Select fields use a div + span, NOT a <label>: a <label>
                  natively forwards an inner click to its first control (the
                  trigger), reopening the just-closed popover — React's synthetic
                  stopPropagation can't prevent that native behavior. Mirrors
                  ProjectField. */}
                <div className="form-field span-2">
                  <span className="form-field-label">Region</span>
                  <Select
                    className="sel-block"
                    aria-label="AWS region"
                    value={region}
                    options={AWS_REGIONS.map((r) => ({ value: r, label: r }))}
                    onChange={(v) => field({ region: v })}
                  />
                </div>
                <div className="form-field">
                  <span className="form-field-label">Credentials</span>
                  <Select
                    className="sel-block"
                    aria-label={t("conn.credAria")}
                    value={awsAuth}
                    options={[
                      { value: "profile", label: "Shared profile" },
                      { value: "keys", label: "Access keys" },
                    ]}
                    onChange={(v) => field({ awsAuth: v as "profile" | "keys" })}
                  />
                </div>
                {awsAuth === "profile" ? (
                  <label>
                    Profile
                    <input
                      value={awsProfile}
                      onChange={(e) => field({ awsProfile: e.target.value })}
                      placeholder="default"
                      spellCheck={false}
                    />
                  </label>
                ) : (
                  <label>
                    Access key ID
                    <input
                      value={awsAccessKeyId}
                      onChange={(e) => field({ awsAccessKeyId: e.target.value })}
                      placeholder="AKIA…"
                      spellCheck={false}
                    />
                  </label>
                )}
                {awsAuth === "keys" ? (
                  // The secret access key is sent transiently and stored in the OS
                  // keychain on Save (like the SQL password) — never in params.
                  <label className="span-2">
                    Secret access key
                    <input
                      type="password"
                      value={password}
                      onChange={(e) => field({ password: e.target.value })}
                      placeholder="••••••••••••"
                    />
                  </label>
                ) : null}
                <div className="span-2 form-note">
                  <Icon name="cloud" size={14} />{" "}
                  <span>
                    Connects to DynamoDB in {region}. Credentials are resolved from your{" "}
                    {awsAuth === "profile" ? "~/.aws/credentials profile" : "access keys"} and never
                    leave this machine.
                  </span>
                </div>
              </>
            ) : (
              <>
                <label className="span-2">
                  Endpoint URL
                  <input
                    value={ddbEndpoint}
                    onChange={(e) => field({ ddbEndpoint: e.target.value })}
                    placeholder="http://localhost:8000"
                    spellCheck={false}
                  />
                </label>
                <div className="form-field span-2">
                  <span className="form-field-label">
                    <span className="lbl-row">
                      Region <span className="opt-tag">label only</span>
                    </span>
                  </span>
                  <Select
                    className="sel-block"
                    aria-label={t("conn.regionLabelAria")}
                    value={region}
                    options={AWS_REGIONS.map((r) => ({ value: r, label: r }))}
                    onChange={(v) => field({ region: v })}
                  />
                </div>
                <div className="span-2 form-note">
                  <Icon name="hard_drive" size={14} />{" "}
                  <span>
                    DynamoDB Local / LocalStack — region is just a label; any access keys work.
                  </span>
                </div>
              </>
            )}
          </div>
        ) : isMongo ? (
          <div className="form-grid">
            <div className="span-2 seg ddb-mode-seg">
              <button
                type="button"
                className={"seg-btn" + (mongoConnMode === "fields" ? " active" : "")}
                onClick={() => field({ mongoConnMode: "fields" })}
              >
                <Icon name="dns" size={14} /> Host / port
              </button>
              <button
                type="button"
                className={"seg-btn" + (mongoConnMode === "uri" ? " active" : "")}
                onClick={() => field({ mongoConnMode: "uri" })}
              >
                <Icon name="link" size={14} /> Connection string
              </button>
            </div>
            {mongoConnMode === "uri" ? (
              <>
                <label className="span-2">
                  Connection string
                  <input
                    value={mongoUri}
                    onChange={(e) => field({ mongoUri: e.target.value })}
                    placeholder="mongodb+srv://user:pass@cluster.mongodb.net/byteshop"
                    spellCheck={false}
                  />
                </label>
                <div className="span-2 form-note">
                  <Icon name="link" size={14} />{" "}
                  <span>
                    Both <code>mongodb://</code> and <code>mongodb+srv://</code> (Atlas SRV) URIs
                    are supported. Credentials are parsed locally and never leave this machine.
                  </span>
                </div>
              </>
            ) : (
              <>
                <div className="form-field">
                  <span className="form-field-label">TLS mode</span>
                  <Select
                    className="sel-block"
                    aria-label="TLS mode"
                    value={tls}
                    options={TLS_MODES.map((mode) => ({ value: mode, label: mode }))}
                    onChange={(v) => field({ tls: v })}
                  />
                </div>
                <label>
                  Host
                  <input
                    value={host}
                    onChange={(e) => field({ host: e.target.value })}
                    spellCheck={false}
                  />
                </label>
                <label>
                  Port
                  <input
                    value={port}
                    onChange={(e) => field({ port: e.target.value, portTouched: true })}
                    spellCheck={false}
                  />
                </label>
                <label>
                  <span className="lbl-row">
                    Database <span className="opt-tag">optional</span>
                  </span>
                  <input
                    value={db}
                    onChange={(e) => field({ db: e.target.value })}
                    placeholder="byteshop"
                    spellCheck={false}
                  />
                </label>
                <label>
                  <span className="lbl-row">
                    User <span className="opt-tag">optional</span>
                  </span>
                  <input
                    value={user}
                    onChange={(e) => field({ user: e.target.value, userTouched: true })}
                    placeholder="admin"
                    spellCheck={false}
                  />
                </label>
                <label>
                  <span className="lbl-row">
                    Password <span className="opt-tag">optional</span>
                  </span>
                  <input
                    type="password"
                    value={password}
                    onChange={(e) => field({ password: e.target.value })}
                    placeholder="••••••••"
                  />
                </label>
              </>
            )}
          </div>
        ) : isCassandra ? (
          <div className="form-grid">
            <div className="form-field">
              <span className="form-field-label">TLS mode</span>
              <Select
                className="sel-block"
                aria-label="TLS mode"
                value={tls}
                options={TLS_MODES.map((mode) => ({ value: mode, label: mode }))}
                onChange={(v) => field({ tls: v })}
              />
            </div>
            <label>
              <span className="lbl-row">
                Host
                <span
                  className="lbl-info"
                  tabIndex={0}
                  role="img"
                  aria-label={t("conn.cass.hostTip")}
                  data-tip="Cassandra connects to contact points and discovers the rest of the ring. Set the host(s), the native-protocol port (9042), and the local datacenter for token-aware routing."
                >
                  <Icon name="info" size={13} />
                </span>
              </span>
              <input
                value={host}
                onChange={(e) => field({ host: e.target.value })}
                placeholder="127.0.0.1"
                spellCheck={false}
              />
            </label>
            <label>
              Port
              <input
                value={port}
                onChange={(e) => field({ port: e.target.value, portTouched: true })}
                spellCheck={false}
              />
            </label>
            <label>
              <span className="lbl-row">
                Keyspace <span className="opt-tag">optional</span>
              </span>
              <input
                value={db}
                onChange={(e) => field({ db: e.target.value })}
                placeholder="byteshop"
                spellCheck={false}
              />
            </label>
            <label>
              <span className="lbl-row">
                Local datacenter <span className="opt-tag">optional</span>
              </span>
              <input
                value={datacenter}
                onChange={(e) => field({ datacenter: e.target.value })}
                placeholder="dc1"
                spellCheck={false}
              />
            </label>
            <label>
              <span className="lbl-row">
                User <span className="opt-tag">optional</span>
              </span>
              <input
                value={user}
                onChange={(e) => field({ user: e.target.value, userTouched: true })}
                placeholder="cassandra"
                spellCheck={false}
              />
            </label>
            <label>
              <span className="lbl-row">
                Password <span className="opt-tag">optional</span>
              </span>
              <input
                type="password"
                value={password}
                onChange={(e) => field({ password: e.target.value })}
                placeholder="••••••••"
              />
            </label>
          </div>
        ) : isS3 ? (
          <div className="form-grid">
            <div className="span-2 form-note">
              <Icon name="inventory_2" size={14} />
              <span>
                Amazon S3 has no host to type: ByteTable talks to the endpoint of the region you
                choose and finds each bucket&apos;s own region by itself.
              </span>
            </div>
            <div className="form-field span-2">
              <span className="form-field-label">Home region</span>
              <Select
                className="sel-block"
                aria-label="Home region"
                value={region}
                // A saved region that is not in the list is still offered.
                options={[...new Set([region, ...AWS_REGIONS])]
                  .sort()
                  .map((r) => ({ value: r, label: r }))}
                onChange={(v) => field({ region: v })}
              />
            </div>
            <div className="form-field">
              <span className="form-field-label">Credentials</span>
              <Select
                className="sel-block"
                aria-label={t("conn.credAria")}
                value={awsAuth}
                options={[
                  { value: "profile", label: "Shared profile" },
                  { value: "keys", label: "Access keys" },
                ]}
                onChange={(v) => field({ awsAuth: v as "profile" | "keys" })}
              />
            </div>
            {awsAuth === "profile" ? (
              <label>
                <span className="lbl-row">
                  Profile
                  <InfoHint text="A profile from ~/.aws/config or ~/.aws/credentials. SSO and assumed-role profiles work: ByteTable uses the same sign-in as the AWS CLI." />
                </span>
                <input
                  value={awsProfile}
                  onChange={(e) => field({ awsProfile: e.target.value })}
                  placeholder="default"
                  spellCheck={false}
                />
              </label>
            ) : (
              <>
                <label>
                  Access key ID
                  <input
                    value={awsAccessKeyId}
                    onChange={(e) => field({ awsAccessKeyId: e.target.value })}
                    placeholder="AKIA…"
                    spellCheck={false}
                    autoComplete="off"
                  />
                </label>
                {/* Both are sent transiently and kept in the OS keychain on Save.
                    In edit mode they stay empty, which keeps the stored pair. */}
                <label className="span-2">
                  Secret access key
                  <input
                    type="password"
                    value={password}
                    onChange={(e) => field({ password: e.target.value })}
                    placeholder="••••••••••••••••"
                    autoComplete="off"
                  />
                </label>
                <label className="span-2">
                  <span className="lbl-row">
                    Session token <span className="opt-tag">optional</span>
                    <InfoHint text="Only for temporary credentials, whose access key starts with ASIA. They expire, usually within hours, and so do share links made with them." />
                  </span>
                  <input
                    type="password"
                    value={s3Token}
                    onChange={(e) => field({ s3Token: e.target.value })}
                    placeholder="only for temporary credentials"
                    autoComplete="off"
                  />
                </label>
              </>
            )}
            <label className="span-2">
              <span className="lbl-row">
                Bucket names <span className="opt-tag">optional</span>
                <InfoHint text="Only for a key that may not list buckets: name the ones it can open, separated by commas. Leave empty to list every bucket." />
              </span>
              <input
                value={bucketNames}
                onChange={(e) => field({ bucketNames: e.target.value })}
                placeholder="byteshop-uploads"
                spellCheck={false}
              />
            </label>
            <label className="span-2">
              <span className="lbl-row">
                Custom endpoint <span className="opt-tag">optional</span>
                <InfoHint text="Leave empty for AWS. Fill it for a VPC endpoint, or for a local stand-in such as LocalStack at http://localhost:4566." />
              </span>
              <input
                value={s3Endpoint}
                onChange={(e) => field({ s3Endpoint: e.target.value })}
                placeholder="https://s3.eu-central-1.amazonaws.com"
                spellCheck={false}
              />
            </label>
            <div className="span-2 form-note">
              <Icon name="lock" size={14} />
              <span>
                {awsAuth === "profile"
                  ? "Nothing secret is stored: ByteTable reads the profile each time it connects."
                  : "The secret key is kept in your system keychain."}{" "}
                What you can see and change follows the IAM policy: an action you are not allowed is
                turned off.
              </span>
            </div>
          </div>
        ) : isR2 ? (
          <div className="form-grid">
            <div className="span-2 form-note">
              <Icon name="inventory_2" size={14} />
              <span>
                Cloudflare R2 speaks the S3 API. You need the <strong>account ID</strong> and an{" "}
                <strong>R2 API token</strong>, made in Cloudflare under R2 → Manage API tokens. The
                token page shows an access key ID and a secret once.
              </span>
            </div>
            <label className="span-2">
              Account ID
              <input
                value={r2Account}
                onChange={(e) => {
                  const { accountId, jurisdiction } = readR2Account(e.target.value);
                  field({
                    r2Account: accountId,
                    ...(jurisdiction ? { r2Jurisdiction: jurisdiction } : {}),
                  });
                }}
                placeholder="32 characters, from the R2 overview page"
                spellCheck={false}
              />
            </label>
            <label>
              Access key ID
              <input
                value={accessKey}
                onChange={(e) => field({ accessKey: e.target.value })}
                placeholder="from the API token"
                spellCheck={false}
                autoComplete="off"
              />
            </label>
            {/* Sent transiently and kept in the OS keychain on Save. In edit mode
                it stays empty, which keeps the stored one. */}
            <label>
              Secret access key
              <input
                type="password"
                value={password}
                onChange={(e) => field({ password: e.target.value })}
                placeholder="••••••••••••••••"
                autoComplete="off"
              />
            </label>
            <div className="form-field span-2">
              <span className="form-field-label lbl-row" id={protocolLabelId}>
                Jurisdiction
                <InfoHint text="Buckets made in a jurisdiction are reached at their own endpoint and are not visible from the default one. Choose the one your buckets were created in." />
              </span>
              <div className="seg proto-seg" role="radiogroup" aria-labelledby={protocolLabelId}>
                {JURISDICTIONS.map((j) => (
                  <button
                    key={j.id}
                    type="button"
                    role="radio"
                    aria-checked={r2Jurisdiction === j.id}
                    className={"seg-btn" + (r2Jurisdiction === j.id ? " active" : "")}
                    onClick={() => field({ r2Jurisdiction: j.id })}
                  >
                    {j.label}
                  </button>
                ))}
              </div>
            </div>
            <label className="span-2">
              Endpoint
              <input
                className="mono"
                readOnly
                value={r2Endpoint(r2Account, r2Jurisdiction)}
                spellCheck={false}
              />
            </label>
            <label className="span-2">
              <span className="lbl-row">
                Bucket names <span className="opt-tag">optional</span>
                <InfoHint text="Only for a token limited to some buckets: it may not list them, so name them here, separated by commas. Leave empty to list every bucket." />
              </span>
              <input
                value={bucketNames}
                onChange={(e) => field({ bucketNames: e.target.value })}
                placeholder="byteshop-uploads"
                spellCheck={false}
              />
            </label>
            <div className="form-field span-2">
              <span className="form-field-label lbl-row">
                Public address <span className="opt-tag">optional</span>
                <InfoHint text="If a bucket has a custom domain or an r2.dev address, enter it so ByteTable can show it and build public links. It is set per bucket in Cloudflare; this is only a note for ByteTable." />
              </span>
              {r2Public.map((p, i) => (
                <div key={i} className="r2-public">
                  <input
                    value={p.bucket}
                    onChange={(e) => setPublic(i, { bucket: e.target.value })}
                    placeholder="bucket"
                    aria-label="Bucket with a public address"
                    spellCheck={false}
                  />
                  <input
                    value={p.address}
                    onChange={(e) => setPublic(i, { address: e.target.value })}
                    placeholder="cdn.example.com"
                    aria-label="Its public address"
                    spellCheck={false}
                  />
                  {i === r2Public.length - 1 ? (
                    <IconBtn
                      icon="add"
                      size={16}
                      title="Add another public address"
                      onClick={() =>
                        field({ r2Public: [...r2Public, { bucket: "", address: "" }] })
                      }
                    />
                  ) : (
                    <IconBtn
                      icon="close"
                      size={16}
                      title="Remove this address"
                      onClick={() => field({ r2Public: r2Public.filter((_, j) => j !== i) })}
                    />
                  )}
                </div>
              ))}
            </div>
            <div className="span-2 form-note">
              <Icon name="lock" size={14} />
              <span>
                The secret is kept in your system keychain. A read-only token turns upload and
                delete off.
              </span>
            </div>
          </div>
        ) : isFileBased ? (
          <div className="form-grid">
            <label className="span-2">
              Database file
              <div className="file-row">
                <input
                  // Display the path with the home dir collapsed to `~`, but keep
                  // the absolute path as the stored value (expand on every edit) so
                  // save / test / connect all see a real filesystem path.
                  value={tildify(file, home)}
                  onChange={(e) => field({ file: expandTilde(e.target.value, home) })}
                  placeholder="~/path/to/database.db"
                  spellCheck={false}
                />
                <Btn variant="tonal" small onClick={() => void browseDatabaseFile()}>
                  Browse…
                </Btn>
              </div>
            </label>
            <div className="span-2 form-note">
              <Icon name="hard_drive" size={14} /> SQLite is a local file — no network, tunnel, or
              TLS needed.
            </div>
          </div>
        ) : (
          // Both server panels stay mounted; the inactive one is hidden via the
          // `hidden` attribute so the controlled inputs keep focus/values across
          // General ↔ SSH switches (the Modal focus trap skips hidden elements).
          <>
            <div
              className="form-grid"
              role="tabpanel"
              id={generalPanelId}
              aria-labelledby={generalTabId}
              hidden={section !== "general"}
            >
              {isElastic ? (
                // Elasticsearch field set: only what Elasticsearch has. No
                // database, no TLS mode, and one of three ways to sign in.
                <>
                  <div className="span-2 form-note">
                    <Icon name="search" size={14} />
                    <span>
                      Elasticsearch is reached over its <strong>REST API</strong>. There is no
                      database to pick: you see every index your sign-in is allowed to see.
                    </span>
                  </div>
                  <div className="span-2 ts-endpoint">
                    <div className="form-field">
                      <span className="form-field-label" id={protocolLabelId}>
                        Protocol
                      </span>
                      <div
                        className="seg proto-seg"
                        role="radiogroup"
                        aria-labelledby={protocolLabelId}
                      >
                        {(["http", "https"] as const).map((scheme) => (
                          <button
                            key={scheme}
                            type="button"
                            role="radio"
                            aria-checked={protocol === scheme}
                            className={"seg-btn" + (protocol === scheme ? " active" : "")}
                            onClick={() => field({ protocol: scheme })}
                          >
                            {scheme}
                          </button>
                        ))}
                      </div>
                    </div>
                    <label>
                      Host
                      <input
                        value={host}
                        onChange={(e) => field({ host: e.target.value })}
                        placeholder="localhost"
                        spellCheck={false}
                      />
                    </label>
                    <label>
                      Port
                      <input
                        value={port}
                        onChange={(e) => field({ port: e.target.value, portTouched: true })}
                        spellCheck={false}
                      />
                    </label>
                  </div>
                  <div className="span-2 form-field">
                    <span className="lbl-row">
                      <span className="form-field-label" id={tabsBaseId + "-es-auth"}>
                        Sign in with
                      </span>
                      <InfoHint text="An API key is the usual choice: it can be limited to some indices and taken back without changing a password. Make one in Kibana under Stack Management, or with POST /_security/api_key." />
                    </span>
                    <div
                      className="seg proto-seg"
                      role="radiogroup"
                      aria-labelledby={tabsBaseId + "-es-auth"}
                    >
                      {(
                        [
                          ["apiKey", "API key"],
                          ["basic", "User and password"],
                          ["none", "None"],
                        ] as const
                      ).map(([mode, label]) => (
                        <button
                          key={mode}
                          type="button"
                          role="radio"
                          aria-checked={esAuth === mode}
                          className={"seg-btn" + (esAuth === mode ? " active" : "")}
                          // A key is not a password: what was typed for one does
                          // not carry over to the other.
                          onClick={() => {
                            if (mode !== esAuth) field({ esAuth: mode, password: "" });
                          }}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>
                  {esAuth === "apiKey" ? (
                    <label className="span-2">
                      <span className="lbl-row">
                        API key <span className="opt-tag">the encoded form</span>
                        <InfoHint text="Kept in your system keychain and sent only to this cluster. What you can see and change follows its role: without the right privilege an action is turned off, and says which one it needs." />
                      </span>
                      <input
                        type="password"
                        value={password}
                        onChange={(e) => field({ password: e.target.value })}
                        placeholder="VnVhQ2ZHY0JDZGJrU…"
                        autoComplete="off"
                      />
                    </label>
                  ) : esAuth === "basic" ? (
                    <>
                      <label>
                        User
                        <input
                          value={user}
                          onChange={(e) => field({ user: e.target.value, userTouched: true })}
                          placeholder="elastic"
                          spellCheck={false}
                          autoComplete="off"
                        />
                      </label>
                      <label>
                        <span className="lbl-row">
                          Password
                          <InfoHint text="Kept in your system keychain and sent only to this cluster. What you can see and change follows the user's roles." />
                        </span>
                        <input
                          type="password"
                          value={password}
                          onChange={(e) => field({ password: e.target.value })}
                          placeholder="••••••••••••"
                          autoComplete="off"
                        />
                      </label>
                    </>
                  ) : (
                    <div className="span-2 form-note">
                      <Icon name="lock_open" size={14} />
                      <span>
                        Only for a cluster with security turned off, such as a local test node.
                        Anyone who can reach it can read and delete everything.
                      </span>
                    </div>
                  )}
                  {protocol === "https" ? (
                    <label className="span-2">
                      <span className="lbl-row">
                        CA certificate <span className="opt-tag">optional</span>
                        <InfoHint text="A self-managed cluster signs its own certificate when it is first started. Point at its http_ca.crt, found in the config/certs folder of any node. Leave empty for Elastic Cloud or a certificate your system already trusts." />
                      </span>
                      <div className="file-row">
                        <input
                          value={tildify(caCert, home)}
                          onChange={(e) => field({ caCert: expandTilde(e.target.value, home) })}
                          placeholder="~/elasticsearch/config/certs/http_ca.crt"
                          spellCheck={false}
                        />
                        <Btn variant="tonal" small onClick={() => void browseCaFile()}>
                          Browse…
                        </Btn>
                      </div>
                    </label>
                  ) : esAuth !== "none" ? (
                    <div className="span-2 form-note">
                      <Icon name="warning" size={14} />
                      <span>
                        Over http the {esAuth === "apiKey" ? "key" : "password"} travels
                        unprotected. Use https unless the cluster is on this machine.
                      </span>
                    </div>
                  ) : null}
                </>
              ) : isMinio ? (
                // MinIO field set: only what MinIO has. No database, user,
                // password or TLS mode.
                <>
                  <div className="span-2 form-note">
                    <Icon name="inventory_2" size={14} />
                    <span>
                      MinIO is object storage that speaks the <strong>S3 API</strong>: buckets of
                      files, not tables. There is no database or user. You sign in with an{" "}
                      <strong>access key</strong> and a <strong>secret key</strong>. The same form
                      works for other S3-compatible stores.
                    </span>
                  </div>
                  <div className="span-2 ts-endpoint">
                    <div className="form-field">
                      <span className="form-field-label" id={protocolLabelId}>
                        Protocol
                      </span>
                      <div
                        className="seg proto-seg"
                        role="radiogroup"
                        aria-labelledby={protocolLabelId}
                      >
                        {(["http", "https"] as const).map((scheme) => (
                          <button
                            key={scheme}
                            type="button"
                            role="radio"
                            aria-checked={protocol === scheme}
                            className={"seg-btn" + (protocol === scheme ? " active" : "")}
                            onClick={() => field({ protocol: scheme })}
                          >
                            {scheme}
                          </button>
                        ))}
                      </div>
                    </div>
                    <label>
                      Host
                      <input
                        value={host}
                        onChange={(e) => field({ host: e.target.value })}
                        placeholder="localhost"
                        spellCheck={false}
                      />
                    </label>
                    <label>
                      <span className="lbl-row">
                        Port
                        <InfoHint text="The API port, 9000 by default. Port 9001 is MinIO's web console and will not work here." />
                      </span>
                      <input
                        value={port}
                        onChange={(e) => field({ port: e.target.value, portTouched: true })}
                        spellCheck={false}
                      />
                    </label>
                  </div>
                  <label>
                    Access key
                    <input
                      value={accessKey}
                      onChange={(e) => field({ accessKey: e.target.value })}
                      placeholder="minioadmin"
                      spellCheck={false}
                      autoComplete="off"
                    />
                  </label>
                  {/* Sent transiently to test/open and kept in the OS keychain on
                    Save. In edit mode it stays empty, which keeps the stored one. */}
                  <label>
                    Secret key
                    <input
                      type="password"
                      value={password}
                      onChange={(e) => field({ password: e.target.value })}
                      placeholder="••••••••••••••••"
                      autoComplete="off"
                    />
                  </label>
                  <label>
                    <span className="lbl-row">
                      Region <span className="opt-tag">optional</span>
                      <InfoHint text="Used to sign requests. MinIO accepts us-east-1 unless the server was set up with another region." />
                    </span>
                    <input
                      value={s3Region}
                      onChange={(e) => field({ s3Region: e.target.value })}
                      placeholder="us-east-1"
                      spellCheck={false}
                    />
                  </label>
                  <div className="form-field">
                    <span className="form-field-label lbl-row" id={protocolLabelId + "-style"}>
                      Bucket addresses
                      <InfoHint text="Path style puts the bucket after the host: host:9000/bucket/key. It is what MinIO uses unless a domain was set up for it. Host style puts the bucket in front: bucket.host/key, as AWS S3 does." />
                    </span>
                    <div
                      className="seg proto-seg"
                      role="radiogroup"
                      aria-labelledby={protocolLabelId + "-style"}
                    >
                      {([true, false] as const).map((style) => (
                        <button
                          key={String(style)}
                          type="button"
                          role="radio"
                          aria-checked={pathStyle === style}
                          className={"seg-btn" + (pathStyle === style ? " active" : "")}
                          onClick={() => field({ pathStyle: style })}
                        >
                          {style ? "Path style" : "Host style"}
                        </button>
                      ))}
                    </div>
                  </div>
                  {protocol === "https" ? (
                    <label className="span-2">
                      <span className="lbl-row">
                        CA certificate <span className="opt-tag">optional</span>
                        <InfoHint text="Needed when the server's certificate is signed by your own CA or is self-signed. Leave empty for a certificate your system already trusts." />
                      </span>
                      <div className="file-row">
                        <input
                          value={tildify(caCert, home)}
                          onChange={(e) => field({ caCert: expandTilde(e.target.value, home) })}
                          placeholder="~/.minio/certs/public.crt"
                          spellCheck={false}
                        />
                        <Btn variant="tonal" small onClick={() => void browseCaFile()}>
                          Browse…
                        </Btn>
                      </div>
                    </label>
                  ) : null}
                  <div className="span-2 form-note">
                    <Icon name="lock" size={14} />
                    <span>
                      The secret key is kept in your system keychain. What you can see and change
                      follows the key&apos;s policy: a read-only key opens every bucket it can list,
                      with upload and delete turned off.
                    </span>
                  </div>
                </>
              ) : isConsul ? (
                // Consul field set. It asks only what Consul has: no database,
                // user, password or TLS mode. Protocol + Host + Port are one
                // URL, so they share a row, as for Typesense.
                <>
                  <div className="span-2 form-note">
                    <Icon name="key" size={14} />
                    <span>
                      Connects to any Consul agent over its <strong>HTTP API</strong>.
                    </span>
                  </div>
                  <div className="span-2 ts-endpoint">
                    <div className="form-field">
                      <span className="form-field-label" id={protocolLabelId}>
                        Protocol
                      </span>
                      <div
                        className="seg proto-seg"
                        role="radiogroup"
                        aria-labelledby={protocolLabelId}
                      >
                        {(["http", "https"] as const).map((scheme) => (
                          <button
                            key={scheme}
                            type="button"
                            role="radio"
                            aria-checked={protocol === scheme}
                            className={"seg-btn" + (protocol === scheme ? " active" : "")}
                            onClick={() =>
                              // The port follows the scheme while it is still the
                              // default: 8500 for http, 8501 for https.
                              field({
                                protocol: scheme,
                                ...(scheme === "https" && port === "8500" ? { port: "8501" } : {}),
                                ...(scheme === "http" && port === "8501" ? { port: "8500" } : {}),
                              })
                            }
                          >
                            {scheme}
                          </button>
                        ))}
                      </div>
                    </div>
                    <label>
                      <span className="lbl-row">
                        Host
                        <InfoHint text="Any Consul agent answers for the whole datacenter. The usual ports are 8500 for http and 8501 for https." />
                      </span>
                      <input
                        value={host}
                        onChange={(e) => field({ host: e.target.value })}
                        placeholder="localhost"
                        spellCheck={false}
                      />
                    </label>
                    <label>
                      Port
                      <input
                        value={port}
                        onChange={(e) => field({ port: e.target.value, portTouched: true })}
                        spellCheck={false}
                      />
                    </label>
                  </div>
                  <label className="span-2">
                    <span className="lbl-row">
                      Datacenter <span className="opt-tag">optional</span>
                      <InfoHint text="Leave empty to use the datacenter of the agent you connect to. You can switch datacenter inside the workspace." />
                    </span>
                    <input
                      value={datacenter}
                      onChange={(e) => field({ datacenter: e.target.value })}
                      placeholder="the agent's own, for example dc1"
                      spellCheck={false}
                    />
                  </label>
                  {/* The token is sent transiently to test/open and stored in the
                    OS keychain on Save — never in params, never re-rendered. In
                    edit mode the field stays empty, so leaving it alone keeps
                    the stored token. */}
                  <label className="span-2">
                    <span className="lbl-row">
                      ACL token <span className="opt-tag">optional</span>
                      <InfoHint text="Sent as the X-Consul-Token header on every request. What you can see and change follows the token's policies: a token with key read but no key write opens key-value as read-only. Leave empty when ACLs are off. Kept in your system keychain and sent only to this agent." />
                    </span>
                    <input
                      type="password"
                      value={password}
                      onChange={(e) => field({ password: e.target.value })}
                      placeholder="Leave empty if the cluster has no ACLs"
                      autoComplete="off"
                    />
                  </label>
                  {protocol === "https" ? (
                    <label className="span-2">
                      <span className="lbl-row">
                        CA certificate <span className="opt-tag">optional</span>
                        <InfoHint text="Needed when the agent's certificate is signed by your own CA, which is the usual setup. Leave empty for a certificate your system already trusts." />
                      </span>
                      <div className="file-row">
                        <input
                          value={tildify(caCert, home)}
                          onChange={(e) => field({ caCert: expandTilde(e.target.value, home) })}
                          placeholder="~/consul/consul-agent-ca.pem"
                          spellCheck={false}
                        />
                        <Btn variant="tonal" small onClick={() => void browseCaFile()}>
                          Browse…
                        </Btn>
                      </div>
                    </label>
                  ) : null}
                </>
              ) : isTypesense ? (
                // Typesense field set (M30 Task 5b). Deliberately shows NOTHING
                // about users, passwords or TLS modes: Typesense has no user or
                // password (one API key header) and no TLS negotiation (only a
                // scheme). The two long explanatory form-notes the other engines
                // use are replaced by InfoHint bubbles, so the panel stays short.
                <>
                  {/* Protocol + Host + Port are one URL, so they read as one row
                    rather than three. The scheme is a two-option toggle and was
                    wasting a full-width row on its own. */}
                  <div className="span-2 ts-endpoint">
                    <div className="form-field">
                      <span className="form-field-label" id={protocolLabelId}>
                        Protocol
                      </span>
                      {/* A segmented control, not a native select: with exactly
                        two mutually-exclusive options a dropdown hides half the
                        choice behind a click. */}
                      <div
                        className="seg proto-seg"
                        role="radiogroup"
                        aria-labelledby={protocolLabelId}
                      >
                        {(["http", "https"] as const).map((scheme) => (
                          <button
                            key={scheme}
                            type="button"
                            role="radio"
                            aria-checked={protocol === scheme}
                            className={"seg-btn" + (protocol === scheme ? " active" : "")}
                            onClick={() => field({ protocol: scheme })}
                          >
                            {scheme}
                          </button>
                        ))}
                      </div>
                    </div>
                    <label>
                      <span className="lbl-row">
                        Host
                        <InfoHint text="Typesense is an HTTP search API — point this at any node of the cluster. The default port is 8108. Collections replace databases, and there is no user or password: a single API key authenticates every request." />
                      </span>
                      <input
                        value={host}
                        onChange={(e) => field({ host: e.target.value })}
                        placeholder="localhost"
                        spellCheck={false}
                      />
                    </label>
                    <label>
                      Port
                      <input
                        value={port}
                        onChange={(e) => field({ port: e.target.value, portTouched: true })}
                        spellCheck={false}
                      />
                    </label>
                  </div>
                  <label>
                    <span className="lbl-row">
                      Default collection <span className="opt-tag">optional</span>
                    </span>
                    <input
                      value={db}
                      onChange={(e) => field({ db: e.target.value })}
                      placeholder="products"
                      spellCheck={false}
                    />
                  </label>
                  <label>
                    <span className="lbl-row">
                      Other nodes <span className="opt-tag">optional</span>
                      <InfoHint text="Comma-separated host:port of the other nodes in this cluster, shown in the dashboard's node table. Typesense has no cluster-membership endpoint, so a client can only display the peers it is told about — its own clients take the same list. Purely informational: every read and write still goes to the host above." />
                    </span>
                    <input
                      value={tsNodes}
                      onChange={(e) => field({ tsNodes: e.target.value })}
                      placeholder="localhost:8118, localhost:8128"
                      spellCheck={false}
                    />
                  </label>
                  {/* The API key is sent transiently to test/open and stored in the
                    OS keychain on Save — never in params, never re-rendered. In
                    edit mode the field stays empty with a masked placeholder, so
                    leaving it alone keeps the stored key. */}
                  <label className="span-2">
                    <span className="lbl-row">
                      API key <span className="qual-tag">X-TYPESENSE-API-KEY</span>
                      <InfoHint text="Sent as a request header. An admin key unlocks the schema, curation and API-key views; a search-only key limits the workspace to querying the collections that key allows — and cannot list collections at all, so the default collection above becomes the only one shown." />
                    </span>
                    <input
                      type="password"
                      value={password}
                      onChange={(e) => field({ password: e.target.value })}
                      placeholder="••••••••••••"
                    />
                  </label>
                </>
              ) : (
                <>
                  <label>
                    Host
                    <input
                      value={host}
                      onChange={(e) => field({ host: e.target.value })}
                      spellCheck={false}
                    />
                  </label>
                  <div className="form-field">
                    <span className="form-field-label">TLS mode</span>
                    <Select
                      className="sel-block"
                      aria-label="TLS mode"
                      value={tls}
                      options={TLS_MODES.map((mode) => ({ value: mode, label: mode }))}
                      onChange={(v) => field({ tls: v })}
                    />
                  </div>
                  <label>
                    Port
                    <input
                      value={port}
                      onChange={(e) => field({ port: e.target.value, portTouched: true })}
                      spellCheck={false}
                    />
                  </label>
                  <label>
                    {isRedis ? (
                      "DB index"
                    ) : (
                      <span className="lbl-row">
                        Database{" "}
                        {engine === "postgres" || engine === "mssql" ? null : (
                          <span className="opt-tag">optional</span>
                        )}
                      </span>
                    )}
                    <input
                      value={db}
                      onChange={(e) => field({ db: e.target.value })}
                      placeholder={
                        isRedis
                          ? "0"
                          : engine === "postgres"
                            ? "postgres"
                            : engine === "mssql"
                              ? "byteshop"
                              : isClickHouse
                                ? "default"
                                : "mysql"
                      }
                      spellCheck={false}
                    />
                  </label>
                  <label>
                    {isRedis ? (
                      "ACL user"
                    ) : (
                      <span className="lbl-row">
                        User <span className="opt-tag">optional</span>
                      </span>
                    )}
                    <input
                      value={user}
                      onChange={(e) => field({ user: e.target.value, userTouched: true })}
                      placeholder={
                        isRedis
                          ? "default"
                          : engine === "mssql"
                            ? "sa"
                            : engine === "postgres"
                              ? "postgres"
                              : isClickHouse
                                ? "default"
                                : "root"
                      }
                      spellCheck={false}
                    />
                  </label>
                  {/* The password is sent transiently to test/open and stored in the
              OS keychain on Save (M12 Task 3); it is NEVER part of the saved
              params or the registry file. */}
                  <label>
                    <span className="lbl-row">
                      Password <span className="opt-tag">optional</span>
                    </span>
                    <input
                      type="password"
                      value={password}
                      onChange={(e) => field({ password: e.target.value })}
                      placeholder="••••••••"
                    />
                  </label>
                  {isClickHouse ? (
                    <div className="span-2 form-note">
                      <Icon name="bolt" size={14} /> ClickHouse is a columnar OLAP store. Use the
                      HTTP port (8123) or the secure HTTPS port (8443) with TLS. Databases group
                      tables; there are no foreign keys — tables use an <code>ENGINE</code> +{" "}
                      <code>ORDER BY</code> sort key.
                    </div>
                  ) : null}
                </>
              )}
            </div>
            <div
              className="form-grid"
              role="tabpanel"
              id={tunnelPanelId}
              aria-labelledby={tunnelTabId}
              hidden={section !== "tunnel"}
            >
              <div className="span-2 ssh-toggle-row">
                <label className="switch-label" htmlFor={sshToggleId}>
                  <input
                    id={sshToggleId}
                    type="checkbox"
                    checked={useSsh}
                    onChange={(e) => field({ useSsh: e.target.checked })}
                    className="switch-input"
                  />
                  <span className={"switch" + (useSsh ? " on" : "")}>
                    <span className="switch-knob" />
                  </span>
                  Connect through an SSH tunnel
                </label>
              </div>
              {useSsh ? (
                <>
                  <label>
                    SSH host
                    <input
                      value={sshHost}
                      onChange={(e) => field({ sshHost: e.target.value })}
                      placeholder="bastion.example.com"
                      spellCheck={false}
                    />
                  </label>
                  <label>
                    SSH port
                    <input
                      value={sshPort}
                      onChange={(e) => field({ sshPort: e.target.value })}
                      spellCheck={false}
                    />
                  </label>
                  <label>
                    SSH user
                    <input
                      value={sshUser}
                      onChange={(e) => field({ sshUser: e.target.value })}
                      placeholder="deploy"
                      spellCheck={false}
                    />
                  </label>
                  <div className="form-field">
                    <span className="form-field-label">Auth method</span>
                    <Select
                      className="sel-block"
                      aria-label={t("conn.ssh.auth")}
                      value={sshAuth}
                      options={[
                        { value: "key", label: "Private key" },
                        { value: "password", label: "Password" },
                        { value: "agent", label: "SSH agent" },
                      ]}
                      onChange={(v) => field({ sshAuth: v as SshAuthMethod })}
                    />
                  </div>
                  {sshAuth === "key" ? (
                    <label className="span-2">
                      Private key
                      <div className="file-row">
                        <input
                          value={sshKey}
                          onChange={(e) => field({ sshKey: e.target.value })}
                          spellCheck={false}
                        />
                        <Btn variant="tonal" small onClick={() => void browseKeyFile()}>
                          Browse…
                        </Btn>
                      </div>
                    </label>
                  ) : sshAuth === "password" ? (
                    // Sent transiently + stored in the keychain on Save, same as
                    // the database password above.
                    <label className="span-2">
                      SSH password
                      <input
                        type="password"
                        value={sshPassword}
                        onChange={(e) => field({ sshPassword: e.target.value })}
                        placeholder="••••••••"
                      />
                    </label>
                  ) : (
                    <div className="span-2 form-note">
                      <Icon name="key" size={14} /> Keys are read from your local ssh-agent. Nothing
                      is stored.
                    </div>
                  )}
                  <div className="span-2 form-note">
                    <Icon name="vpn_lock" size={14} /> The tunnel is opened locally:{" "}
                    {sshUser || "user"}@{sshHost || "bastion"} → {host}:{port}
                  </div>
                </>
              ) : (
                <div className="span-2 form-note">
                  <Icon name="info" size={14} /> Enable this when the database is only reachable
                  through a bastion / jump host.
                </div>
              )}
            </div>
          </>
        )}

        <ModalActions>
          {edit ? (
            <Btn
              variant="text"
              className={"conn-delete" + (confirmDelete ? " armed" : "")}
              icon={confirmDelete ? "warning" : "delete"}
              disabled={saving}
              onClick={() => (confirmDelete ? void remove() : setConfirmDelete(true))}
              onBlur={() => setConfirmDelete(false)}
            >
              {confirmDelete ? "Confirm delete" : "Delete"}
            </Btn>
          ) : null}
          <div className="test-result" aria-live="polite">
            {testState.phase === "testing" ? (
              <>
                <span className="spinner" /> Testing…
              </>
            ) : null}
            {testState.phase === "ok" ? (
              <>
                <Icon name="check_circle" size={15} style={{ color: "var(--accent)" }} /> Connection
                OK · {testState.serverVersion}
              </>
            ) : null}
            {testState.phase === "err" ? (
              <span className="test-result-err">{testState.message}</span>
            ) : null}
          </div>
          <Btn variant="text" disabled={testState.phase === "testing"} onClick={() => void test()}>
            Test connection
          </Btn>
          <Btn variant="filled" disabled={saving} onClick={() => void save()}>
            Save
          </Btn>
        </ModalActions>
      </Modal>

      {/* Stacks on top of this modal (the Modal primitive keeps a stack, so Esc
          closes the import dialog first). A sibling, not a child, so it is not
          inside the connect panel's scroll container. */}
      {impOpen ? <ImportUrlSheet onClose={() => setImpOpen(false)} onApply={applyImport} /> : null}
      {dataFileOpen ? (
        <OpenDataFileSheet
          onClose={() => setDataFileOpen(false)}
          onOpen={(picked) => {
            setDataFileOpen(false);
            void openDataFile(picked).then((opened) => {
              if (!opened) return; // already toasted; the form is still here
              toast(t("shell.fileOpen.openedEditable", { name: opened }), "ok");
              onClose();
            });
          }}
        />
      ) : null}
    </>
  );
}
