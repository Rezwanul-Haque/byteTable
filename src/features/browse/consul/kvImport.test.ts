import { describe, expect, it } from "vitest";

import type { KvEntry } from "./api";
import { exportFileName, exportJson, importPlan, importWrites, parseImport } from "./kvImport";

const entry = (key: string, value: string, binary = false): KvEntry => ({
  key,
  value,
  binary,
  size: value.length,
  flags: 0,
  createIndex: 1,
  modifyIndex: 2,
  lockIndex: 0,
});

describe("parseImport", () => {
  it("reads the consul kv export format, decoding base64 as UTF-8", () => {
    const r = parseImport(
      JSON.stringify([
        { key: "app/a", flags: 3, value: "aGVsbG8=" },
        { key: "app/é", flags: 0, value: "w6k=" },
        { key: "app/empty" },
      ]),
    );
    expect(r).toEqual({
      ok: true,
      items: [
        { key: "app/a", flags: 3, value: "hello" },
        { key: "app/é", flags: 0, value: "é" },
        { key: "app/empty", flags: 0, value: "" },
      ],
    });
  });

  it("turns a plain object's nesting into folders", () => {
    const r = parseImport('{"web":{"feature":{"beta":true,"name":"x"},"ports":[1,2]},"top":5}');
    expect(r).toEqual({
      ok: true,
      items: [
        { key: "web/feature/beta", flags: 0, value: "true" },
        { key: "web/feature/name", flags: 0, value: "x" },
        { key: "web/ports", flags: 0, value: "[1,2]" },
        { key: "top", flags: 0, value: "5" },
      ],
    });
  });

  it("explains what is wrong", () => {
    const err = (text: string) => {
      const r = parseImport(text);
      return r.ok ? null : r.error;
    };
    expect(err("{oops")).toBe("consul.kv.import.err.json");
    expect(err('[{"value":"aGk="}]')).toBe("consul.kv.import.err.noKey");
    expect(err('[{"key":"a","value":"***"}]')).toBe("consul.kv.import.err.base64");
    // Valid base64, but not text.
    expect(err('[{"key":"a","value":"//4="}]')).toBe("consul.kv.import.err.base64");
    expect(err("12")).toBe("consul.kv.import.err.shape");
    expect(err("{}")).toBe("consul.kv.import.err.empty");
    expect(err("[]")).toBe("consul.kv.import.err.empty");
  });
});

describe("importPlan", () => {
  const items = [
    { key: "a", value: "1", flags: 0 },
    { key: "b", value: "new", flags: 0 },
    { key: "c", value: "same", flags: 0 },
    { key: "bad key", value: "x", flags: 0 },
    { key: "db_password", value: "new", flags: 0 },
  ];
  const current = new Map([
    ["app/b", entry("app/b", "old")],
    ["app/c", entry("app/c", "same")],
    ["app/db_password", entry("app/db_password", "old")],
  ]);

  it("sorts every key into new, changed, the same or not importable", () => {
    const plan = importPlan(items, "app/", current);
    expect(plan.items.map((x) => [x.key, x.state])).toEqual([
      ["app/a", "new"],
      ["app/b", "change"],
      ["app/c", "same"],
      ["app/bad key", "bad"],
      ["app/db_password", "change"],
    ]);
    expect(plan.counts).toEqual({ new: 1, change: 2, same: 1, bad: 1 });
    expect(plan.items[1]!.before).toBe("old");
    expect(plan.items[3]!.why).toBe("consul.kv.key.spaces");
  });

  it("never shows what a secret holds now", () => {
    const plan = importPlan(items, "app/", current);
    expect(plan.items[4]!.before).toBeUndefined();
  });

  it("writes only the new and the changed keys", () => {
    const plan = importPlan(items, "app/", current);
    expect(importWrites(plan).map((x) => x.key)).toEqual(["app/a", "app/b", "app/db_password"]);
  });

  it("refuses an oversized value and a key that holds bytes", () => {
    const plan = importPlan(
      [
        { key: "big", value: "x".repeat(512 * 1024 + 1), flags: 0 },
        { key: "blob", value: "x", flags: 0 },
      ],
      "",
      new Map([["blob", entry("blob", "", true)]]),
    );
    expect(plan.items.map((x) => x.why)).toEqual([
      "consul.kv.import.tooBig",
      "consul.kv.import.binary",
    ]);
  });
});

describe("export", () => {
  it("writes the consul kv export shape", () => {
    expect(JSON.parse(exportJson([{ key: "a", flags: 0, value: "aGk=" }]))).toEqual([
      { key: "a", flags: 0, value: "aGk=" },
    ]);
  });

  it("names the file after the folder, or the datacenter", () => {
    expect(exportFileName("byteshop/web/", "dc1")).toBe("byteshop-web.json");
    expect(exportFileName("", "dc1")).toBe("dc1-kv.json");
  });
});
