import { beforeEach, describe, expect, it } from "vitest";

import type {
  ConsoleResponse,
  FieldInfo,
  JsonObject,
  Overview,
  SaveOutcome,
  SearchPage,
  TimeBucket,
} from "../../features/browse/elasticsearch/api";
import { condsQuery, newCond } from "../../features/browse/elasticsearch/filter";
import { firstToOpen } from "../../features/browse/elasticsearch/names";
import { elasticHandlers, resetElastic } from "./elasticsearch";

const call = <T>(cmd: string, args: Record<string, unknown> = {}): T =>
  structuredClone(elasticHandlers[cmd]!(args)) as T;
const search = (name: string, body: JsonObject = {}, skipClosed = false) =>
  call<SearchPage>("es_search", { name, body, skipClosed });
const send = (method: string, path: string, body?: string) =>
  call<ConsoleResponse>("es_request", { request: { method, path, body } });

beforeEach(resetElastic);

describe("the demo cluster", () => {
  it("opens on orders, and is yellow because one index asks for too many copies", () => {
    const all = call<Overview>("es_overview");
    expect(firstToOpen(all)).toBe("orders");
    expect(all.health).toMatchObject({ status: "yellow", unassignedShards: 1 });
    const audit = all.indices.find((i) => i.name.startsWith("audit"))!;
    expect(audit).toMatchObject({ health: "yellow", replicas: 3 });
    call("es_put_settings", { index: audit.name, patch: { replicas: 2 } });
    expect(call<Overview>("es_overview").health!.status).toBe("green");
  });

  it("answers what the filter builder writes", () => {
    const fields = call<FieldInfo[]>("es_mapping", { name: "orders" });
    const query = condsQuery(
      [newCond({ col: "status", op: "eq", value: "pending" }), newCond({ value: "keyboard" })],
      call<FieldInfo[]>("es_mapping", { name: "orders" }),
    )!;
    const pending = search("orders", { query: { term: { status: "pending" } }, size: 100 });
    expect(pending.total).toBeGreaterThan(0);
    expect(pending.hits.every((h) => h.source.status === "pending")).toBe(true);
    expect(search("orders", { query }).total).toBe(0);
    expect(search("products", { query: { query_string: { query: "keyboard" } } }).total).toBe(5);
    const nested = condsQuery(
      [newCond({ col: "items.name", op: "contains", value: "monitor" })],
      fields,
    )!;
    expect(search("orders", { query: nested }).total).toBeGreaterThan(0);
  });

  it("refuses to sort free text, in Elasticsearch's words", () => {
    expect(() => search("products", { sort: ["description"] })).toThrow(
      /^illegal_argument_exception: /,
    );
    expect(() => search("products-v2")).toThrow(/^index_closed_exception: /);
  });

  it("fills a day of logs", () => {
    const query = { range: { "@timestamp": { gte: "now-24h" } } };
    const args = { name: "logs-byteshop-api", query, field: "@timestamp", skipClosed: false };
    const bars = call<TimeBucket[]>("es_histogram", { ...args, interval: "1h" });
    expect(bars.length).toBeGreaterThan(12);
    const { total } = search("logs-byteshop-api", { query });
    expect(bars.reduce((a, b) => a + b.count, 0)).toBe(total);
  });

  it("saves the fields that changed, and refuses a stale or a wrong one", () => {
    const [a, b] = search("orders", { size: 2 }).hits;
    const edit = (h: typeof a, changes: JsonObject) => ({
      index: h!.index,
      id: h!.id,
      guard: { seqNo: h!.seqNo!, primaryTerm: 1 },
      content: { changes },
    });
    const save = (docs: unknown[]) => call<SaveOutcome[]>("es_save_docs", { docs });
    const [good, bad] = save([
      edit(a, { "customer.name": "New Name", paid: null }),
      edit(b, { total: "abc" }),
    ]);
    expect(good!.written).toMatchObject({ id: a!.id, created: false, version: a!.version! + 1 });
    expect(bad!.error).toMatch(/failed to parse field \[total\]/);
    expect(save([edit(a, { status: "x" })])[0]!.error).toMatch(/^version_conflict/);
    const now = search("orders", { query: { ids: { values: [a!.id] } } }).hits[0]!.source;
    expect(now).toMatchObject({ customer: { name: "New Name" }, status: a!.source.status });
    expect(now).not.toHaveProperty("paid");
  });

  it("answers the console: text for _cat, an error as an answer", () => {
    const cat = send("GET", "/_cat/indices?v").body as string;
    expect(cat.split("\n")[0]).toMatch(/^health status index/);
    expect(cat).not.toContain(".kibana");
    expect(send("GET", "/nope/_search")).toMatchObject({ status: 404 });
    expect(send("DELETE", "/orders").status).toBe(200);
    expect(call<Overview>("es_overview").indices.some((i) => i.name === "orders")).toBe(false);
  });
});
