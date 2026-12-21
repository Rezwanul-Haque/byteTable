// Typed invoke() wrappers for the Consul slice's Tauri commands, plus the TS
// mirrors of the Rust wire types in `src-tauri/src/shared/ports/registry.rs`
// and `src-tauri/src/features/registry`. Field names are camelCase per the
// serde attributes on the Rust side. Cross-feature consumption of this slice's
// api.ts is sanctioned; reaching into its components is not.
//
// Three things to know before using these:
//
// 1. **Every call takes a datacenter.** `undefined` means the agent's own. Keys
//    are not shared between datacenters.
// 2. **A read the token may not make throws `unsupported`, not `database`.**
//    A token that reads keys is often refused sessions, ACL or the Raft peers.
//    Catch `isUnsupported` and say so in place of the view.
// 3. **List rows never carry a secret's value.** `consulKvValues` blanks them;
//    `consulKvGet` is the one call that returns a secret, for the editor.

import { invoke } from "@tauri-apps/api/core";

import { isAppErrorPayload } from "../../../shared/api/error";

/** True when a call failed because the ACL token may not make it. */
export function isUnsupported(error: unknown): boolean {
  return isAppErrorPayload(error) && error.kind === "unsupported";
}

// -- Agent ------------------------------------------------------------------

export interface AgentInfo {
  /** The agent's own datacenter — what an `undefined` datacenter means. */
  datacenter: string;
  nodeName: string;
  version: string;
  server: boolean;
  /** `http://host:8500`. Carries no token. */
  baseUrl: string;
}

// -- Key-value --------------------------------------------------------------

export interface KvEntry {
  key: string;
  /** The value as text. Empty when `binary`, and for a secret in a list. */
  value: string;
  /** The bytes are not text: the key is shown but not edited. */
  binary: boolean;
  /** Size of the value in bytes. */
  size: number;
  flags: number;
  createIndex: number;
  modifyIndex: number;
  /** Non-zero once a session has ever held the key as a lock. */
  lockIndex: number;
  /** The session holding the key as a lock right now. */
  session?: string;
}

export interface PutOutcome {
  /** `false`: Consul refused the check-and-set, and nothing was written. */
  written: boolean;
  /** The key as it is now, or null when it does not exist. */
  entry: KvEntry | null;
}

export interface SearchResult {
  entries: KvEntry[];
  /** More keys or matches exist than a search reads: the list is not complete. */
  capped: boolean;
}

/** One row of `consul kv export`: the value is base64. */
export interface KvExportRow {
  key: string;
  flags: number;
  value: string;
}

export interface ExportResult {
  rows: KvExportRow[];
  /** Secret keys left out. */
  skipped: number;
}

export interface ImportItem {
  key: string;
  value: string;
  flags: number;
}

export interface LockHolder {
  key: string;
  session: string;
}

// -- Catalog ----------------------------------------------------------------

export type CheckStatus = "passing" | "warning" | "critical";

export interface ServiceSummary {
  name: string;
  tags: string[];
}

export interface HealthCheck {
  id: string;
  node: string;
  name: string;
  status: CheckStatus;
  output: string;
  notes: string;
  /** Empty for a node-level check. */
  serviceId: string;
  serviceName: string;
  checkType: string;
  interval: string;
}

export interface ServiceInstance {
  id: string;
  service: string;
  node: string;
  address: string;
  port: number;
  tags: string[];
  status: CheckStatus;
  /** `connect-proxy`, `mesh-gateway`, … or empty. */
  kind: string;
  checks: HealthCheck[];
}

export interface NodeInfo {
  id: string;
  name: string;
  address: string;
  datacenter: string;
  meta: Record<string, string>;
  /** `alive` / `leaving` / `left` / `failed`, when the gossip pool is readable. */
  memberStatus?: string;
  role?: "server" | "client";
  version?: string;
}

export interface RaftPeer {
  node: string;
  address: string;
  leader: boolean;
  voter: boolean;
}

export interface Intention {
  source: string;
  destination: string;
  /** Absent for an L7 intention, which decides per request. */
  action?: "allow" | "deny";
  precedence: number;
  description: string;
}

export interface SessionInfo {
  id: string;
  name: string;
  node: string;
  ttl: string;
  behavior: string;
  checks: string[];
}

/** An ACL token as listed. Never carries the secret id. */
export interface AclToken {
  accessorId: string;
  description: string;
  policies: string[];
  local: boolean;
  createTime: string;
}

export interface AclPolicy {
  id: string;
  name: string;
  description: string;
  /** Filled only by `consulAclPolicy`. */
  rules?: string;
}

export interface HttpConsoleRequest {
  method: string;
  path: string;
  body?: string;
}

export interface HttpConsoleResponse {
  status: number;
  body: unknown;
}

// -- Commands ---------------------------------------------------------------

type Dc = string | undefined;

export const consulAgent = (handleId: string) => invoke<AgentInfo>("consul_agent", { handleId });

export const consulDatacenters = (handleId: string) =>
  invoke<string[]>("consul_datacenters", { handleId });

/** Every key name in the datacenter. Names only. */
export const consulKvKeys = (handleId: string, dc: Dc) =>
  invoke<string[]>("consul_kv_keys", { handleId, dc });

export const consulKvGet = (handleId: string, dc: Dc, key: string) =>
  invoke<KvEntry | null>("consul_kv_get", { handleId, dc, key });

/** The values of the named keys. Keys that vanished are left out. */
export const consulKvValues = (handleId: string, dc: Dc, keys: string[]) =>
  invoke<KvEntry[]>("consul_kv_values", { handleId, dc, keys });

/** Keys whose value contains the text. Secret values are not searched. */
export const consulKvSearch = (handleId: string, dc: Dc, text: string) =>
  invoke<SearchResult>("consul_kv_search", { handleId, dc, text });

export const consulKvCanWrite = (handleId: string, dc: Dc, key: string) =>
  invoke<boolean>("consul_kv_can_write", { handleId, dc, key });

export const consulKvLocks = (handleId: string, dc: Dc) =>
  invoke<LockHolder[]>("consul_kv_locks", { handleId, dc });

export const consulKvExport = (handleId: string, dc: Dc, prefix: string) =>
  invoke<ExportResult>("consul_kv_export", { handleId, dc, prefix });

// The four writes below do NOT record the change. Components call the wrappers
// in `kvWrites.ts`, which go through the change history when it is recording.

/**
 * Write a value. `cas` is the `modifyIndex` the editor last saw (0 means "only
 * if the key does not exist"); `undefined` writes whatever the key holds.
 */
export const consulKvPut = (
  handleId: string,
  dc: Dc,
  key: string,
  value: string,
  cas: number | undefined,
) => invoke<PutOutcome>("consul_kv_put", { handleId, dc, key, value, cas });

/** Delete a key, or with `recurse` a folder. Resolves to how many keys went. */
export const consulKvDelete = (handleId: string, dc: Dc, key: string, recurse: boolean) =>
  invoke<number>("consul_kv_delete", { handleId, dc, key, recurse });

/** Rename (one transaction) or, with `copy`, duplicate. */
export const consulKvMove = (handleId: string, dc: Dc, from: string, to: string, copy: boolean) =>
  invoke<KvEntry>("consul_kv_move", { handleId, dc, from, to, copy });

/** Resolves to how many keys were written. */
export const consulKvImport = (handleId: string, dc: Dc, items: ImportItem[]) =>
  invoke<number>("consul_kv_import", { handleId, dc, items });

export const consulServices = (handleId: string, dc: Dc) =>
  invoke<ServiceSummary[]>("consul_services", { handleId, dc });

export const consulService = (handleId: string, dc: Dc, name: string) =>
  invoke<ServiceInstance[]>("consul_service", { handleId, dc, name });

export const consulChecks = (handleId: string, dc: Dc) =>
  invoke<HealthCheck[]>("consul_checks", { handleId, dc });

export const consulNodes = (handleId: string, dc: Dc) =>
  invoke<NodeInfo[]>("consul_nodes", { handleId, dc });

export const consulRaftPeers = (handleId: string, dc: Dc) =>
  invoke<RaftPeer[]>("consul_raft_peers", { handleId, dc });

export const consulIntentions = (handleId: string, dc: Dc) =>
  invoke<Intention[]>("consul_intentions", { handleId, dc });

export const consulSessions = (handleId: string, dc: Dc) =>
  invoke<SessionInfo[]>("consul_sessions", { handleId, dc });

export const consulAclTokens = (handleId: string, dc: Dc) =>
  invoke<AclToken[]>("consul_acl_tokens", { handleId, dc });

export const consulAclPolicies = (handleId: string, dc: Dc) =>
  invoke<AclPolicy[]>("consul_acl_policies", { handleId, dc });

export const consulAclPolicy = (handleId: string, dc: Dc, id: string) =>
  invoke<AclPolicy>("consul_acl_policy", { handleId, dc, id });

export const consulRawHttp = (handleId: string, request: HttpConsoleRequest) =>
  invoke<HttpConsoleResponse>("consul_raw_http", { handleId, request });
