import { describe, expect, it } from "vitest";

import type { PlanColumn } from "./api";
import { afterOf, firstRoot, ruleOf, selectionOf, shownKinds, summarise } from "./model";

const col = (over: Partial<PlanColumn>): PlanColumn => ({
  table: "users",
  col: "email",
  type: "text",
  kind: "email",
  required: true,
  fakeable: true,
  defaultRule: "fake",
  sample: "ada@byteshop.io",
  fake: "user_1@example.test",
  ...over,
});

describe("masked copy model", () => {
  const email = col({});
  const status = col({ col: "status", kind: null, defaultRule: "keep", sample: "open" });

  it("follows the default rule until the user changes it", () => {
    expect(ruleOf(email, {})).toBe("fake");
    expect(ruleOf(email, { "users.email": "keep" })).toBe("keep");
  });

  it("only a sensitive column counts as kept", () => {
    const s = summarise([email, status], { "users.email": "keep" });
    expect(s.kept).toEqual([email]);
    expect(s.changed).toEqual([]);
    expect(summarise([email, status], {}).changed).toEqual([email]);
  });

  it("shows what a value becomes", () => {
    expect(afterOf(email, "fake")).toBe("user_1@example.test");
    expect(afterOf(email, "blank")).toBeNull();
    expect(afterOf(email, "keep")).toBe("ada@byteshop.io");
  });

  it("sends only the kinds that were detected", () => {
    expect(shownKinds([email, status])).toEqual({ "users.email": "email" });
  });

  it("asks for newest rows or a condition, never both", () => {
    const start = {
      root: "orders",
      mode: "latest" as const,
      take: 20,
      where: "a = 1",
      skip: [],
      perTable: 1000,
    };
    expect(selectionOf(start)).toEqual({
      root: "orders",
      take: 20,
      filter: null,
      skip: [],
      whole: false,
    });
    expect(selectionOf({ ...start, mode: "where" })).toMatchObject({ take: null, filter: "a = 1" });
    expect(selectionOf({ ...start, mode: "where", where: " " })).toBeNull();
    expect(selectionOf({ ...start, root: "" })).toBeNull();
  });

  it("a whole database needs no starting table, and 0 means every row", () => {
    const s = { root: "", mode: "whole" as const, take: 20, where: "", skip: ["logs"] };
    expect(selectionOf({ ...s, perTable: 1000 })).toMatchObject({ take: 1000, whole: true });
    expect(selectionOf({ ...s, perTable: 0 })).toMatchObject({ take: null, skip: ["logs"] });
  });

  it("starts from the asked table, then orders, then the first", () => {
    expect(firstRoot(["a", "orders", "b"], "b")).toBe("b");
    expect(firstRoot(["a", "orders"], "gone")).toBe("orders");
    expect(firstRoot(["a", "b"])).toBe("a");
    expect(firstRoot([])).toBe("");
  });
});
