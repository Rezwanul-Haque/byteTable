import { describe, expect, it } from "vitest";

import type { RespReply } from "../browse/redis/api";
import { cellLangFor } from "./nosqlCells";
import {
  classifyHttp,
  classifyMongo,
  classifyRedis,
  httpError,
  httpTable,
  mongoCellPlan,
  mongoDocsTable,
  MONGO_CELL_LIMIT,
  redisTable,
} from "./shellCells";

describe("cellLangFor (round two)", () => {
  it("gives MongoDB, Redis and Typesense their shell's language", () => {
    expect(cellLangFor("mongodb")).toBe("mongodb");
    expect(cellLangFor("redis")).toBe("redis");
    expect(cellLangFor("typesense")).toBe("http");
  });
});

describe("MongoDB cells", () => {
  it("reads every command the shell runs", () => {
    expect(classifyMongo('db.orders.find({ status: "paid" })').kind).toBe("read");
    expect(classifyMongo("db.orders.aggregate([])").kind).toBe("read");
    expect(classifyMongo("show collections").kind).toBe("read");
  });

  it("refuses the shell's own commands, each with its reason", () => {
    expect(classifyMongo("use shop")).toEqual({
      kind: "refused",
      reason: "notebook.mongoUseRefused",
    });
    expect(classifyMongo("help").reason).toBe("notebook.shellOnlyRefused");
  });

  it("lets a line it cannot run fail on its own message, not refuse it", () => {
    // The shell runs no writes: the run says so; Run all stops there.
    expect(classifyMongo("db.c.insertOne({})").kind).toBe("read");
    expect(mongoCellPlan("db.c.insertOne({})").kind).toBe("error");
  });

  it("returns more rows by default than the shell", () => {
    const plan = mongoCellPlan("db.c.find()");
    expect(plan.kind === "find" && plan.req.limit).toBe(MONGO_CELL_LIMIT);
  });

  it("shows ObjectId and dates as their text, nested values as JSON", () => {
    const table = mongoDocsTable(
      [{ _id: { $oid: "abc" }, at: { $date: "2026-01-01T00:00:00Z" }, tags: ["a"] }],
      5,
    );
    expect(table.columns).toEqual(["_id", "at", "tags"]);
    expect(table.rows[0]).toEqual(["abc", "2026-01-01T00:00:00Z", '["a"]']);
    expect(table).toMatchObject({ rowCount: 5, truncated: true });
  });
});

describe("Redis cells", () => {
  it("reads the allowlist, one and two words", () => {
    expect(classifyRedis("GET user:1").kind).toBe("read");
    expect(classifyRedis("hgetall user:1").kind).toBe("read");
    expect(classifyRedis("SCAN 0 MATCH user:*").kind).toBe("read");
    expect(classifyRedis("CONFIG GET maxmemory").kind).toBe("read");
  });

  it("calls everything else a write — the unknown included", () => {
    expect(classifyRedis("SET a 1").kind).toBe("write");
    expect(classifyRedis("CONFIG SET maxmemory 1gb").kind).toBe("write");
    expect(classifyRedis("EVAL 'return 1' 0").kind).toBe("write");
    expect(classifyRedis("FLUSHALL").kind).toBe("write");
  });

  it("warns before KEYS", () => {
    expect(classifyRedis("KEYS *").kind).toBe("scan");
  });

  it("refuses SELECT, credentials and blocking commands", () => {
    expect(classifyRedis("SELECT 2").reason).toBe("notebook.redisSelectRefused");
    expect(classifyRedis("AUTH hunter2").reason).toBe("notebook.secretRefused");
    expect(classifyRedis("BLPOP q 0").reason).toBe("notebook.blockingRefused");
    expect(classifyRedis("SUBSCRIBE news").kind).toBe("refused");
  });

  const bulk = (value: string | null): RespReply => ({ kind: "bulk", value });
  const arr = (...items: RespReply[]): RespReply => ({ kind: "array", items });

  it("pairs HGETALL into field–value rows", () => {
    expect(
      redisTable("HGETALL u", arr(bulk("name"), bulk("Ada"), bulk("age"), bulk("36"))),
    ).toEqual({
      columns: ["field", "value"],
      rows: [
        ["name", "Ada"],
        ["age", "36"],
      ],
      rowCount: 2,
    });
  });

  it("pairs ZRANGE … WITHSCORES into member–score rows", () => {
    const t = redisTable("ZRANGE lb 0 -1 WITHSCORES", arr(bulk("a"), bulk("1")));
    expect(t.columns).toEqual(["member", "score"]);
  });

  it("shows one SCAN page as keys, truncated while the cursor runs", () => {
    const reply = arr(bulk("17"), arr(bulk("k1"), bulk("k2")));
    expect(redisTable("SCAN 0", reply)).toEqual({
      columns: ["key"],
      rows: [["k1"], ["k2"]],
      rowCount: 2,
      truncated: true,
    });
  });

  it("splits INFO into field–value rows, headers dropped", () => {
    const t = redisTable("INFO server", bulk("# Server\r\nredis_version:7.2.0\r\nos:Linux\r\n"));
    expect(t.rows).toEqual([
      ["redis_version", "7.2.0"],
      ["os", "Linux"],
    ]);
  });

  it("shows a single reply as one cell", () => {
    expect(redisTable("GET a", bulk(null))).toEqual({
      columns: ["reply"],
      rows: [[null]],
      rowCount: 1,
    });
  });
});

describe("Typesense cells", () => {
  it("reads GET and a multi-search, writes everything else", () => {
    expect(classifyHttp("GET /collections").kind).toBe("read");
    expect(classifyHttp("/collections/products").kind).toBe("read");
    expect(classifyHttp('POST /multi_search {"searches":[]}').kind).toBe("read");
    expect(classifyHttp('POST /collections/products/documents {"id":"1"}').kind).toBe("write");
    expect(classifyHttp("DELETE /collections/products").kind).toBe("write");
  });

  it("shows a search's hits as their documents, found as the count", () => {
    const t = httpTable({ found: 40, hits: [{ document: { id: "1", name: "Kestrel" } }] });
    expect(t).toEqual({
      columns: ["id", "name"],
      rows: [["1", "Kestrel"]],
      rowCount: 40,
      truncated: true,
    });
  });

  it("shows a list of objects as rows, and unwraps a single wrapped list", () => {
    expect(httpTable([{ name: "products", num_documents: 3 }]).columns).toEqual([
      "name",
      "num_documents",
    ]);
    expect(httpTable({ synonyms: [{ id: "s1", synonyms: ["a", "b"] }] }).rows).toEqual([
      ["s1", '["a","b"]'],
    ]);
  });

  it("shows any other object as field–value rows", () => {
    expect(httpTable({ ok: true }).rows).toEqual([["ok", true]]);
  });

  it("puts Typesense's own message in a failure", () => {
    expect(httpError({ status: 404, body: { message: "Not Found" } })).toBe("HTTP 404 — Not Found");
  });
});
