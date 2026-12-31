import { describe, expect, it } from "vitest";

import { splitError } from "./api";
import { destructive, parseConsoleRequest, requestReads } from "./console";
import { CLUSTER } from "./testdata";

const parsed = (raw: string) => {
  const p = parseConsoleRequest(raw);
  if (!p.ok) throw new Error(p.problem);
  return p.request;
};
const danger = (raw: string) => destructive(parsed(raw), CLUSTER);

describe("reading a request", () => {
  it("takes a method, a path and JSON", () => {
    expect(parsed("get _cat/indices?v")).toEqual({ method: "GET", path: "/_cat/indices?v" });
    expect(parsed('GET /orders/_search {"query": {"match_all": {}}}')).toEqual({
      method: "GET",
      path: "/orders/_search",
      body: '{"query": {"match_all": {}}}',
    });
    expect(parsed("GET /")).toEqual({ method: "GET", path: "/" });
  });

  it("says what is wrong", () => {
    expect(parseConsoleRequest("orders")).toEqual({ ok: false, problem: "shape" });
    expect(parseConsoleRequest("GET")).toEqual({ ok: false, problem: "shape" });
    expect(parseConsoleRequest("GET /a/_search {oops")).toMatchObject({ problem: "json" });
  });

  it("takes a pasted curl and drops its sign-in and its host", () => {
    const curl =
      "curl -X POST 'https://es:9200/orders/_search' -H \"Authorization: ApiKey $ES_API_KEY\" -H 'Content-Type: application/json' -d '{\"size\":1}'";
    expect(parsed(curl)).toEqual({ method: "POST", path: "/orders/_search", body: '{"size":1}' });
    expect(parsed("curl -s -u elastic:pw https://es:9200/_cat/nodes")).toEqual({
      method: "GET",
      path: "/_cat/nodes",
    });
  });
});

describe("held requests", () => {
  it("holds what deletes or closes", () => {
    expect(danger("DELETE /orders")).toEqual({
      what: "delete",
      names: "orders",
      count: 1,
      docs: 96,
    });
    expect(danger("DELETE /products-*")).toMatchObject({ count: 2, docs: 24 });
    // A pattern does not reach hidden indices, and neither does `_all`.
    expect(danger("DELETE /_all")).toMatchObject({ count: 3 });
    expect(danger("DELETE /orders?ignore_unavailable=true")).toMatchObject({ count: 1 });
    expect(danger("DELETE /_data_stream/logs")).toEqual({ what: "deleteStream", names: "logs" });
    expect(danger("POST /orders/_delete_by_query {}")).toMatchObject({ what: "deleteByQuery" });
    expect(danger("POST /orders/_close")).toMatchObject({ what: "close" });
  });

  it("holds a name it does not know: the list may be old", () => {
    expect(danger("DELETE /made-a-minute-ago")).toMatchObject({ what: "delete", count: 0 });
    expect(destructive(parsed("DELETE /orders"), null)).toMatchObject({ count: 0, docs: null });
  });

  it("lets everything else through", () => {
    for (const raw of [
      "GET /orders",
      "DELETE /orders/_doc/1",
      "POST /orders/_doc {}",
      "POST /orders/_open",
      "DELETE /_index_template/x",
    ]) {
      expect(danger(raw)).toBeNull();
    }
  });
});

describe("requests that only read", () => {
  it("knows a posted search from a posted document", () => {
    expect(requestReads("POST", "/orders/_search?size=1")).toBe(true);
    expect(requestReads("POST", "/_msearch")).toBe(true);
    expect(requestReads("POST", "/orders/_validate/query")).toBe(true);
    expect(requestReads("POST", "/orders/_doc/_search")).toBe(false);
    expect(requestReads("POST", "/_bulk")).toBe(false);
    expect(requestReads("PUT", "/orders/_search")).toBe(false);
  });
});

describe("Elasticsearch's errors", () => {
  it("takes the type apart from the reason", () => {
    expect(splitError("index_not_found_exception: no such index [x]")).toEqual({
      type: "index_not_found_exception",
      reason: "no such index [x]",
    });
    expect(splitError("Not found: index_not_found_exception: no").type).toBe(
      "index_not_found_exception",
    );
    expect(splitError("Timed out reaching Elasticsearch at h:1.").type).toBe("");
  });
});
