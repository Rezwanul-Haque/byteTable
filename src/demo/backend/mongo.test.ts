import { beforeEach, describe, expect, it } from "vitest";

import type {
  AggregateResult,
  CollectionDescriptor,
  DeleteResult,
  ExplainResult,
  FindResult,
  MongoDoc,
  SchemaField,
  WriteResult,
} from "../../features/browse/mongo/api";
import { mongoHandlers, mongoOpenResult, resetMongo } from "./mongo";
import { DemoError, HANDLE } from "./types";

const base = { handleId: HANDLE.mongo, db: "byteshop" };
const find = (coll: string, request: object) =>
  mongoHandlers.mongo_find({ ...base, coll, request }) as FindResult;

beforeEach(() => resetMongo());

describe("demo mongo backend", () => {
  it("opens as a mongo workspace", () => {
    const open = mongoOpenResult(false);
    expect(open.kind).toBe("mongo");
    expect(open.handleId).toBe(HANDLE.mongo);
    expect(open.engineInfo.engine).toBe("mongodb");
  });

  it("lists databases and collections from the seed", () => {
    expect(mongoHandlers.mongo_list_databases({ handleId: HANDLE.mongo })).toEqual([
      "byteshop",
      "analytics",
    ]);
    const colls = mongoHandlers.mongo_list_collections(base) as CollectionDescriptor[];
    expect(colls.map((c) => c.name)).toEqual(["orders", "products", "reviews", "users"]);
    const products = colls.find((c) => c.name === "products")!;
    expect(products.count).toBe(12);
    expect(products.validator).toBeDefined();
    expect(products.indexes.map((i) => i.name)).toContain("sku_1");
  });

  it("rejects an unknown handle", () => {
    expect(() => mongoHandlers.mongo_list_databases({ handleId: "nope" })).toThrow(DemoError);
  });

  it("finds with filter, sort, skip and limit, returning tagged values", () => {
    const all = find("products", {});
    expect(all.matched).toBe(12);
    expect(all.docs[0]!._id).toMatchObject({ $oid: expect.any(String) });

    const r = find("products", { filter: { price: { $gte: 100 } }, sort: { price: -1 }, limit: 3 });
    const expected = all.docs.filter((d) => (d.price as number) >= 100).length;
    expect(r.matched).toBe(expected);
    expect(r.returned).toBe(3);
    const prices = r.docs.map((d) => d.price as number);
    expect(prices).toEqual([...prices].sort((a, b) => b - a));

    const page2 = find("products", { sort: { price: -1 }, skip: 3, limit: 3 });
    expect(page2.docs[0]!.price).toBeLessThanOrEqual(prices[2]!);
  });

  it("matches ObjectId and ISODate tags in filters", () => {
    const user = find("users", { limit: 1 }).docs[0]!;
    const byId = find("users", { filter: { _id: user._id } });
    expect(byId.matched).toBe(1);
    expect(byId.docs[0]).toEqual(user);

    const created = user.createdAt as { $date: string };
    expect(created.$date).toMatch(/^\d{4}-\d\d-\d\dT/);
    const after = find("users", { filter: { createdAt: { $gte: created } } });
    expect(after.matched).toBeGreaterThanOrEqual(1);
  });

  it("reports the index a filter would use", () => {
    expect(find("orders", { filter: { status: "paid" } }).usedIndex).toBe("status_1_createdAt_-1");
    expect(find("orders", { filter: { total: 5 } }).usedIndex).toBeUndefined();
  });

  it("projects fields", () => {
    const r = find("products", { projection: { title: 1, _id: 0 }, limit: 1 });
    expect(Object.keys(r.docs[0]!)).toEqual(["title"]);
  });

  it("counts and aggregates", () => {
    const n = mongoHandlers.mongo_count({ ...base, coll: "orders", filter: { status: "paid" } });
    const agg = mongoHandlers.mongo_aggregate({
      ...base,
      coll: "orders",
      pipeline: [{ $group: { _id: "$status", n: { $sum: 1 } } }, { $sort: { _id: 1 } }],
    }) as AggregateResult;
    expect(agg.stages).toEqual(["$group", "$sort"]);
    expect(agg.docs.reduce((s, d) => s + (d.n as number), 0)).toBe(30);
    expect(agg.docs.find((d) => d._id === "paid")?.n ?? 0).toBe(n);
  });

  it("joins with $lookup on ObjectId references", () => {
    const agg = mongoHandlers.mongo_aggregate({
      ...base,
      coll: "orders",
      pipeline: [
        { $limit: 1 },
        { $lookup: { from: "users", localField: "userId", foreignField: "_id", as: "user" } },
      ],
    }) as AggregateResult;
    const first = agg.docs[0]!;
    const user = (first.user as MongoDoc[])[0]!;
    expect(user._id).toEqual(first.userId);
  });

  it("explains with an index scan when one applies", () => {
    const ex = mongoHandlers.mongo_explain({
      ...base,
      coll: "users",
      filter: { country: "DE" },
    }) as ExplainResult;
    expect(ex.stage).toBe("IXSCAN");
    expect(ex.indexName).toBe("country_1");
    expect(ex.totalDocs).toBe(24);
    const scan = mongoHandlers.mongo_explain({
      ...base,
      coll: "users",
      filter: { newsletter: true },
    }) as ExplainResult;
    expect(scan.stage).toBe("COLLSCAN");
    expect(scan.docsExamined).toBe(24);
  });

  it("round-trips insert, replace and delete", () => {
    const id = mongoHandlers.mongo_insert_one({
      ...base,
      coll: "products",
      doc: { sku: "DEMO-1", title: "Demo", price: 1, addedAt: { $date: "2026-12-01T00:00:00Z" } },
    }) as { $oid: string };
    expect(id.$oid).toMatch(/^[0-9a-f]{24}$/);
    const inserted = find("products", { filter: { _id: id } }).docs[0]!;
    expect(inserted.addedAt).toEqual({ $date: "2026-12-01T00:00:00.000Z" });

    const w = mongoHandlers.mongo_replace_one({
      ...base,
      coll: "products",
      id,
      doc: { sku: "DEMO-1", title: "Renamed", price: 2 },
    }) as WriteResult;
    expect(w).toEqual({ matched: 1, modified: 1 });
    const replaced = find("products", { filter: { _id: id } }).docs[0] as MongoDoc;
    expect(replaced).toEqual({ _id: id, sku: "DEMO-1", title: "Renamed", price: 2 });

    const del = mongoHandlers.mongo_delete_one({ ...base, coll: "products", id }) as DeleteResult;
    expect(del.deleted).toBe(1);
    expect(find("products", {}).matched).toBe(12);
  });

  it("deletes many by id and resets to the fixture", () => {
    const ids = find("reviews", { limit: 3 }).docs.map((d) => d._id);
    const del = mongoHandlers.mongo_delete_many({ ...base, coll: "reviews", ids }) as DeleteResult;
    expect(del.deleted).toBe(3);
    expect(find("reviews", {}).matched).toBe(23);
    resetMongo();
    expect(find("reviews", {}).matched).toBe(26);
  });

  it("infers a schema with nested and array-of-object paths", () => {
    const fields = mongoHandlers.mongo_infer_schema({ ...base, coll: "orders" }) as SchemaField[];
    const byPath = new Map(fields.map((f) => [f.path, f]));
    expect(byPath.get("_id")?.types).toEqual(["objectId"]);
    expect(byPath.get("createdAt")?.types).toEqual(["date"]);
    expect(byPath.get("shipping.city")).toMatchObject({ types: ["string"], depth: 1 });
    expect(byPath.get("items[].productId")).toMatchObject({ types: ["objectId"], depth: 2 });
    expect(byPath.get("_id")?.presence).toBe(100);
    expect(byPath.get("refund")!.presence).toBeLessThan(100);
  });

  it("refuses lifecycle commands as desktop-only", () => {
    try {
      mongoHandlers.mongo_drop_collection();
      expect.unreachable();
    } catch (e) {
      expect((e as DemoError).kind).toBe("unsupported");
    }
  });
});
