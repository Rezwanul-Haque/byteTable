import initSqlJs from "sql.js";
import { beforeEach, describe, expect, it } from "vitest";

import type { CopyResult, PlanView, Selection } from "../../features/subset/api";
import { openSqlite, resetSqlite, setSqliteLoader } from "./sqlite";
import { resetSubset, subsetHandlers } from "./subset";
import { HANDLE } from "./types";
import fixtureDataUrl from "../../../test-fixtures/byteshop.db?inline";

const fixture = Uint8Array.from(atob(fixtureDataUrl.split(",")[1] ?? ""), (c) => c.charCodeAt(0));
const base = { handleId: HANDLE.sqlite, schema: "main" };
const pick = (over: Partial<Selection>): Selection => ({
  root: "orders",
  take: 2,
  filter: null,
  skip: [],
  whole: false,
  ...over,
});
const planOf = (selection: Selection) =>
  subsetHandlers.subset_plan!({ ...base, selection }) as PlanView;
const copyOf = (selection: Selection, mode: "replace" | "add") =>
  subsetHandlers.subset_copy!({
    ...base,
    selection,
    destinationId: "demo-local-pg",
    runId: "r",
    choices: { mode, rules: {}, kinds: {}, acknowledged: false },
    onProgress: { onmessage: () => undefined },
  }) as Promise<CopyResult>;

beforeEach(async () => {
  resetSqlite();
  resetSubset();
  const SQL = await initSqlJs();
  setSqliteLoader(async () => new SQL.Database(fixture));
  await openSqlite();
});

describe("demo copy to local", () => {
  it("brings the rows an order needs, parents first", () => {
    const p = planOf(pick({}));
    const names = p.tables.map((t) => t.table);
    expect(names).toEqual(expect.arrayContaining(["users", "products", "orders", "order_items"]));
    expect(names.indexOf("users")).toBeLessThan(names.indexOf("orders"));
    expect(p.columns.find((c) => c.table === "users" && c.col === "email")).toMatchObject({
      kind: "email",
      defaultRule: "fake",
    });
  });

  it("refuses a statement and reports a bad condition", () => {
    const at = (filter: string) => planOf(pick({ take: null, filter })).error?.code;
    expect(at("DELETE FROM users")).toBe("statement");
    expect(at("nope = 1")).toBe("condition");
    expect(at("status = 'delete'")).toBeUndefined();
  });

  it("locks a table others need in a whole copy", () => {
    const p = planOf(pick({ whole: true, take: 100, skip: ["users"] }));
    expect(p.tables.find((t) => t.table === "users")?.via).toBe("orders.user_id");
    expect(p.offered.some((o) => o.table === "users")).toBe(false);
  });

  it("writes no real email, and adding again skips what is there", async () => {
    const r = await copyOf(pick({}), "replace");
    const users = r.tables.find((t) => t.table === "users")!;
    const at = users.columns.indexOf("email");
    for (const row of users.rows) expect(row[at]).toMatch(/@example\.test$/);
    expect(r.total).toBeGreaterThan(0);
    expect((await copyOf(pick({}), "add")).total).toBe(0);
  });
});
