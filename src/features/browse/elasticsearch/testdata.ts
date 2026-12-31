// A small cluster the slice's unit tests share: an index, a closed one, a data
// stream with two backing indices, a system index and three aliases.

import type { FieldInfo, IndexInfo, Overview } from "./api";

const index = (name: string, over: Partial<IndexInfo> = {}): IndexInfo => ({
  name,
  open: true,
  health: "green",
  docs: 10,
  bytes: 1000,
  primaries: 1,
  replicas: 1,
  created: 1,
  hidden: name.startsWith("."),
  system: false,
  stream: null,
  ...over,
});

export const CLUSTER: Overview = {
  cluster: { name: "c", version: "8.15.1", lucene: "9.11.1", baseUrl: "https://es:9200" },
  health: {
    status: "yellow",
    nodes: 3,
    dataNodes: 3,
    activePrimaryShards: 6,
    activeShards: 12,
    unassignedShards: 1,
  },
  indices: [
    index("orders", { docs: 96, health: "yellow" }),
    index("products-v3", { docs: 24 }),
    index("products-v2", { open: false, health: "green", docs: null }),
    index(".ds-logs-1", { stream: "logs", docs: 5 }),
    index(".ds-logs-2", { stream: "logs", docs: 7 }),
    index(".kibana_1", { system: true }),
  ],
  streams: [
    {
      name: "logs",
      timestamp: "@timestamp",
      indices: [".ds-logs-1", ".ds-logs-2"],
      template: "logs",
      policy: null,
      retention: null,
      hidden: false,
      system: false,
    },
  ],
  aliases: [
    { name: "products", targets: [{ name: "products-v3", write: true }] },
    {
      name: "all",
      targets: [
        { name: "orders", write: false },
        { name: "products-v2", write: false },
      ],
    },
    { name: ".kibana", targets: [{ name: ".kibana_1", write: true }] },
    { name: "all-logs", targets: [{ name: "logs", write: false }] },
  ],
};

export const field = (path: string, type: string, over: Partial<FieldInfo> = {}): FieldInfo => ({
  path,
  type,
  keyword: false,
  analyzer: null,
  nested: null,
  group: false,
  sortable: type !== "text" && type !== "nested",
  ...over,
});

export const FIELDS: FieldInfo[] = [
  field("status", "keyword"),
  field("customer.name", "text", { keyword: true, sortable: true }),
  field("note", "text"),
  field("total", "scaled_float"),
  field("id", "long"),
  field("paid", "boolean"),
  field("ip", "ip"),
  field("created_at", "date"),
  field("items", "nested", { group: true, sortable: false }),
  field("items.sku", "keyword", { nested: "items", sortable: false }),
];
