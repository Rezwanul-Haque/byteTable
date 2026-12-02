import { beforeEach, describe, expect, it } from "vitest";

import type { KeyView, RespReply, ScanPage } from "../../features/browse/redis/api";
import { globToRegExp, redisHandlers as h, redisOpenResult, resetRedis } from "./redis";
import { DemoError } from "./types";

const call = <T>(cmd: string, args: Record<string, unknown> = {}) =>
  h[cmd]!({ handleId: "demo-redis", ...args }) as T;

beforeEach(() => resetRedis());

describe("open + overview", () => {
  it("reports a kv connection with the seeded dbs", () => {
    const open = redisOpenResult(false);
    expect(open.kind).toBe("kv");
    expect(open.engineInfo.serverVersion).toMatch(/^Redis /);
    expect(open.keyspace?.databases).toEqual([
      { index: 0, keyCount: 28 },
      { index: 1, keyCount: 21 },
      { index: 2, keyCount: 4 },
    ]);
  });
});

describe("globToRegExp", () => {
  it("handles *, ?, classes and escapes", () => {
    expect(globToRegExp("product:*").test("product:1:views")).toBe(true);
    expect(globToRegExp("product:?").test("product:11")).toBe(false);
    expect(globToRegExp("product:[14]").test("product:4")).toBe(true);
    expect(globToRegExp("product:[^14]").test("product:4")).toBe(false);
    expect(globToRegExp("a\\*b").test("a*b")).toBe(true);
    expect(globToRegExp("a\\*b").test("axb")).toBe(false);
  });
});

describe("kv_scan", () => {
  it("filters by glob and type", () => {
    const page = call<ScanPage>("kv_scan", {
      db: 0,
      request: { pattern: "product:*", typeFilter: "hash", cursor: "0" },
    });
    expect(page.cursor).toBe("0");
    expect(page.keys).toHaveLength(8);
    expect(page.keys.every((k) => k.keyType === "hash" && k.ttl > 0)).toBe(true);
  });

  it("pages with a cursor until it returns 0", () => {
    const seen: string[] = [];
    let cursor = "0";
    let rounds = 0;
    do {
      const page = call<ScanPage>("kv_scan", { db: 0, request: { cursor, count: 10 } });
      seen.push(...page.keys.map((k) => k.name));
      cursor = page.cursor;
      rounds++;
    } while (cursor !== "0");
    expect(rounds).toBe(3);
    expect(new Set(seen).size).toBe(28);
  });
});

describe("typed reads and writes", () => {
  const get = (key: string, db = 0) => call<KeyView>("kv_get_key", { db, key });

  it("reports a missing key", () => {
    expect(get("nope")).toMatchObject({ ttl: -2, value: { type: "missing" } });
  });

  it("round-trips a string and clears its TTL", () => {
    call("kv_set_string", { db: 0, key: "stats:orders:today", value: "300" });
    expect(get("stats:orders:today")).toMatchObject({
      keyType: "string",
      ttl: -1,
      encoding: "int",
      value: { type: "str", value: "300" },
    });
  });

  it("sets and deletes hash fields, dropping the empty key", () => {
    call("kv_hash_set", { db: 0, key: "h", field: "a", value: "1" });
    expect(get("h").value).toEqual({ type: "hash", fields: [{ field: "a", value: "1" }] });
    expect(call<boolean>("kv_hash_del", { db: 0, key: "h", field: "a" })).toBe(true);
    expect(get("h").value.type).toBe("missing");
  });

  it("sets a list element and rejects out of range", () => {
    call("kv_list_set", { db: 2, key: "queue:emails", index: -1, value: "x" });
    const v = get("queue:emails", 2).value;
    expect(v.type === "list" && v.items.at(-1)).toBe("x");
    expect(() =>
      call("kv_list_set", { db: 2, key: "queue:emails", index: 99, value: "x" }),
    ).toThrow(DemoError);
  });

  it("adds and removes set members", () => {
    expect(call<boolean>("kv_set_add", { db: 0, key: "tags:popular", member: "rgb" })).toBe(false);
    expect(call<boolean>("kv_set_add", { db: 0, key: "tags:popular", member: "new" })).toBe(true);
    expect(call<boolean>("kv_set_remove", { db: 0, key: "tags:popular", member: "new" })).toBe(
      true,
    );
  });

  it("keeps a zset ordered by score", () => {
    call("kv_zset_add", { db: 0, key: "leaderboard:sales", member: "product:20", score: 9999 });
    const v = get("leaderboard:sales").value;
    expect(v.type === "zset" && v.entries.at(-1)).toEqual({ member: "product:20", score: 9999 });
  });

  it("rejects a hash write on a string key with WRONGTYPE", () => {
    expect(() =>
      call("kv_hash_set", { db: 0, key: "config:json", field: "a", value: "1" }),
    ).toThrow(/WRONGTYPE/);
  });

  it("renames keeping the TTL, and expire/persist toggle it", () => {
    call("kv_rename_key", { db: 0, key: "product:1", newKey: "product:one" });
    expect(get("product:one").ttl).toBeGreaterThan(0);
    expect(call<boolean>("kv_persist", { db: 0, key: "product:one" })).toBe(true);
    expect(get("product:one").ttl).toBe(-1);
    expect(call<boolean>("kv_expire", { db: 0, key: "product:one", seconds: 60 })).toBe(true);
    expect(get("product:one").ttl).toBe(60);
    expect(() => call("kv_rename_key", { db: 0, key: "nope", newKey: "x" })).toThrow(/does not/);
  });

  it("creates each type with a seed element", () => {
    call("kv_create_key", { db: 3, key: "s", keyType: "stream", initial: "v" });
    const v = get("s", 3).value;
    expect(v.type === "stream" && v.entries[0]?.fields).toEqual([{ field: "field", value: "v" }]);
    call("kv_create_key", { db: 3, key: "z", keyType: "zset", initial: "m" });
    expect(get("z", 3).value).toEqual({ type: "zset", entries: [{ member: "m", score: 0 }] });
  });
});

describe("kv_command", () => {
  const run = (...args: string[]) => call<RespReply>("kv_command", { db: 0, args });

  it("answers the allow-list", () => {
    expect(run("ping")).toEqual({ kind: "status", value: "PONG" });
    expect(run("SET", "k", "v")).toEqual({ kind: "status", value: "OK" });
    expect(run("GET", "k")).toEqual({ kind: "bulk", value: "v" });
    expect(run("GET", "nope")).toEqual({ kind: "bulk", value: null });
    expect(run("TYPE", "feature_flags")).toEqual({ kind: "status", value: "hash" });
    expect(run("TTL", "k")).toEqual({ kind: "int", value: -1 });
    expect(run("DEL", "k", "nope")).toEqual({ kind: "int", value: 1 });
    expect(run("KEYS", "ratelimit:*")).toMatchObject({ kind: "array" });
    expect(run("ZRANGE", "leaderboard:sales", "-1", "-1", "WITHSCORES")).toEqual({
      kind: "array",
      items: [
        { kind: "bulk", value: "product:1" },
        { kind: "bulk", value: "612" },
      ],
    });
    expect(run("LRANGE", "queue:emails", "0", "1")).toMatchObject({ kind: "array" });
  });

  it("returns redis-style errors instead of throwing", () => {
    expect(run("GET", "feature_flags")).toEqual({
      kind: "error",
      value: expect.stringMatching(/^WRONGTYPE/),
    });
    expect(run("GET")).toEqual({ kind: "error", value: expect.stringMatching(/wrong number/) });
    expect(run("FLUSHALL")).toEqual({
      kind: "error",
      value: expect.stringMatching(/^ERR 'FLUSHALL' is not available in the browser demo/),
    });
  });
});
