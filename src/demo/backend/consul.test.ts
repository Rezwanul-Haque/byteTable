import { beforeEach, describe, expect, it } from "vitest";

import type { KvEntry, PutOutcome } from "../../features/browse/consul/api";
import { consulHandlers, resetConsul } from "./consul";

const call = <T>(cmd: string, args: Record<string, unknown> = {}): T =>
  consulHandlers[cmd]!(args) as T;
const get = (key: string, dc?: string) => call<KvEntry | null>("consul_kv_get", { key, dc });

beforeEach(resetConsul);

describe("the demo Consul", () => {
  it("lists key names and keeps datacenters apart", () => {
    const dc1 = call<string[]>("consul_kv_keys");
    const dc2 = call<string[]>("consul_kv_keys", { dc: "dc2" });
    expect(dc1).toContain("byteshop/notifications/config");
    expect(dc1).toContain("byteshop/drafts/");
    expect(dc2).not.toContain("byteshop/web/feature/new_nav");
    expect(get("byteshop/notifications/config", "dc2")!.value).toContain('"loglevel": "warn"');
  });

  it("opens a 36-line config", () => {
    expect(get("byteshop/notifications/config")!.value.split("\n")).toHaveLength(36);
  });

  it("refuses a checked write when the index is stale, and accepts a fresh one", () => {
    const key = "byteshop/web/feature/new_nav";
    const seen = get(key)!.modifyIndex;
    const stale = call<PutOutcome>("consul_kv_put", { key, value: "true", cas: seen - 1 });
    expect(stale.written).toBe(false);
    expect(get(key)!.value).toBe("false");

    const fresh = call<PutOutcome>("consul_kv_put", { key, value: "true", cas: seen });
    expect(fresh.written).toBe(true);
    expect(fresh.entry!.modifyIndex).toBeGreaterThan(seen);
    expect(get(key)!.value).toBe("true");
  });

  it("creates only when the key does not exist", () => {
    expect(call<PutOutcome>("consul_kv_put", { key: "app/a", value: "1", cas: 0 }).written).toBe(
      true,
    );
    expect(call<PutOutcome>("consul_kv_put", { key: "app/a", value: "2", cas: 0 }).written).toBe(
      false,
    );
  });

  it("blanks a secret's value in a list", () => {
    const key = "byteshop/payments/secret/api_key";
    expect(call<KvEntry[]>("consul_kv_values", { keys: [key] })[0]!.value).toBe("");
    expect(get(key)!.value).not.toBe("");
  });

  it("renames in one step and deletes a folder", () => {
    call("consul_kv_move", {
      from: "byteshop/web/feature/new_nav",
      to: "byteshop/web/feature/nav_v2",
      copy: false,
    });
    expect(get("byteshop/web/feature/new_nav")).toBeNull();
    expect(get("byteshop/web/feature/nav_v2")!.value).toBe("false");
    expect(call<number>("consul_kv_delete", { key: "platform/rate_limits/", recurse: true })).toBe(
      2,
    );
    expect(get("platform/rate_limits/anonymous")).toBeNull();
  });

  it("does not count a folder marker as a deleted key", () => {
    expect(call<number>("consul_kv_delete", { key: "byteshop/drafts/", recurse: true })).toBe(0);
  });

  it("writes a key from the console", () => {
    const r = call<{ status: number; body: unknown }>("consul_raw_http", {
      request: { method: "PUT", path: "/v1/kv/platform/tls/min_version", body: "TLSv1.2" },
    });
    expect(r).toEqual({ status: 200, body: true });
    expect(get("platform/tls/min_version")!.value).toBe("TLSv1.2");
  });
});
