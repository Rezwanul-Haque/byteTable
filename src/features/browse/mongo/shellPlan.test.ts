import { describe, expect, it } from "vitest";

import { FIND_LIMIT_MAX, planShellCommand } from "./shellPlan";

describe("planShellCommand", () => {
  it("plans a find with its cursor chain", () => {
    expect(
      planShellCommand('db.orders.find({ status: "paid" }).sort({ at: -1 }).limit(5)'),
    ).toEqual({
      kind: "find",
      coll: "orders",
      req: { filter: { status: "paid" }, projection: undefined, limit: 5, sort: { at: -1 } },
    });
  });

  it("uses the caller's default limit, and caps an explicit one", () => {
    const shell = planShellCommand("db.c.find()");
    const nb = planShellCommand("db.c.find()", 200);
    expect(shell.kind === "find" && shell.req.limit).toBe(20);
    expect(nb.kind === "find" && nb.req.limit).toBe(200);
    const big = planShellCommand("db.c.find().limit(99999)");
    expect(big.kind === "find" && big.req.limit).toBe(FIND_LIMIT_MAX);
  });

  it("turns find().count() into a count", () => {
    expect(planShellCommand("db.c.find({ a: 1 }).count()")).toEqual({
      kind: "findCount",
      coll: "c",
      filter: { a: 1 },
    });
  });

  it("plans findOne, countDocuments, aggregate and getIndexes", () => {
    expect(planShellCommand("db.c.findOne({ a: 1 })").kind).toBe("findOne");
    expect(planShellCommand("db.c.countDocuments({})").kind).toBe("count");
    expect(planShellCommand("db.c.aggregate([{ $match: { a: 1 } }])")).toEqual({
      kind: "aggregate",
      coll: "c",
      pipeline: [{ $match: { a: 1 } }],
    });
    expect(planShellCommand("db.c.getIndexes()").kind).toBe("getIndexes");
  });

  it("knows the shell's own commands", () => {
    expect(planShellCommand("help").kind).toBe("help");
    expect(planShellCommand("cls").kind).toBe("clear");
    expect(planShellCommand("show dbs;").kind).toBe("showDbs");
    expect(planShellCommand("show collections").kind).toBe("showCollections");
    expect(planShellCommand("use shop")).toEqual({ kind: "use", db: "shop" });
  });

  it("refuses writes and anything else it does not run", () => {
    expect(planShellCommand("db.c.insertOne({ a: 1 })").kind).toBe("error");
    expect(planShellCommand("db.c.deleteMany({})").kind).toBe("error");
    expect(planShellCommand("db.c.aggregate([]).limit(2)").kind).toBe("error");
    expect(planShellCommand("select * from c").kind).toBe("error");
  });

  it("reports an argument that does not parse instead of throwing", () => {
    expect(planShellCommand("db.c.find({ a: })").kind).toBe("error");
  });
});
