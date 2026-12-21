import { describe, expect, it } from "vitest";

import { parseConsoleCommand, touchesKv } from "./httpConsole";

const parse = (raw: string) => {
  const r = parseConsoleCommand(raw);
  return r.ok ? r.request : null;
};

describe("parseConsoleCommand", () => {
  it("reads a bare path, with or without /v1 and the leading slash", () => {
    expect(parse("/v1/catalog/services")).toEqual({ method: "GET", path: "/v1/catalog/services" });
    expect(parse("kv/app/a")).toEqual({ method: "GET", path: "/v1/kv/app/a" });
    expect(parse("get /status/leader")).toEqual({ method: "GET", path: "/v1/status/leader" });
  });

  it("keeps the query string", () => {
    expect(parse("GET /v1/kv/app/?keys&separator=/")).toEqual({
      method: "GET",
      path: "/v1/kv/app/?keys&separator=/",
    });
  });

  it("takes everything after the path as the raw value", () => {
    expect(parse("PUT /v1/kv/web/feature/new_nav true")).toEqual({
      method: "PUT",
      path: "/v1/kv/web/feature/new_nav",
      body: "true",
    });
    expect(parse('PUT /v1/kv/app/config {"a": 1, "b": "x y"}')).toEqual({
      method: "PUT",
      path: "/v1/kv/app/config",
      body: '{"a": 1, "b": "x y"}',
    });
    // No verb but a value: a write.
    expect(parse("/v1/kv/app/a hello world")?.method).toBe("PUT");
  });

  it("reads a pasted curl, dropping headers and the host", () => {
    expect(
      parse("curl -s -H 'X-Consul-Token: abc' http://consul.internal:8500/v1/status/leader"),
    ).toEqual({ method: "GET", path: "/v1/status/leader" });
    expect(parse("curl -X PUT -d '{\"a\":1}' http://127.0.0.1:8500/v1/kv/app/config")).toEqual({
      method: "PUT",
      path: "/v1/kv/app/config",
      body: '{"a":1}',
    });
    expect(parse("curl --request DELETE 'https://c:8501/v1/kv/app/?recurse'")).toEqual({
      method: "DELETE",
      path: "/v1/kv/app/?recurse",
    });
  });

  it("refuses a line with no path", () => {
    expect(parse("")).toBeNull();
    expect(parse("GET")).toBeNull();
    expect(parse("http://consul:8500")).toBeNull();
    expect(parse("/v1")).toBeNull();
  });
});

describe("touchesKv", () => {
  it("is true for a write to a key or a transaction", () => {
    expect(touchesKv({ method: "PUT", path: "/v1/kv/a" })).toBe(true);
    expect(touchesKv({ method: "delete", path: "/v1/kv/a/?recurse" })).toBe(true);
    expect(touchesKv({ method: "PUT", path: "/v1/txn" })).toBe(true);
  });

  it("is false for a read or another route", () => {
    expect(touchesKv({ method: "GET", path: "/v1/kv/a" })).toBe(false);
    expect(touchesKv({ method: "PUT", path: "/v1/session/create" })).toBe(false);
  });
});
