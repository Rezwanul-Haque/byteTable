// The demo's Elasticsearch: a small three-node cluster in memory, answering
// every command the workspace calls. It has the cases the screens exist for: a
// catalogue behind an alias, orders with a nested list, a log data stream, an
// index that asks for more copies than the cluster can hold (yellow), a closed
// index and two system indices.
//
// It evaluates the part of Query DSL the filter builder writes, on the shapes
// `src-tauri/src/engines/elasticsearch` returns.

import type { OpenResult } from "../../features/connections/api";
import type {
  AliasInfo,
  ConsoleRequest,
  ConsoleResponse,
  DeleteOutcome,
  DocRef,
  DocSave,
  DocText,
  FieldInfo,
  Health,
  Hit,
  IndexInfo,
  IndexSettings,
  Json,
  JsonObject,
  NodeInfo,
  Overview,
  SaveOutcome,
  SearchPage,
  ShardInfo,
  ShardMap,
  StreamInfo,
  TemplateInfo,
  TimeBucket,
} from "../../features/browse/elasticsearch/api";
import { isDate, isNumeric, isText, valueAt } from "../../features/browse/elasticsearch/fields";
import { STEPS } from "../../features/browse/elasticsearch/histogram";
import { fail, HANDLE, type HandlerTable } from "./types";

const VERSION = "8.15.1";
const CLUSTER = {
  name: "byteshop-search",
  version: VERSION,
  lucene: "9.11.1",
  baseUrl: "https://search.byteshop.local:9200",
};
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

interface Doc {
  id: string;
  version: number;
  seqNo: number;
  source: JsonObject;
}
interface Index {
  name: string;
  open: boolean;
  primaries: number;
  created: number;
  settings: IndexSettings;
  /** Alias → whether it takes writes here. */
  aliases: Record<string, boolean>;
  properties: JsonObject;
  stream: string | null;
  docs: Doc[];
}

const NODES: NodeInfo[] = [
  ["es-node-1", "10.0.4.11", ["master", "data", "ingest"], true, 61, 48, 12, "41d"],
  ["es-node-2", "10.0.4.12", ["master", "data", "ingest"], false, 54, 51, 9, "41d"],
  ["es-node-3", "10.0.4.13", ["master", "data"], false, 72, 44, 17, "12d"],
].map(([name, ip, roles, master, heap, disk, cpu, uptime]) => ({
  name: name as string,
  ip: ip as string,
  roles: roles as string[],
  master: master as boolean,
  heapPercent: heap as number,
  diskPercent: disk as number,
  cpuPercent: cpu as number,
  uptime: uptime as string,
  shards: null,
}));

const TEMPLATES: TemplateInfo[] = [
  {
    name: "audit",
    patterns: ["audit-*"],
    dataStream: false,
    priority: 100,
    policy: null,
    managed: false,
  },
  {
    name: "logs",
    patterns: ["logs-*-*"],
    dataStream: true,
    priority: 100,
    policy: "logs",
    managed: true,
  },
  {
    name: "logs-byteshop",
    patterns: ["logs-byteshop-*"],
    dataStream: true,
    priority: 200,
    policy: "logs-30d",
    managed: false,
  },
];

// -- sample data ------------------------------------------------------------------

const KW: JsonObject = { type: "keyword" };
const DATE: JsonObject = { type: "date" };
const INT: JsonObject = { type: "integer" };
const MONEY: JsonObject = { type: "scaled_float", scaling_factor: 100 };
const TEXT: JsonObject = { type: "text", fields: { keyword: { type: "keyword" } } };
const ENGLISH: JsonObject = { ...TEXT, analyzer: "english" };
const props = (properties: JsonObject): JsonObject => ({ properties });

const PRODUCT_FIELDS: JsonObject = {
  sku: KW,
  name: ENGLISH,
  description: { type: "text", analyzer: "english" },
  category: KW,
  brand: KW,
  price: MONEY,
  stock: INT,
  in_stock: { type: "boolean" },
  tags: KW,
  created_at: DATE,
};
const ORDER_FIELDS: JsonObject = {
  order_id: { type: "long" },
  status: KW,
  customer: props({ name: TEXT, email: KW }),
  shipping: props({ country: KW, method: KW }),
  items: { type: "nested", properties: { sku: KW, name: TEXT, qty: INT, price: MONEY } },
  total: MONEY,
  paid: { type: "boolean" },
  created_at: DATE,
};
const LOG_FIELDS: JsonObject = {
  "@timestamp": DATE,
  level: KW,
  message: { type: "text" },
  service: KW,
  host: props({ name: KW }),
  http: props({ method: KW, path: KW, status: { type: "short" } }),
  duration_ms: INT,
};
const AUDIT_FIELDS: JsonObject = {
  "@timestamp": DATE,
  actor: KW,
  action: KW,
  target: KW,
  ip: { type: "ip" },
  ok: { type: "boolean" },
};

const PRODUCTS: [string, string, string, number, string, string[]][] = [
  [
    "Mechanical Keyboard 87",
    "Keyboards",
    "Keyforge",
    129.9,
    "Compact board with hot-swap switches.",
    ["mechanical", "usb-c"],
  ],
  [
    "Mechanical Keyboard 104",
    "Keyboards",
    "Keyforge",
    149,
    "Full-size keyboard with a number pad.",
    ["mechanical", "rgb"],
  ],
  [
    "Low Profile Wireless Keyboard",
    "Keyboards",
    "Northwind",
    89.5,
    "Slim keyboard that pairs with three devices.",
    ["wireless"],
  ],
  [
    "Ergonomic Split Keyboard",
    "Keyboards",
    "Tenkey",
    219,
    "Split layout that keeps wrists straight.",
    ["ergonomic"],
  ],
  [
    "27 inch 4K Monitor",
    "Monitors",
    "Lumen",
    399,
    "IPS panel with a USB-C port that charges a laptop.",
    ["4k", "usb-c"],
  ],
  [
    "34 inch Ultrawide Monitor",
    "Monitors",
    "Lumen",
    549,
    "Curved display for side by side windows.",
    ["ultrawide"],
  ],
  [
    "Wireless Mouse",
    "Mice",
    "Northwind",
    39,
    "Quiet mouse with a battery that lasts a year.",
    ["wireless", "office"],
  ],
  [
    "Vertical Ergonomic Mouse",
    "Mice",
    "Tenkey",
    54,
    "Vertical grip that reduces forearm twist.",
    ["ergonomic"],
  ],
  [
    "USB-C Dock 11-in-1",
    "Docks",
    "Portly",
    119,
    "Dock with two HDMI ports and 100 W charging.",
    ["usb-c", "hdmi"],
  ],
  [
    "Noise Cancelling Headphones",
    "Audio",
    "Sonar",
    279,
    "Over-ear wireless headphones.",
    ["wireless", "anc"],
  ],
  [
    "USB Condenser Microphone",
    "Audio",
    "Sonar",
    99,
    "Plug and play microphone for calls.",
    ["streaming"],
  ],
  ["4K Webcam", "Cameras", "Lumen", 149, "Webcam with auto framing.", ["4k", "streaming"]],
  ["Laptop Stand", "Accessories", "Northwind", 34, "Aluminium stand for eye level.", ["office"]],
  ["Desk Mat XL", "Accessories", "Keyforge", 24, "Felt mat for a keyboard and mouse.", ["office"]],
];
const PEOPLE = [
  ["Amira Haddad", "DE"],
  ["Jonas Weber", "DE"],
  ["Sofia Rossi", "IT"],
  ["Liam Murphy", "IE"],
  ["Noah Jansen", "NL"],
  ["Elena Petrova", "BG"],
  ["Ingrid Larsen", "NO"],
] as const;

let indices: Index[] = [];
let nextSeq = 1;
let nextId = 1;

/** The same cluster every time, ending now: a chart of the last day is full. */
function build(): Index[] {
  const now = Date.now();
  let seed = 11;
  const random = () => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return (seed >>> 8) / 16777216;
  };
  const int = (a: number, b: number) => a + Math.floor(random() * (b - a + 1));
  const pick = <T>(list: readonly T[]): T => list[int(0, list.length - 1)]!;
  const iso = (t: number) => new Date(t).toISOString().replace(/\.\d+Z$/, "Z");
  const day = (back: number) =>
    iso(now - back * DAY)
      .slice(0, 10)
      .replace(/-/g, ".");
  const docs = (list: [string, JsonObject][]): Doc[] =>
    list.map(([id, source]) => ({ id, version: int(1, 4), seqNo: nextSeq++, source }));
  const index = (name: string, over: Partial<Index> & { replicas?: number }): Index => ({
    name,
    open: true,
    primaries: 1,
    created: now - 200 * DAY,
    aliases: {},
    properties: {},
    stream: null,
    docs: [],
    ...over,
    settings: { replicas: over.replicas ?? 1, refreshInterval: "1s", readOnly: false },
  });

  const products = PRODUCTS.map(([name, category, brand, price, description, tags], i) => {
    const stock = i % 7 === 3 ? 0 : int(4, 240);
    const sku = brand.slice(0, 2).toUpperCase() + "-" + (1001 + i);
    return [
      "p-" + (1001 + i),
      {
        sku,
        name,
        description,
        category,
        brand,
        price,
        stock,
        in_stock: stock > 0,
        tags,
        created_at: iso(now - int(20, 700) * DAY),
      },
    ] as [string, JsonObject];
  });
  const orders = Array.from({ length: 96 }, (_, i): [string, JsonObject] => {
    const [name, country] = pick(PEOPLE);
    const items = Array.from({ length: int(1, 3) }, () => {
      const p = pick(products)[1];
      return { sku: p.sku!, name: p.name!, qty: int(1, 3), price: p.price! };
    });
    const total = items.reduce((a, x) => a + x.qty * (x.price as number), 0);
    return [
      "o-" + (20481 + i),
      {
        order_id: 20481 + i,
        status: pick(["delivered", "delivered", "shipped", "shipped", "pending", "cancelled"]),
        customer: { name, email: name.toLowerCase().replace(" ", ".") + "@example.com" },
        shipping: { country, method: pick(["standard", "standard", "express", "pickup"]) },
        items,
        total: Math.round(total * 100) / 100,
        paid: random() > 0.08,
        created_at: iso(now - int(1, 30 * 24) * HOUR),
      },
    ];
  });
  const logs = [2, 1, 0].map((back) =>
    Array.from({ length: 80 }, (_, i): [string, JsonObject] => {
      const level = pick(["info", "info", "info", "info", "warn", "error", "debug"]);
      const slow = level === "warn" || level === "error";
      const messages: Record<string, string[]> = {
        info: ["request completed", "cache hit", "order placed"],
        warn: ["slow query", "retrying upstream call"],
        error: ["upstream timed out", "database connection reset"],
        debug: ["cache miss"],
      };
      return [
        "l" + back + "-" + i.toString(36).padStart(4, "0"),
        {
          "@timestamp": iso(now - back * DAY - int(0, 23) * HOUR - int(0, 3599) * 1000),
          level,
          message: pick(messages[level]!),
          service: pick(["api", "api", "worker", "gateway"]),
          host: { name: "api-" + int(1, 4) },
          http: {
            method: pick(["GET", "GET", "POST"]),
            path: pick(["/api/products", "/api/cart", "/api/checkout", "/api/orders", "/healthz"]),
            status: level === "error" ? pick([500, 502, 504]) : pick([200, 200, 201, 304]),
          },
          duration_ms: slow ? int(800, 3200) : int(4, 320),
        },
      ];
    }),
  );
  const audit = Array.from({ length: 28 }, (_, i): [string, JsonObject] => [
    "a-" + (700 + i),
    {
      "@timestamp": iso(now - int(1, 20 * 24) * HOUR),
      actor: pick(PEOPLE)[0].split(" ")[0]!.toLowerCase(),
      action: pick(["login", "login", "export", "role.change", "order.refund"]),
      target: pick(["orders", "products", "users", "settings"]),
      ip: "10.0." + int(0, 9) + "." + int(2, 250),
      ok: random() > 0.1,
    },
  ]);
  return [
    index("products-v3", {
      created: now - 64 * DAY,
      aliases: { products: true, "search-all": false },
      properties: PRODUCT_FIELDS,
      docs: docs(products),
    }),
    index("products-v2", {
      open: false,
      created: now - 310 * DAY,
      properties: PRODUCT_FIELDS,
      docs: docs(products.slice(0, 9).map(([id, s]) => [id, { ...s }])),
    }),
    index("orders", {
      primaries: 3,
      created: now - 400 * DAY,
      aliases: { "search-all": false },
      properties: ORDER_FIELDS,
      docs: docs(orders),
    }),
    index("audit-" + day(26).slice(0, 7), {
      replicas: 3,
      created: now - 26 * DAY,
      properties: AUDIT_FIELDS,
      docs: docs(audit),
    }),
    ...[2, 1, 0].map((back, i) =>
      index(".ds-logs-byteshop-api-" + day(back) + "-00000" + (i + 1), {
        stream: "logs-byteshop-api",
        created: now - back * DAY - 9 * HOUR,
        properties: LOG_FIELDS,
        docs: docs(logs[i]!),
      }),
    ),
    index(".kibana_8.15.1_001", {
      created: now - 120 * DAY,
      properties: { type: KW, updated_at: DATE },
      docs: docs([["space:default", { type: "space", updated_at: iso(now - 120 * DAY) }]]),
    }),
    index(".security-7", {
      created: now - 400 * DAY,
      properties: { type: KW },
      docs: docs([["role-mapping", { type: "role-mapping" }]]),
    }),
  ];
}

const all = (): Index[] => (indices.length ? indices : (indices = build()));

export function resetElastic(): void {
  indices = [];
}

export function elasticOpenResult(readOnly: boolean): OpenResult {
  return {
    handleId: HANDLE.elasticsearch,
    engineInfo: { engine: "elasticsearch", serverVersion: VERSION },
    kind: "elasticsearch",
    schemas: [],
    readOnly,
  };
}

// -- the cluster --------------------------------------------------------------------

/** A refusal in Elasticsearch's words, as the backend passes it on. */
const refuse = (type: string, reason: string, kind: "database" | "notFound" = "database"): never =>
  fail(kind, type + ": " + reason);

const byStream = (name: string) =>
  all()
    .filter((i) => i.stream === name)
    .sort((a, b) => a.created - b.created);

/** The indices behind a name, a comma list or a pattern. */
function resolve(target: string): Index[] {
  const out = target.split(",").flatMap((name) => {
    if (name === "_all" || name.includes("*")) {
      const re = new RegExp(
        "^" + (name === "_all" ? ".*" : name.replace(/[.+?]/g, "\\$&").replace(/\*/g, ".*")) + "$",
      );
      return all().filter((i) => re.test(i.stream ?? i.name) && (i.stream || i.name[0] !== "."));
    }
    const found = all().filter((i) => i.name === name || name in i.aliases || i.stream === name);
    return found.length
      ? found
      : refuse("index_not_found_exception", "no such index [" + name + "]", "notFound");
  });
  return [...new Set(out)];
}
const one = (name: string): Index =>
  all().find((i) => i.name === name) ??
  refuse("index_not_found_exception", "no such index [" + name + "]", "notFound");

/** Two copies of a shard never share a node, so copies past the number of
 *  nodes have nowhere to go. */
function shardsOf(i: Index): ShardInfo[] {
  if (!i.open) return [];
  const each = Math.round(i.docs.length / i.primaries);
  return Array.from({ length: i.primaries }, (_, s) =>
    Array.from({ length: 1 + i.settings.replicas }, (_, copy): ShardInfo => {
      const placed = copy < NODES.length;
      return {
        index: i.name,
        shard: s,
        primary: copy === 0,
        state: placed ? "STARTED" : "UNASSIGNED",
        docs: placed ? each : null,
        bytes: placed ? Math.round(bytesOf(i) / i.primaries) : null,
        node: placed ? NODES[(s + copy) % NODES.length]!.name : null,
      };
    }),
  ).flat();
}
const bytesOf = (i: Index) => JSON.stringify(i.docs.map((d) => d.source)).length;
const healthOf = (i: Index): Health =>
  shardsOf(i).some((s) => s.node === null) ? "yellow" : "green";

function overview(): Overview {
  const shards = all().flatMap(shardsOf);
  const placed = shards.filter((s) => s.node !== null);
  const names = [...new Set(all().flatMap((i) => Object.keys(i.aliases)))].sort();
  const streams = [...new Set(all().flatMap((i) => i.stream ?? []))];
  return {
    cluster: { ...CLUSTER },
    health: {
      status: all().some((i) => healthOf(i) === "yellow") ? "yellow" : "green",
      nodes: NODES.length,
      dataNodes: NODES.length,
      activePrimaryShards: placed.filter((s) => s.primary).length,
      activeShards: placed.length,
      unassignedShards: shards.length - placed.length,
    },
    indices: all().map((i): IndexInfo => {
      const copies = Math.min(NODES.length, 1 + i.settings.replicas);
      return {
        name: i.name,
        open: i.open,
        health: healthOf(i),
        docs: i.open ? i.docs.length : null,
        bytes: i.open ? bytesOf(i) * copies : null,
        primaries: i.primaries,
        replicas: i.settings.replicas,
        created: i.created,
        hidden: i.name.startsWith("."),
        system: i.name.startsWith(".") && !i.stream,
        stream: i.stream,
      };
    }),
    streams: streams.map(
      (name): StreamInfo => ({
        name,
        timestamp: "@timestamp",
        indices: byStream(name).map((i) => i.name),
        template: "logs-byteshop",
        policy: "logs-30d",
        retention: null,
        hidden: false,
        system: false,
      }),
    ),
    aliases: names.map(
      (name): AliasInfo => ({
        name,
        targets: all()
          .filter((i) => name in i.aliases)
          .map((i) => ({ name: i.name, write: i.aliases[name]! })),
      }),
    ),
  };
}

// -- mapping ------------------------------------------------------------------------

function flatten(properties: JsonObject, prefix = "", nested: string | null = null): FieldInfo[] {
  return Object.entries(properties).flatMap(([name, m]) => {
    const def = m as JsonObject;
    const path = prefix + name;
    const inner = def.properties as JsonObject | undefined;
    const type = (def.type as string | undefined) ?? "object";
    const group = type === "nested" || (type === "object" && !inner);
    const own: FieldInfo = {
      path,
      type,
      keyword: !!(def.fields as JsonObject | undefined)?.keyword,
      analyzer: isText(type) ? ((def.analyzer as string | undefined) ?? "standard") : null,
      nested,
      group,
      sortable: !group && !nested && (!isText(type) || !!def.fields),
    };
    const below = inner ? flatten(inner, path + ".", type === "nested" ? path : nested) : [];
    return inner && !group ? below : [own, ...below];
  });
}
function fieldsOf(list: Index[]): FieldInfo[] {
  const seen = new Set<string>();
  return [...list]
    .reverse()
    .flatMap((i) => flatten(i.properties))
    .filter((f) => !seen.has(f.path) && seen.add(f.path));
}
function mergeFields(into: JsonObject, add: JsonObject): void {
  for (const [name, def] of Object.entries(add)) {
    const before = into[name] as JsonObject | undefined;
    const below = (def as JsonObject).properties as JsonObject | undefined;
    if (before && below) {
      const own = { ...((before.properties as JsonObject | undefined) ?? {}) };
      mergeFields(own, below);
      into[name] = { ...before, properties: own };
    } else into[name] = def;
  }
}

// -- queries ------------------------------------------------------------------------

const flat = (v: Json | undefined): (string | number | boolean)[] =>
  v === undefined || v === null || (typeof v === "object" && !Array.isArray(v))
    ? []
    : Array.isArray(v)
      ? v.flatMap(flat)
      : [v];
const words = (s: string) =>
  s
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
/** The stem the sample's `english` analyzer would leave, near enough. */
const stem = (w: string) => (w.length > 3 ? w.replace(/(?:es|s)$/, "") : w);
/** `now-24h`, or a date, as epoch milliseconds. */
function moment(v: string | number | boolean): number {
  const m = /^now(?:-(\d+)([smhdw]))?$/.exec(String(v));
  if (!m) return typeof v === "number" ? v : Date.parse(String(v));
  const unit = { s: 1000, m: 60_000, h: HOUR, d: DAY, w: 7 * DAY }[m[2] ?? "s"]!;
  return Date.now() - Number(m[1] ?? 0) * unit;
}
const only = (o: Json): [string, Json] => Object.entries(o as JsonObject)[0] ?? ["", null];
const list = (v: Json | undefined): Json[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);

/** A document's score for a query, or null when it does not match. */
function score(query: Json, source: JsonObject, id: string, fields: FieldInfo[]): number | null {
  const [kind, body] = only(query);
  const o = body as JsonObject;
  const at = (path: string) => flat(valueAt(source, path.replace(/\.keyword$/, "")));
  const typeOf = (path: string) => fields.find((f) => f.path === path)?.type ?? "keyword";
  const yes = (hit: boolean, points = 0) => (hit ? points : null);
  switch (kind) {
    case "match_all":
      return 1;
    case "match_none":
      return null;
    case "bool": {
      let total = 0;
      for (const c of list(o.must)) {
        const s = score(c, source, id, fields);
        if (s === null) return null;
        total += s;
      }
      if (list(o.filter).some((c) => score(c, source, id, fields) === null)) return null;
      if (list(o.must_not).some((c) => score(c, source, id, fields) !== null)) return null;
      const should = list(o.should).map((c) => score(c, source, id, fields));
      const hits = should.filter((s): s is number => s !== null);
      if (should.length && !hits.length && !o.must && !o.filter) return null;
      return total + hits.reduce((a, b) => a + b, 0);
    }
    case "nested":
      return score(o.query!, source, id, fields);
    case "ids":
      return yes(list(o.values).includes(id), 1);
    case "exists":
      return yes(valueAt(source, o.field as string) != null);
    case "query_string":
    case "simple_query_string": {
      const want = words(String(o.query)).map(stem);
      const have = fields
        .filter((f) => (isText(f.type) || f.type === "keyword") && !f.nested)
        .flatMap((f) => at(f.path).flatMap((v) => words(String(v)).map(stem)));
      const n = have.filter((w) => want.includes(w)).length;
      return yes(n > 0, n * 1.2);
    }
  }
  const [path, arg] = only(body);
  const values = at(path);
  const value = (key: string): Json =>
    typeof arg === "object" && arg !== null && !Array.isArray(arg) ? (arg[key] ?? null) : arg;
  switch (kind) {
    case "term":
      return yes(
        values.some((v) => String(v) === String(value("value"))),
        1,
      );
    case "terms":
      return yes(
        values.some((v) => list(arg).map(String).includes(String(v))),
        1,
      );
    case "match": {
      const want = words(String(value("query"))).map(stem);
      const have = values.flatMap((v) => words(String(v)).map(stem));
      const n = want.filter((w) => have.includes(w)).length;
      const every = typeof arg === "object" && value("operator") === "and";
      return yes(every ? n === want.length : n > 0, n * 1.1);
    }
    case "match_phrase":
      return yes(
        values.some((v) =>
          (" " + words(String(v)).join(" ") + " ").includes(
            " " + words(String(value("query"))).join(" ") + " ",
          ),
        ),
        2,
      );
    case "prefix":
      return yes(values.some((v) => String(v).startsWith(String(value("value")))));
    case "wildcard": {
      const re = String(value("value"))
        .replace(/[.+^${}()|[\]]/g, "\\$&")
        .replace(/(\\?)([*?])/g, (m, esc: string, c: string) => (esc ? m : c === "*" ? ".*" : "."));
      return yes(values.some((v) => new RegExp("^" + re + "$").test(String(v))));
    }
    case "range": {
      const date = isDate(typeOf(path));
      const num = (v: string | number | boolean) => (date ? moment(v) : Number(v));
      return yes(
        values.some((v) =>
          Object.entries(arg as JsonObject).every(([op, bound]) => {
            const [a, b] = [num(v), num(bound as string)];
            return op === "gt" ? a > b : op === "gte" ? a >= b : op === "lt" ? a < b : a <= b;
          }),
        ),
      );
    }
  }
  return refuse("parsing_exception", "unknown query [" + kind + "]");
}

interface Match {
  index: Index;
  doc: Doc;
  score: number;
}
function matching(name: string, query: Json | undefined, skipClosed: boolean): Match[] {
  const found = resolve(name);
  const closed = found.find((i) => !i.open);
  if (closed && !skipClosed) {
    refuse("index_closed_exception", "closed index [" + closed.name + "]");
  }
  return found
    .filter((i) => i.open)
    .flatMap((index) => {
      const fields = flatten(index.properties);
      return index.docs.flatMap((doc) => {
        const s = score(query ?? { match_all: {} }, doc.source, doc.id, fields);
        return s === null ? [] : [{ index, doc, score: s }];
      });
    });
}

function search(name: string, body: JsonObject, skipClosed: boolean): SearchPage {
  const from = (body.from as number | undefined) ?? 0;
  const size = (body.size as number | undefined) ?? 10;
  if (from + size > 10_000) {
    refuse(
      "illegal_argument_exception",
      "Result window is too large, from + size must be less than or equal to: [10000] but was [" +
        (from + size) +
        "]",
    );
  }
  const found = matching(name, body.query, skipClosed);
  const fields = fieldsOf(resolve(name));
  const [sort] = list(body.sort).map((s) => (typeof s === "string" ? { [s]: "asc" } : s));
  if (sort) {
    const [key, how] = only(sort);
    const dir = (typeof how === "string" ? how : (how as JsonObject).order) === "desc" ? -1 : 1;
    const f = fields.find((x) => x.path === key.replace(/\.keyword$/, ""));
    if (!f) {
      refuse("query_shard_exception", "No mapping found for [" + key + "] in order to sort on");
    } else if (isText(f.type) && !key.endsWith(".keyword")) {
      refuse(
        "illegal_argument_exception",
        "Fielddata is disabled on [" + key + "]. Please use a keyword field instead.",
      );
    } else {
      const at = (m: Match) => flat(valueAt(m.doc.source, f.path))[0];
      found.sort((a, b) => {
        const [x, y] = [at(a), at(b)];
        // A document without the field comes last, whichever way it is sorted.
        if (x === undefined || y === undefined)
          return Number(x === undefined) - Number(y === undefined);
        const d = isNumeric(f.type)
          ? Number(x) - Number(y)
          : String(x) < String(y)
            ? -1
            : Number(x !== y);
        return d * dir;
      });
    }
  } else found.sort((a, b) => b.score - a.score);
  return {
    hits: found.slice(from, from + size).map(
      ({ index, doc, score: s }): Hit => ({
        index: index.name,
        id: doc.id,
        routing: null,
        version: doc.version,
        seqNo: doc.seqNo,
        primaryTerm: 1,
        score: sort ? null : s,
        source: structuredClone(doc.source),
      }),
    ),
    total: found.length,
    atLeast: false,
    tookMs: 2 + (found.length % 7),
    failure: null,
  };
}

const times = (name: string, query: Json | null, field: string, skipClosed: boolean): number[] =>
  matching(name, query ?? undefined, skipClosed)
    .map((m) => Date.parse(String(flat(valueAt(m.doc.source, field))[0])))
    .filter((t) => !Number.isNaN(t));

function histogram(at: number[], interval: string): TimeBucket[] {
  const step = STEPS.find((s) => s.interval === interval)?.ms ?? DAY;
  if (!at.length) return [];
  const slot = (t: number) => Math.floor(t / step);
  const first = Math.min(...at.map(slot));
  const bars = Array.from({ length: Math.max(...at.map(slot)) - first + 1 }, (_, i) => ({
    t: (first + i) * step,
    count: 0,
  }));
  for (const t of at) bars[slot(t) - first]!.count++;
  return bars;
}

// -- documents ------------------------------------------------------------------------

/** Where a write to this name lands. */
function writable(name: string): Index {
  const found = resolve(name);
  const index =
    byStream(name).at(-1) ??
    found.find((i) => i.name === name || i.aliases[name]) ??
    (found.length === 1 ? found[0]! : undefined);
  if (!index) {
    return refuse(
      "illegal_argument_exception",
      "no write index is defined for alias [" +
        name +
        "]. The write index may be explicitly disabled using is_write_index=false or the alias points to multiple indices without one being designated as a write index",
    );
  }
  if (!index.open) refuse("index_closed_exception", "closed index [" + index.name + "]");
  if (index.settings.readOnly) {
    refuse(
      "cluster_block_exception",
      "index [" + index.name + "] blocked by: [FORBIDDEN/8/index write (api)];",
    );
  }
  return index;
}

function checkTypes(index: Index, source: JsonObject): void {
  for (const f of flatten(index.properties)) {
    for (const v of flat(valueAt(source, f.path))) {
      const bad =
        (isNumeric(f.type) && (v === "" || Number.isNaN(Number(v)))) ||
        (isDate(f.type) && typeof v !== "number" && Number.isNaN(Date.parse(String(v)))) ||
        (f.type === "boolean" && !/^(?:true|false|)$/.test(String(v)));
      if (bad) {
        refuse(
          "document_parsing_exception",
          "failed to parse field [" +
            f.path +
            "] of type [" +
            f.type +
            '] (For input string: "' +
            v +
            '")',
        );
      }
    }
  }
}

/** Fields a document uses for the first time get a type from their value. */
function guessFields(source: JsonObject): JsonObject {
  return Object.fromEntries(
    Object.entries(source).flatMap(([k, v]): [string, Json][] => {
      const first = Array.isArray(v) ? v[0] : v;
      if (first === null || first === undefined) return [];
      if (typeof first === "object" && !Array.isArray(first)) {
        return [[k, props(guessFields(first))]];
      }
      const type =
        typeof first === "boolean"
          ? "boolean"
          : typeof first === "number"
            ? Number.isInteger(first)
              ? "long"
              : "float"
            : /^\d{4}-\d{2}-\d{2}/.test(String(first))
              ? "date"
              : null;
      return [[k, type ? { type } : TEXT]];
    }),
  );
}

function setField(source: JsonObject, path: string, value: Json): void {
  const dot = path.indexOf(".");
  if (dot < 0 || path in source) {
    if (value === null) delete source[path];
    else source[path] = value;
    return;
  }
  const head = path.slice(0, dot);
  const next = source[head];
  const inner = typeof next === "object" && next !== null && !Array.isArray(next) ? next : {};
  if (value !== null || inner === next) source[head] = inner;
  setField(inner, path.slice(dot + 1), value);
}

const conflict = (id: string, why: string): never =>
  refuse("version_conflict_engine_exception", "[" + id + "]: version conflict, " + why);

function save(doc: DocSave): SaveOutcome {
  try {
    const index = writable(doc.index);
    const before = index.docs.find((d) => d.id === doc.id);
    if (doc.guard && before?.seqNo !== doc.guard.seqNo) {
      conflict(doc.id!, "required seqNo [" + doc.guard.seqNo + "]");
    }
    if (!doc.guard && before) conflict(before.id, "document already exists");
    let source: JsonObject;
    if ("text" in doc.content) source = JSON.parse(doc.content.text) as JsonObject;
    else {
      source = structuredClone(before!.source);
      for (const [path, v] of Object.entries(doc.content.changes)) setField(source, path, v);
    }
    checkTypes(index, source);
    const known = { ...index.properties };
    const guessed = guessFields(source);
    // Only what is new: a type that is set stays.
    const have = new Set(flatten(known).map((f) => f.path));
    if (flatten(guessed).some((f) => !have.has(f.path))) {
      const merged: JsonObject = {};
      mergeFields(merged, guessed);
      mergeFields(merged, known);
      index.properties = merged;
    }
    const next: Doc = {
      id: doc.id ?? "demo" + (nextId++).toString(36).padStart(16, "0"),
      version: (before?.version ?? 0) + 1,
      seqNo: nextSeq++,
      source,
    };
    index.docs = before ? index.docs.map((d) => (d === before ? next : d)) : [next, ...index.docs];
    const written = { index: index.name, id: next.id, version: next.version, created: !before };
    return { written, error: null, denied: false };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    return { written: null, error, denied: false };
  }
}

function removeDoc(ref: Pick<DocRef, "index" | "id">): void {
  const index = writable(ref.index);
  if (!index.docs.some((d) => d.id === ref.id)) refuse("not_found", ref.id, "notFound");
  index.docs = index.docs.filter((d) => d.id !== ref.id);
}

// -- index changes -------------------------------------------------------------------

function create(name: string, primaries: number, replicas: number): void {
  if (all().some((i) => i.name === name || i.stream === name || name in i.aliases)) {
    refuse("resource_already_exists_exception", "index [" + name + "] already exists");
  }
  all().push({
    name,
    open: true,
    primaries,
    created: Date.now(),
    settings: { replicas, refreshInterval: "1s", readOnly: false },
    aliases: {},
    properties: {},
    stream: null,
    docs: [],
  });
}
function drop(names: string[]): void {
  for (const name of names) {
    const { stream } = one(name);
    if (
      stream &&
      names.length < byStream(stream).length &&
      byStream(stream).at(-1)!.name === name
    ) {
      refuse(
        "illegal_argument_exception",
        "index [" +
          name +
          "] is the write index for data stream [" +
          stream +
          "] and cannot be deleted",
      );
    }
  }
  indices = all().filter((i) => !names.includes(i.name));
}

// -- the console ----------------------------------------------------------------------

/** Rows as the aligned text `_cat` writes. */
function table(rows: (string | number)[][], header: boolean): string {
  const shown = header ? rows : rows.slice(1);
  const width = rows[0]!.map((_, c) => Math.max(0, ...shown.map((r) => String(r[c]).length)));
  return shown
    .map(
      (r) =>
        r
          .map((x, c) => String(x).padEnd(width[c]!))
          .join(" ")
          .trimEnd() + "\n",
    )
    .join("");
}

function answer({ method, path, body }: ConsoleRequest): ConsoleResponse {
  const [route, query = ""] = path.split("?");
  const parts = route!.split("/").filter(Boolean).map(decodeURIComponent);
  const [target, op, id] = parts;
  const json = (body ? JSON.parse(body) : {}) as JsonObject;
  const ok = (b: unknown): ConsoleResponse => ({ status: 200, body: b as Json });
  const done = { acknowledged: true };
  const reads = method === "GET" || method === "POST";
  if (method === "GET" && !target) {
    return ok({
      name: "es-node-1",
      cluster_name: CLUSTER.name,
      version: { number: VERSION, lucene_version: CLUSTER.lucene },
      tagline: "You Know, for Search",
    });
  }
  if (method === "GET" && route === "/_cluster/health") {
    const h = overview().health!;
    return ok({
      cluster_name: CLUSTER.name,
      status: h.status,
      number_of_nodes: h.nodes,
      number_of_data_nodes: h.dataNodes,
      active_primary_shards: h.activePrimaryShards,
      active_shards: h.activeShards,
      unassigned_shards: h.unassignedShards,
    });
  }
  if (method === "GET" && target === "_index_template") {
    const found = TEMPLATES.filter((t) => !op || t.name === op);
    return ok({
      index_templates: found.map((t) => ({
        name: t.name,
        index_template: { index_patterns: t.patterns, priority: t.priority },
      })),
    });
  }
  if (method === "GET" && target === "_cat") {
    const header = /(?:^|&)v(?:=true)?(?:&|$)/.test(query);
    const hidden = /expand_wildcards=(?:all|hidden)/.test(query);
    const shown = id ? resolve(id) : all().filter((i) => hidden || !i.name.startsWith("."));
    const rows: Record<string, () => (string | number)[][]> = {
      indices: () => [
        ["health", "status", "index", "pri", "rep", "docs.count", "store.size"],
        ...shown.map((i) => [
          healthOf(i),
          i.open ? "open" : "close",
          i.name,
          i.primaries,
          i.settings.replicas,
          i.open ? i.docs.length : "",
          i.open ? (bytesOf(i) / 1024).toFixed(1) + "kb" : "",
        ]),
      ],
      nodes: () => [
        ["ip", "heap.percent", "cpu", "master", "name"],
        ...NODES.map((n) => [n.ip, n.heapPercent!, n.cpuPercent!, n.master ? "*" : "-", n.name]),
      ],
      shards: () => [
        ["index", "shard", "prirep", "state", "docs", "node"],
        ...shown
          .flatMap(shardsOf)
          .map((s) => [
            s.index,
            s.shard,
            s.primary ? "p" : "r",
            s.state,
            s.docs ?? "",
            s.node ?? "",
          ]),
      ],
      aliases: () => [
        ["alias", "index", "is_write_index"],
        ...overview().aliases.flatMap((a) =>
          a.targets.map((x) => [a.name, x.name, x.write ? "true" : "-"]),
        ),
      ],
    };
    const make = op ? rows[op] : undefined;
    if (make) return ok(table(make(), header));
  }
  if (method === "DELETE" && target === "_data_stream" && op) {
    drop(byStream(op).map((i) => i.name));
    return ok(done);
  }
  if (target && !target.startsWith("_")) {
    if (method === "PUT" && !op) {
      create(target, 1, 1);
      return ok({ ...done, shards_acknowledged: true, index: target });
    }
    if (method === "DELETE" && !op) {
      drop(resolve(target).map((i) => i.name));
      return ok(done);
    }
    if (method === "GET" && (op === "_mapping" || !op)) {
      return ok(
        Object.fromEntries(
          resolve(target).map((i) => [i.name, { mappings: { properties: i.properties } }]),
        ),
      );
    }
    if (method === "GET" && op === "_settings") {
      return ok(
        Object.fromEntries(
          resolve(target).map((i) => [
            i.name,
            {
              settings: {
                index: {
                  number_of_shards: String(i.primaries),
                  number_of_replicas: String(i.settings.replicas),
                  refresh_interval: i.settings.refreshInterval,
                },
              },
            },
          ]),
        ),
      );
    }
    if (reads && op === "_search") {
      const p = search(target, json, false);
      return ok({
        took: p.tookMs,
        timed_out: false,
        hits: {
          total: { value: p.total, relation: "eq" },
          hits: p.hits.map((h) => ({
            _index: h.index,
            _id: h.id,
            _score: h.score,
            _source: h.source,
          })),
        },
      });
    }
    if (reads && op === "_count") return ok({ count: matching(target, json.query, false).length });
    if (method === "GET" && op === "_doc" && id) {
      const found = resolve(target)
        .flatMap((i) => i.docs.map((d) => ({ i, d })))
        .find((x) => x.d.id === id);
      return found
        ? ok({
            _index: found.i.name,
            _id: id,
            _version: found.d.version,
            found: true,
            _source: found.d.source,
          })
        : { status: 404, body: { _index: target, _id: id, found: false } };
    }
    if (op === "_doc" && (method === "PUT" || method === "POST")) {
      const now = writable(target).docs.find((d) => d.id === id);
      const out = save({
        index: target,
        ...(id ? { id } : {}),
        ...(now ? { guard: { seqNo: now.seqNo, primaryTerm: 1 } } : {}),
        content: { text: body ?? "{}" },
      });
      if (!out.written) fail("database", out.error ?? "");
      const w = out.written!;
      return {
        status: w.created ? 201 : 200,
        body: {
          _index: w.index,
          _id: w.id,
          _version: w.version,
          result: w.created ? "created" : "updated",
        },
      };
    }
    if (op === "_doc" && method === "DELETE" && id) {
      removeDoc({ index: target, id });
      return ok({ _index: target, _id: id, result: "deleted" });
    }
    if (method === "POST" && (op === "_close" || op === "_open")) {
      for (const i of resolve(target)) i.open = op === "_open";
      return ok(done);
    }
    if (method === "POST" && op === "_delete_by_query") {
      const found = matching(target, json.query, false);
      for (const m of found) removeDoc({ index: m.index.name, id: m.doc.id });
      return ok({ deleted: found.length, failures: [] });
    }
  }
  return refuse(
    "illegal_argument_exception",
    "the demo cluster does not answer [" + method + " " + route + "]",
  );
}

/** The console prints a refusal; it is an answer, not a failure to send. */
function respond(request: ConsoleRequest): ConsoleResponse {
  try {
    return structuredClone(answer(request));
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    const at = message.indexOf(": ");
    const type = message.slice(0, at);
    const status = type === "index_not_found_exception" ? 404 : 400;
    return { status, body: { error: { type, reason: message.slice(at + 2) }, status } };
  }
}

export const elasticHandlers: HandlerTable = {
  es_overview: overview,
  es_mapping: (a) => fieldsOf(resolve(a.name)),
  es_search: (a) => search(a.name, a.body, a.skipClosed),
  es_time_bounds: (a) => {
    const at = times(a.name, a.query, a.field, a.skipClosed);
    return at.length ? { from: Math.min(...at), to: Math.max(...at) } : null;
  },
  es_histogram: (a) => histogram(times(a.name, a.query, a.field, a.skipClosed), a.interval),
  es_shards: (a): ShardMap => {
    const shards = resolve(a.name).flatMap(shardsOf);
    const lost = shards.some((s) => s.node === null);
    return {
      shards,
      reason: lost ? "Every node that could take it already holds a copy of this shard." : null,
    };
  },
  es_nodes: () => {
    const shards = all().flatMap(shardsOf);
    return NODES.map((n) => ({ ...n, shards: shards.filter((s) => s.node === n.name).length }));
  },
  es_templates: () => TEMPLATES.map((t) => ({ ...t })),
  es_settings: (a) => ({ ...one(a.index).settings }),
  es_document: (a): DocText => {
    const d =
      one(a.index).docs.find((x) => x.id === a.id) ??
      fail("notFound", "Not found: the document '" + a.id + "' in '" + a.index + "'");
    return {
      text: JSON.stringify(d.source, null, 2),
      version: d.version,
      guard: { seqNo: d.seqNo, primaryTerm: 1 },
    };
  },
  es_save_docs: (a) => (a.docs as DocSave[]).map(save),
  es_delete_docs: (a) =>
    (a.docs as DocRef[]).map((doc): DeleteOutcome => {
      try {
        removeDoc(doc);
        return { error: null, denied: false };
      } catch (e) {
        return { error: e instanceof Error ? e.message : String(e), denied: false };
      }
    }),
  es_create_index: (a) => create(a.name, a.primaries, a.replicas),
  es_delete_index: (a) => drop([a.name]),
  es_delete_stream: (a) => drop(byStream(a.name).map((i) => i.name)),
  es_set_open: (a) => {
    one(a.index).open = a.open;
  },
  es_put_settings: (a) => {
    const i = one(a.index);
    i.settings = { ...i.settings, ...a.patch };
  },
  es_put_fields: (a) => {
    const i = one(a.index);
    const next = { ...i.properties };
    mergeFields(next, a.properties);
    i.properties = next;
  },
  es_set_alias: (a) => {
    const i = one(a.index);
    i.aliases = { ...i.aliases };
    if (a.on) i.aliases[a.alias] = false;
    else delete i.aliases[a.alias];
  },
  es_request: (a) => respond(a.request),
};
