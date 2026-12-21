// In-memory Consul backend for the /v2 demo.
//
// Serves the `consul_*` commands from `src/features/browse/consul/api.ts` over
// two small datacenters built below. The key-value store follows Consul's own
// rules, because the workspace leans on them: one index that every write
// bumps, check-and-set against a key's ModifyIndex, a rename that applies
// whole or not at all, and a 512 KB value limit.
//
// A read-only session is refused by the router, like every other demo backend.
// Nothing is recorded: the demo's change history covers its SQLite database
// only, so the workspace makes its plain, unrecorded writes here.

import type {
  AclPolicy,
  AclToken,
  AgentInfo,
  CheckStatus,
  ExportResult,
  HealthCheck,
  HttpConsoleRequest,
  HttpConsoleResponse,
  ImportItem,
  Intention,
  KvEntry,
  LockHolder,
  NodeInfo,
  PutOutcome,
  RaftPeer,
  SearchResult,
  ServiceInstance,
  ServiceSummary,
  SessionInfo,
} from "../../features/browse/consul/api";
import { bytes, isMarker, isSecret, keyProblem, KV_LIMIT } from "../../features/browse/consul/kv";
import type { OpenResult } from "../../features/connections/api";
import { HANDLE, fail, type HandlerTable, type InvokeArgs } from "./types";

const VERSION = "1.20.6";
const BASE_URL = "http://consul.byteshop.local:8500";

interface Stored {
  value: string;
  flags: number;
  createIndex: number;
  modifyIndex: number;
  lockIndex: number;
  session?: string;
}

interface ServiceDef {
  name: string;
  tags: string[];
  instances: { id: string; node: string; port: number; status: CheckStatus; output: string }[];
}

interface Datacenter {
  kv: Map<string, Stored>;
  index: number;
  services: ServiceDef[];
  nodes: NodeInfo[];
  intentions: Intention[];
  sessions: SessionInfo[];
  tokens: AclToken[];
  policies: AclPolicy[];
  peers: RaftPeer[];
}

const NOTIFICATIONS = JSON.stringify(
  {
    notificationservice: {
      name: "Notification Service",
      port: "9400",
      alloworigins: "*",
      loglevel: "debug",
      logrequestbody: true,
      logresponsebody: false,
      httpreadtimeout: 60,
      httpwritetimeout: 60,
      httpidleconntimeoutsec: 10,
      httpmaxidleconnsperhost: 10,
      batchmaxsize: 100,
      env: "dev",
      retrybackoffsec: [20, 30, 50],
      email: {
        provider: "smtp",
        host: "smtp.internal",
        port: 587,
        from: "orders@byteshop.dev",
        maxattempts: 5,
      },
      push: { queuename: "byteshop:push", retryintervalsec: 60, inprocessworker: false },
    },
    worker: { port: "9401" },
  },
  null,
  2,
);

const SESSION_CHECKOUT = "6f1c2a9e-4b7d-4e0a-9c3f-2d8b5a1e7c40";
const SESSION_INVENTORY = "b82e0d17-93a4-4f6c-8e21-7a5c3f9d0b16";

/** `[key, value, session?]`. A session marks the key as a held lock. */
const DC1_KV: [string, string, string?][] = [
  ["byteshop/checkout/config/timeout_ms", "8000"],
  ["byteshop/checkout/config/retry", '{"attempts": 3, "backoff_ms": [200, 800, 2000]}'],
  ["byteshop/checkout/feature/one_click", "true"],
  ["byteshop/payments/config/provider", "stripe"],
  ["byteshop/payments/config/capture_mode", "automatic"],
  ["byteshop/payments/secret/api_key", "sk_live_demo_not_a_real_key"],
  ["byteshop/notifications/config", NOTIFICATIONS],
  [
    "byteshop/notifications/config_canary",
    NOTIFICATIONS.replace('"loglevel": "debug"', '"loglevel": "info"').replace(
      '"batchmaxsize": 100',
      '"batchmaxsize": 250',
    ),
  ],
  ["byteshop/inventory/config/reservation_ttl", "900"],
  ["byteshop/inventory/config/warehouses", '["us-east", "eu-west", "ap-south"]'],
  ["byteshop/inventory/feature/backorder", "true"],
  ["byteshop/search/config/typesense_host", "search.service.consul:8108"],
  ["byteshop/search/config/query_by", "name,description,brand"],
  ["byteshop/web/config/cdn_base", "https://cdn.byteshop.dev"],
  [
    "byteshop/web/config/proxy",
    "listen: 8080\nupstreams:\n  - name: api\n    weight: 3\n  - name: web\n    weight: 1\ntimeouts:\n  read: 30s\n  write: 30s",
  ],
  ["byteshop/web/feature/dark_mode", "true"],
  ["byteshop/web/feature/new_nav", "false"],
  ["byteshop/drafts/", ""],
  ["platform/rate_limits/anonymous", "60"],
  ["platform/rate_limits/authenticated", "600"],
  ["platform/maintenance/window", "Sun 02:00-04:00 UTC"],
  ["platform/maintenance/enabled", "false"],
  ["platform/tls/min_version", "TLSv1.3"],
  ["service/checkout/leader", "dc1-client-2:checkout-9f21ab", SESSION_CHECKOUT],
  ["service/inventory/leader", "dc1-client-1:inventory-4c0d77", SESSION_INVENTORY],
];

const SERVICES: ServiceDef[] = [
  {
    name: "api-gateway",
    tags: ["edge", "http"],
    instances: [
      {
        id: "api-gateway-1",
        node: "dc1-client-1",
        port: 8443,
        status: "passing",
        output: "HTTP GET /healthz: 200 OK",
      },
      {
        id: "api-gateway-2",
        node: "dc1-client-2",
        port: 8443,
        status: "passing",
        output: "HTTP GET /healthz: 200 OK",
      },
    ],
  },
  {
    name: "checkout",
    tags: ["v2", "http"],
    instances: [
      {
        id: "checkout-9f21ab",
        node: "dc1-client-2",
        port: 9100,
        status: "passing",
        output: "HTTP GET /health: 200 OK",
      },
      {
        id: "checkout-4410cd",
        node: "dc1-client-3",
        port: 9100,
        status: "warning",
        output: "HTTP GET /health: 200 OK, p99 1.8s over the 1s budget",
      },
      {
        id: "checkout-canary",
        node: "dc1-client-1",
        port: 9100,
        status: "passing",
        output: "HTTP GET /health: 200 OK",
      },
    ],
  },
  {
    name: "consul",
    tags: [],
    instances: [
      {
        id: "consul",
        node: "dc1-server-1",
        port: 8300,
        status: "passing",
        output: "Agent alive and reachable",
      },
    ],
  },
  {
    name: "inventory",
    tags: ["http"],
    instances: [
      {
        id: "inventory-4c0d77",
        node: "dc1-client-1",
        port: 9200,
        status: "passing",
        output: "TCP connect 10.0.2.11:9200: Success",
      },
    ],
  },
  {
    name: "notifications",
    tags: ["worker"],
    instances: [
      {
        id: "notifications-7be1",
        node: "dc1-client-3",
        port: 9400,
        status: "critical",
        output:
          'Get "http://10.0.2.13:9400/health": dial tcp 10.0.2.13:9400: connect: connection refused',
      },
      {
        id: "notifications-2aa9",
        node: "dc1-client-2",
        port: 9400,
        status: "passing",
        output: "HTTP GET /health: 200 OK",
      },
    ],
  },
  {
    name: "payments",
    tags: ["pci", "http"],
    instances: [
      {
        id: "payments-51c0",
        node: "dc1-client-2",
        port: 9300,
        status: "passing",
        output: "HTTP GET /health: 200 OK",
      },
    ],
  },
  {
    name: "web",
    tags: ["storefront", "http"],
    instances: [
      {
        id: "web-1",
        node: "dc1-client-1",
        port: 8080,
        status: "passing",
        output: "HTTP GET /: 200 OK",
      },
      {
        id: "web-2",
        node: "dc1-client-3",
        port: 8080,
        status: "passing",
        output: "HTTP GET /: 200 OK",
      },
    ],
  },
];

const NODE_ADDRESS: Record<string, string> = {
  "dc1-server-1": "10.0.1.11",
  "dc1-server-2": "10.0.1.12",
  "dc1-server-3": "10.0.1.13",
  "dc1-client-1": "10.0.2.11",
  "dc1-client-2": "10.0.2.12",
  "dc1-client-3": "10.0.2.13",
};

const INTENTIONS: Intention[] = [
  {
    source: "api-gateway",
    destination: "web",
    action: "allow",
    precedence: 9,
    description: "Edge to the storefront",
  },
  {
    source: "api-gateway",
    destination: "checkout",
    action: "allow",
    precedence: 9,
    description: "Edge to the checkout API",
  },
  {
    source: "web",
    destination: "inventory",
    action: "allow",
    precedence: 9,
    description: "Stock badges on product pages",
  },
  {
    source: "checkout",
    destination: "payments",
    action: "allow",
    precedence: 9,
    description: "Authorize and capture",
  },
  {
    source: "checkout",
    destination: "inventory",
    action: "allow",
    precedence: 9,
    description: "Reserve stock",
  },
  {
    source: "checkout",
    destination: "notifications",
    action: "allow",
    precedence: 9,
    description: "Order confirmation",
  },
  {
    source: "*",
    destination: "payments",
    action: "deny",
    precedence: 8,
    description: "PCI scope: only checkout may call payments",
  },
  {
    source: "*",
    destination: "*",
    action: "deny",
    precedence: 5,
    description: "Default deny inside the mesh",
  },
];

const POLICIES: AclPolicy[] = [
  {
    id: "p-global-read",
    name: "global-read",
    description: "Read-only across the catalog and key-value.",
    rules:
      'key_prefix "" { policy = "read" }\nservice_prefix "" { policy = "read" }\nnode_prefix "" { policy = "read" }',
  },
  {
    id: "p-checkout-write",
    name: "checkout-write",
    description: "Checkout owns its config folder and its registration.",
    rules:
      'key_prefix "byteshop/checkout/" { policy = "write" }\nservice "checkout" { policy = "write" }\nsession_prefix "" { policy = "write" }',
  },
  {
    id: "p-payments-pci",
    name: "payments-pci",
    description: "PCI scope: no key read outside its own folder.",
    rules:
      'key_prefix "byteshop/payments/" { policy = "write" }\nservice "payments" { policy = "write" }',
  },
];

const TOKENS: AclToken[] = [
  {
    accessorId: "0f7a3c21-58d4-4e9b-b6a0-1c2d3e4f5a6b",
    description: "checkout service token",
    policies: ["checkout-write"],
    local: false,
    createTime: "2026-05-14T09:12:00Z",
  },
  {
    accessorId: "7c1e9d02-a4b6-4f38-8d57-9e0f1a2b3c4d",
    description: "payments service token",
    policies: ["payments-pci"],
    local: false,
    createTime: "2026-01-08T16:40:00Z",
  },
  {
    accessorId: "3b5d7f90-12ce-4a6b-9f84-5d6e7f8091a2",
    description: "grafana scrape",
    policies: ["global-read"],
    local: true,
    createTime: "2026-10-30T11:05:00Z",
  },
];

function build(kv: [string, string, string?][], full: boolean): Datacenter {
  const dc: Datacenter = {
    kv: new Map(),
    index: 8400,
    services: full ? SERVICES : SERVICES.filter((s) => s.name === "consul"),
    nodes: Object.entries(NODE_ADDRESS)
      .filter(([name]) => full || name.includes("server"))
      .map(([name, address]) => ({
        id: "node-" + name,
        name,
        address,
        datacenter: full ? "dc1" : "dc2",
        meta: { "consul-network-segment": "" },
        memberStatus: "alive",
        role: name.includes("server") ? ("server" as const) : ("client" as const),
        version: VERSION,
      })),
    intentions: INTENTIONS,
    sessions: full
      ? [
          {
            id: SESSION_CHECKOUT,
            name: "checkout-leader",
            node: "dc1-client-2",
            ttl: "15s",
            behavior: "release",
            checks: ["serfHealth", "service:checkout-9f21ab"],
          },
          {
            id: SESSION_INVENTORY,
            name: "inventory-leader",
            node: "dc1-client-1",
            ttl: "15s",
            behavior: "release",
            checks: ["serfHealth"],
          },
          {
            id: "e4a09c55-1d2f-4b8e-a7c6-0f3e5d7b9a12",
            name: "nightly-reindex",
            node: "dc1-client-3",
            ttl: "30s",
            behavior: "delete",
            checks: ["serfHealth"],
          },
        ]
      : [],
    tokens: TOKENS,
    policies: POLICIES,
    peers: ["dc1-server-1", "dc1-server-2", "dc1-server-3"].map((node, i) => ({
      node,
      address: NODE_ADDRESS[node] + ":8300",
      leader: i === 0,
      voter: true,
    })),
  };
  for (const [key, value, session] of kv) {
    const index = ++dc.index;
    dc.kv.set(key, {
      value,
      flags: 0,
      createIndex: index - 1200,
      modifyIndex: index,
      lockIndex: session ? 1 : 0,
      ...(session ? { session } : {}),
    });
  }
  return dc;
}

function load(): Record<string, Datacenter> {
  return {
    dc1: build(DC1_KV, true),
    // Datacenters do not share keys: dc2 has the platform keys and its own
    // copy of one config, with four settings set differently.
    dc2: build(
      [
        ...DC1_KV.filter(([k]) => k.startsWith("platform/")),
        [
          "byteshop/notifications/config",
          NOTIFICATIONS.replace('"loglevel": "debug"', '"loglevel": "warn"')
            .replace('"logrequestbody": true', '"logrequestbody": false')
            .replace('"env": "dev"', '"env": "prod"')
            .replace('"host": "smtp.internal"', '"host": "smtp.eu.internal"'),
        ],
      ],
      false,
    ),
  };
}

let datacenters = load();

export function resetConsul(): void {
  datacenters = load();
}

const AGENT: AgentInfo = {
  datacenter: "dc1",
  nodeName: "dc1-server-1",
  version: VERSION,
  server: true,
  baseUrl: BASE_URL,
};

export function consulOpenResult(wantReadOnly: boolean): OpenResult {
  return {
    handleId: HANDLE.consul,
    engineInfo: { engine: "consul", serverVersion: VERSION },
    kind: "consul",
    schemas: [],
    readOnly: wantReadOnly,
  };
}

function dcOf(args: InvokeArgs): Datacenter {
  const name = typeof args.dc === "string" && args.dc ? args.dc : AGENT.datacenter;
  return datacenters[name] ?? fail("database", `No path to datacenter '${name}'.`);
}

const entryOf = (key: string, s: Stored): KvEntry => ({
  key,
  value: s.value,
  binary: false,
  size: bytes(s.value),
  flags: s.flags,
  createIndex: s.createIndex,
  modifyIndex: s.modifyIndex,
  lockIndex: s.lockIndex,
  ...(s.session ? { session: s.session } : {}),
});

const get = (dc: Datacenter, key: string): KvEntry | null => {
  const s = dc.kv.get(key);
  return s ? entryOf(key, s) : null;
};

/** A list row never carries a secret's value. */
const forList = (e: KvEntry): KvEntry => (isSecret(e.key) ? { ...e, value: "" } : e);

function store(dc: Datacenter, key: string, value: string, flags?: number): void {
  const index = ++dc.index;
  const old = dc.kv.get(key);
  dc.kv.set(key, {
    value,
    flags: flags ?? old?.flags ?? 0,
    createIndex: old?.createIndex ?? index,
    modifyIndex: index,
    lockIndex: old?.lockIndex ?? 0,
    ...(old?.session ? { session: old.session } : {}),
  });
}

function checkValue(value: string): void {
  if (bytes(value) > KV_LIMIT)
    fail("invalid", "The value is larger than the 512 KB Consul accepts.");
}

function put(dc: Datacenter, key: string, value: string, cas: number | undefined): PutOutcome {
  checkValue(value);
  const before = dc.kv.get(key);
  if (!before && keyProblem(key.replace(/\/$/, "")))
    fail("invalid", `'${key}' is not a usable key name.`);
  if (cas !== undefined && cas !== null && (before?.modifyIndex ?? 0) !== cas) {
    return { written: false, entry: get(dc, key) };
  }
  store(dc, key, value);
  return { written: true, entry: get(dc, key) };
}

function remove(dc: Datacenter, key: string, recurse: boolean): number {
  const victims = [...dc.kv.keys()].filter((k) => (recurse ? k.startsWith(key) : k === key));
  if (recurse && !key)
    fail("invalid", "Name a folder to delete; the whole store is not deleted from here.");
  let deleted = 0;
  for (const k of victims) {
    dc.kv.delete(k);
    if (isMarker(k)) continue;
    deleted++;
  }
  return deleted;
}

function move(dc: Datacenter, from: string, to: string, copy: boolean): KvEntry {
  const problem = keyProblem(to);
  if (problem || isMarker(to)) fail("invalid", `'${to}' is not a usable key name.`);
  const source = dc.kv.get(from) ?? fail("notFound", `Not found: the key '${from}'`);
  if (dc.kv.has(to)) fail("invalid", `Invalid: a key named '${to}' already exists`);
  // Both steps together, like the transaction the desktop app sends.
  store(dc, to, source.value, source.flags);
  if (!copy) {
    dc.kv.delete(from);
  }
  return get(dc, to)!;
}

// -- catalog -----------------------------------------------------------------

const checksOf = (dc: Datacenter): HealthCheck[] => [
  ...dc.nodes.map((n) => ({
    id: "serfHealth",
    node: n.name,
    name: "Serf Health Status",
    status: "passing" as const,
    output: "Agent alive and reachable",
    notes: "",
    serviceId: "",
    serviceName: "",
    checkType: "",
    interval: "",
  })),
  ...dc.services
    .filter((s) => s.name !== "consul")
    .flatMap((s) =>
      s.instances.map((i) => ({
        id: "service:" + i.id,
        node: i.node,
        name: s.name + " health",
        status: i.status,
        output: i.output,
        notes: "",
        serviceId: i.id,
        serviceName: s.name,
        checkType: "http",
        interval: "10s",
      })),
    ),
];

function instancesOf(dc: Datacenter, name: string): ServiceInstance[] {
  const svc = dc.services.find((s) => s.name === name);
  if (!svc) return [];
  const checks = checksOf(dc);
  return svc.instances.map((i) => ({
    id: i.id,
    service: svc.name,
    node: i.node,
    address: NODE_ADDRESS[i.node] ?? "",
    port: i.port,
    tags: svc.tags,
    status: i.status,
    kind: "",
    checks: checks.filter((c) => c.serviceId === i.id || (c.node === i.node && !c.serviceId)),
  }));
}

/** The slice of the HTTP API the demo console answers. */
function rawHttp(request: HttpConsoleRequest): HttpConsoleResponse {
  const method = request.method.toUpperCase();
  const [path = "", query = ""] = request.path.split("?");
  const params = new URLSearchParams(query);
  const dc = dcOf({ dc: params.get("dc") ?? undefined });
  const ok = (body: unknown): HttpConsoleResponse => ({ status: 200, body });
  const route = path.replace(/^\/v1\//, "");

  if (route.startsWith("kv/")) {
    const key = route.slice(3);
    if (method === "GET") {
      if (params.has("keys")) {
        const keys = [...dc.kv.keys()].filter((k) => k.startsWith(key)).sort();
        return keys.length ? ok(keys) : { status: 404, body: "" };
      }
      const list = params.has("recurse")
        ? [...dc.kv.entries()].filter(([k]) => k.startsWith(key))
        : [...dc.kv.entries()].filter(([k]) => k === key);
      if (!list.length) return { status: 404, body: "" };
      return ok(
        list.map(([k, s]) => ({
          LockIndex: s.lockIndex,
          Key: k,
          Flags: s.flags,
          Value: isSecret(k) ? "<hidden in the demo>" : btoa(unescape(encodeURIComponent(s.value))),
          CreateIndex: s.createIndex,
          ModifyIndex: s.modifyIndex,
        })),
      );
    }
    if (method === "PUT") {
      const cas = params.get("cas");
      return ok(put(dc, key, request.body ?? "", cas === null ? undefined : Number(cas)).written);
    }
    if (method === "DELETE") {
      remove(dc, key, params.has("recurse"));
      return ok(true);
    }
  }
  if (method !== "GET")
    return {
      status: 405,
      body: "The demo console only writes key-value. Download ByteTable for the full API.",
    };
  if (route === "status/leader") return ok(dc.peers.find((p) => p.leader)?.address ?? "");
  if (route === "status/peers") return ok(dc.peers.map((p) => p.address));
  if (route === "catalog/datacenters") return ok(Object.keys(datacenters));
  if (route === "catalog/services")
    return ok(Object.fromEntries(dc.services.map((s) => [s.name, s.tags])));
  if (route === "catalog/nodes") {
    return ok(
      dc.nodes.map((n) => ({
        ID: n.id,
        Node: n.name,
        Address: n.address,
        Datacenter: n.datacenter,
      })),
    );
  }
  if (route.startsWith("health/state/")) {
    const want = route.slice("health/state/".length);
    return ok(
      checksOf(dc)
        .filter((c) => want === "any" || c.status === want)
        .map((c) => ({
          Node: c.node,
          CheckID: c.id,
          Name: c.name,
          Status: c.status,
          ServiceName: c.serviceName,
          Output: c.output,
        })),
    );
  }
  if (route.startsWith("health/service/")) {
    return ok(
      instancesOf(dc, route.slice("health/service/".length)).map((i) => ({
        Node: { Node: i.node, Address: i.address },
        Service: { ID: i.id, Service: i.service, Tags: i.tags, Port: i.port },
        Checks: i.checks.map((c) => ({
          CheckID: c.id,
          Name: c.name,
          Status: c.status,
          Output: c.output,
        })),
      })),
    );
  }
  if (route === "session/list")
    return ok(
      dc.sessions.map((s) => ({
        ID: s.id,
        Name: s.name,
        Node: s.node,
        TTL: s.ttl,
        Behavior: s.behavior,
      })),
    );
  if (route === "connect/intentions") {
    return ok(
      dc.intentions.map((i) => ({
        SourceName: i.source,
        DestinationName: i.destination,
        Action: i.action,
        Precedence: i.precedence,
      })),
    );
  }
  if (route === "agent/self")
    return ok({
      Config: {
        Datacenter: AGENT.datacenter,
        NodeName: AGENT.nodeName,
        Server: true,
        Version: VERSION,
      },
    });
  return {
    status: 404,
    body: "The demo does not serve this route. Download ByteTable to use the full Consul API.",
  };
}

export const consulHandlers: HandlerTable = {
  consul_agent: () => AGENT,
  consul_datacenters: () => Object.keys(datacenters),
  consul_kv_keys: (a) => [...dcOf(a).kv.keys()].sort(),
  consul_kv_get: (a) => get(dcOf(a), a.key),
  consul_kv_values: (a) => {
    const dc = dcOf(a);
    return (a.keys as string[]).flatMap((k) => {
      const e = get(dc, k);
      return e ? [forList(e)] : [];
    });
  },
  consul_kv_search: (a): SearchResult => {
    const q = String(a.text ?? "")
      .trim()
      .toLowerCase();
    if (!q) return { entries: [], capped: false };
    const dc = dcOf(a);
    return {
      entries: [...dc.kv.entries()]
        .filter(([k, s]) => !isMarker(k) && !isSecret(k) && s.value.toLowerCase().includes(q))
        .map(([k, s]) => entryOf(k, s)),
      capped: false,
    };
  },
  consul_kv_can_write: () => true,
  consul_kv_locks: (a): LockHolder[] =>
    [...dcOf(a).kv.entries()].flatMap(([key, s]) =>
      s.session ? [{ key, session: s.session }] : [],
    ),
  consul_kv_export: (a): ExportResult => {
    const rows = [...dcOf(a).kv.entries()]
      .filter(([k]) => k.startsWith(a.prefix ?? "") && !isMarker(k))
      .sort(([x], [y]) => x.localeCompare(y));
    return {
      rows: rows
        .filter(([k]) => !isSecret(k))
        .map(([key, s]) => ({
          key,
          flags: s.flags,
          value: btoa(unescape(encodeURIComponent(s.value))),
        })),
      skipped: rows.filter(([k]) => isSecret(k)).length,
    };
  },
  consul_kv_put: (a) => {
    return put(dcOf(a), a.key, a.value, a.cas ?? undefined);
  },
  consul_kv_delete: (a) => {
    return remove(dcOf(a), a.key, a.recurse === true);
  },
  consul_kv_move: (a) => {
    return move(dcOf(a), a.from, a.to, a.copy === true);
  },
  consul_kv_import: (a) => {
    const dc = dcOf(a);
    let written = 0;
    for (const item of a.items as ImportItem[]) {
      checkValue(item.value);
      const before = dc.kv.get(item.key);
      if (before?.value === item.value) continue;
      store(dc, item.key, item.value, item.flags);
      written++;
    }
    return written;
  },
  consul_services: (a): ServiceSummary[] =>
    dcOf(a).services.map((s) => ({ name: s.name, tags: s.tags })),
  consul_service: (a) => instancesOf(dcOf(a), a.name),
  consul_checks: (a) => checksOf(dcOf(a)),
  consul_nodes: (a) => dcOf(a).nodes,
  consul_raft_peers: (a) => dcOf(a).peers,
  consul_intentions: (a) => dcOf(a).intentions,
  consul_sessions: (a) => dcOf(a).sessions,
  consul_acl_tokens: (a) => dcOf(a).tokens,
  consul_acl_policies: (a): AclPolicy[] =>
    dcOf(a).policies.map((p) => ({ id: p.id, name: p.name, description: p.description })),
  consul_acl_policy: (a) =>
    dcOf(a).policies.find((p) => p.id === a.id) ?? fail("notFound", "Consul has no such policy."),
  consul_raw_http: (a) => rawHttp(a.request as HttpConsoleRequest),
};
