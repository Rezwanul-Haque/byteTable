import { describe, expect, it } from "vitest";

import { shellCalls, shellJson, toShell, toShellScript } from "./helpers";

describe("shellJson", () => {
  it("passes strict JSON through", () => {
    expect(shellJson('{"status":"shipped","n":[1,2]}')).toEqual({ status: "shipped", n: [1, 2] });
  });

  it("reads mongosh-style keys, quotes and trailing commas", () => {
    expect(shellJson("{ status: 'shipped', total: { $gt: 10, }, ok: true, }")).toEqual({
      status: "shipped",
      total: { $gt: 10 },
      ok: true,
    });
    expect(shellJson("{ note: 'it\\'s \"here\"' }")).toEqual({ note: 'it\'s "here"' });
  });

  it("tags ObjectId and dates", () => {
    expect(shellJson('{ _id: ObjectId("65f0a1b2c3d4e5f6a7b8c9d0") }')).toEqual({
      _id: { $oid: "65f0a1b2c3d4e5f6a7b8c9d0" },
    });
    expect(
      shellJson("{ at: { $gte: ISODate('2024-01-01T00:00:00Z'), $lt: new Date('2025-01-01') } }"),
    ).toEqual({ at: { $gte: { $date: "2024-01-01T00:00:00Z" }, $lt: { $date: "2025-01-01" } } });
  });

  it("leaves words inside strings alone", () => {
    expect(shellJson('{ "q": "ObjectId(x), a: b" }')).toEqual({ q: "ObjectId(x), a: b" });
  });

  it("says what is wrong", () => {
    expect(() => shellJson('{ userId: ObjectId("318f615f") }')).toThrow(/24 hex/);
    expect(() => shellJson("{ a: 'open }")).toThrow(/closing quote/);
    expect(() => shellJson("{ a: }")).toThrow(/Couldn't read/);
  });
});

describe("shellCalls", () => {
  it("splits a cursor chain", () => {
    expect(shellCalls("db.events.find().sort({ ts: -1 }).limit(20)")).toEqual({
      coll: "events",
      calls: [
        { name: "find", args: [] },
        { name: "sort", args: ["{ ts: -1 }"] },
        { name: "limit", args: ["20"] },
      ],
    });
  });

  it("splits top-level arguments only, and skips brackets inside strings", () => {
    expect(shellCalls("db.users.find({ a: [1, 2], b: ')(,' }, { name: 1 });")?.calls).toEqual([
      { name: "find", args: ["{ a: [1, 2], b: ')(,' }", "{ name: 1 }"] },
    ]);
    expect(shellCalls('db.getCollection("my-logs").countDocuments()')).toEqual({
      coll: "my-logs",
      calls: [{ name: "countDocuments", args: [] }],
    });
  });

  it("is null for other text and throws on an open bracket", () => {
    expect(shellCalls("show dbs")).toBeNull();
    expect(shellCalls("db.events")).toBeNull();
    expect(() => shellCalls("db.events.find({ a: 1 }")).toThrow(/closing bracket/);
  });
});

describe("toShellScript", () => {
  const evil = 'x;require("child_process").execSync("id");//';

  it("emits every name as a string literal, never as code", () => {
    const script = toShellScript(
      { indexes: [{ name: "a_1", keys: { a: 1 } }], validator: { $jsonSchema: {} } },
      evil,
      'shop"); quit(); ("',
      [{ a: 1 }],
      true,
    );
    expect(script).not.toContain("db." + evil);
    expect(script).toContain("db.getCollection(" + JSON.stringify(evil) + ").insertMany(");
    expect(script).toContain("db.getCollection(" + JSON.stringify(evil) + ").createIndex(");
    expect(script).toContain('db.getSiblingDB("shop\\"); quit(); (\\"");');
    // Every line still parses as JavaScript: nothing broke out of its literal.
    expect(() => new Function("db", script)).not.toThrow();
  });

  it("keeps the header comment on one line", () => {
    const script = toShellScript(undefined, "c\nrequire('child_process')", "db", [], false);
    expect(script.split("\n")[0]).toBe("// ByteTable export · \"db.c\\nrequire('child_process')\"");
    expect(script.split("\n")[1]).toBe('db = db.getSiblingDB("db");');
  });

  it("still produces a script the importer reads back", () => {
    const script = toShellScript(
      undefined,
      "users",
      "app",
      [{ _id: { $oid: "a".repeat(24) } }],
      false,
    );
    expect(script).toContain('insertMany([\n  {"_id":ObjectId("' + "a".repeat(24) + '")}\n]);');
  });
});

describe("toShell", () => {
  it("does not rewrite a $date string that would close ISODate early", () => {
    const out = toShell({ d: { $date: '"),process.exit(),("' } });
    expect(out).not.toContain("ISODate(");
    expect(() => new Function("return " + out)).not.toThrow();
  });
});
