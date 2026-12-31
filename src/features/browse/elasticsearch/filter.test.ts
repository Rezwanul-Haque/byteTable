import { describe, expect, it } from "vitest";

import type { JsonObject } from "./api";
import { ANY, condReady, condsQuery, condsText, newCond, opsFor, withCol, type Op } from "./filter";
import { field, FIELDS } from "./testdata";

const q = (col: string, op: Op, value = "") => condsQuery([newCond({ col, op, value })], FIELDS);
const filter = (clause: JsonObject) => ({ bool: { filter: [clause] } });
const not = (clause: JsonObject) => ({ bool: { must_not: [clause] } });
const must = (clause: JsonObject) => ({ bool: { must: [clause] } });

describe("conditions to Query DSL", () => {
  it("= is a term, and a phrase on text", () => {
    expect(q("status", "eq", "pending")).toEqual(filter({ term: { status: "pending" } }));
    expect(q("total", "eq", "9.5")).toEqual(filter({ term: { total: 9.5 } }));
    expect(q("paid", "eq", "true")).toEqual(filter({ term: { paid: true } }));
    expect(q("note", "eq", "late box")).toEqual(filter({ match_phrase: { note: "late box" } }));
  });

  it("≠ is the same in must_not", () => {
    expect(q("status", "neq", "a")).toEqual(not({ term: { status: "a" } }));
    expect(q("note", "neq", "a")).toEqual(not({ match_phrase: { note: "a" } }));
  });

  it("> ≥ < ≤ are ranges", () => {
    for (const op of ["gt", "gte", "lt", "lte"] as const) {
      expect(q("total", op, "5")).toEqual(filter({ range: { total: { [op]: 5 } } }));
      expect(q("created_at", op, "2026-09-01")).toEqual(
        filter({ range: { created_at: { [op]: "2026-09-01" } } }),
      );
    }
  });

  it("matches sets the score: over everything, or on one text field", () => {
    expect(q(ANY, "matches", " keyboard ")).toEqual(must({ query_string: { query: "keyboard" } }));
    expect(q("note", "matches", "red box")).toEqual(must({ match: { note: "red box" } }));
  });

  it("contains is a match of every word on text, and a wildcard otherwise", () => {
    const words = { match: { note: { query: "red box", operator: "and" } } };
    expect(q("note", "contains", "red box")).toEqual(filter(words));
    expect(q("note", "ncontains", "red box")).toEqual(not(words));
    expect(q("status", "contains", "pend")).toEqual(filter({ wildcard: { status: "*pend*" } }));
    // What the user typed is looked for as it is.
    expect(q("status", "contains", "5*")).toEqual(filter({ wildcard: { status: "*5\\**" } }));
  });

  it("begins with uses the keyword copy when the field is text", () => {
    expect(q("status", "begins", "pe")).toEqual(filter({ prefix: { status: "pe" } }));
    expect(q("customer.name", "begins", "Am")).toEqual(
      filter({ prefix: { "customer.name.keyword": "Am" } }),
    );
    expect(q("note", "begins", "a")).toEqual(filter({ prefix: { note: "a" } }));
  });

  it("in list is terms, typed by the field", () => {
    expect(q("total", "in", "1, 2,,")).toEqual(filter({ terms: { total: [1, 2] } }));
    expect(q("customer.name", "in", "A B, C")).toEqual(
      filter({ terms: { "customer.name.keyword": ["A B", "C"] } }),
    );
  });

  it("in the last counts back from now", () => {
    expect(q("created_at", "last", "24h")).toEqual(
      filter({ range: { created_at: { gte: "now-24h" } } }),
    );
    expect(q("created_at", "last", "now-7d")).toEqual(
      filter({ range: { created_at: { gte: "now-7d" } } }),
    );
  });

  it("exists and does not exist need no value", () => {
    expect(q("status", "exists")).toEqual(filter({ exists: { field: "status" } }));
    expect(q("status", "nexists")).toEqual(not({ exists: { field: "status" } }));
  });

  it("wraps a field inside a nested list, or it would match nothing", () => {
    expect(q("items.sku", "eq", "k")).toEqual(
      filter({ nested: { path: "items", query: { term: { "items.sku": "k" } } } }),
    );
    expect(q("items.sku", "nexists")).toEqual(
      not({ nested: { path: "items", query: { exists: { field: "items.sku" } } } }),
    );
  });

  it("keeps a whole number JavaScript would round", () => {
    expect(q("id", "eq", "9007199254740993")).toEqual(filter({ term: { id: "9007199254740993" } }));
    expect(q("id", "eq", "42")).toEqual(filter({ term: { id: 42 } }));
  });

  it("puts every condition in one bool query, in a fixed order", () => {
    const conds = [
      newCond({ col: "status", op: "neq", value: "x" }),
      newCond({ col: "status", op: "eq", value: "pending" }),
      newCond({ value: "keyboard" }),
      newCond({ col: "total", op: "gt", value: "5", enabled: false }),
    ];
    const out = condsQuery(conds, FIELDS)!;
    expect(Object.keys(out.bool as JsonObject)).toEqual(["must", "filter", "must_not"]);
    expect(condsText(conds)).toBe('status ≠ x AND status = pending AND "keyboard"');
  });
});

describe("which conditions count", () => {
  it("skips an empty value and a time without a unit", () => {
    expect(condsQuery([newCond()], FIELDS)).toBeNull();
    const last = (value: string) => condReady(newCond({ col: "created_at", op: "last", value }));
    expect(["15m", "24h", "7d", "now-2w"].every(last)).toBe(true);
    expect(["24", "h", "1 day", ""].some(last)).toBe(false);
  });
});

describe("operators per field", () => {
  it("offers only what Elasticsearch accepts for the type", () => {
    expect(opsFor(ANY, FIELDS)).toEqual(["matches"]);
    expect(opsFor("created_at", FIELDS)).toContain("last");
    expect(opsFor("status", FIELDS)).not.toContain("last");
    expect(opsFor("note", FIELDS)).toContain("matches");
    expect(opsFor("status", FIELDS)).not.toContain("matches");
    for (const col of ["total", "created_at", "paid", "ip"]) {
      expect(opsFor(col, FIELDS)).not.toContain("contains");
      expect(opsFor(col, FIELDS)).not.toContain("begins");
    }
    expect(opsFor("m", [field("m", "match_only_text")])).toContain("matches");
  });

  it("keeps the operator when the new field offers it", () => {
    const c = newCond({ col: "status", op: "contains", value: "a" });
    expect(withCol(c, "note", FIELDS).op).toBe("contains");
    expect(withCol(c, "total", FIELDS).op).toBe("eq");
    expect(withCol(c, ANY, FIELDS).op).toBe("matches");
  });
});
