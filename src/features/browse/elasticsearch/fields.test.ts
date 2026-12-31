import { describe, expect, it } from "vitest";

import {
  cellText,
  columnFields,
  columnType,
  dateField,
  fromCell,
  fromInspector,
  inspectorType,
  newField,
  needsJson,
  skeleton,
  sortKey,
  toCell,
  toInspector,
  valueAt,
} from "./fields";
import { field, FIELDS } from "./testdata";

const at = (path: string) => FIELDS.find((f) => f.path === path)!;

describe("fields", () => {
  it("picks the date field: @timestamp first, else the first one", () => {
    expect(dateField(FIELDS)).toBe("created_at");
    expect(dateField([...FIELDS, field("@timestamp", "date")])).toBe("@timestamp");
    expect(dateField([field("a", "keyword")])).toBeNull();
  });

  it("sorts text through its keyword copy", () => {
    expect(sortKey(at("customer.name"))).toBe("customer.name.keyword");
    expect(sortKey(at("status"))).toBe("status");
  });

  it("offers no nested field as a column", () => {
    expect(columnFields(FIELDS).map((f) => f.path)).not.toContain("items.sku");
    expect(columnFields(FIELDS).map((f) => f.path)).not.toContain("items");
  });
});

describe("reading a document", () => {
  it("finds a path spelled as levels, as a dotted key, or both", () => {
    expect(valueAt({ a: { b: 1 } }, "a.b")).toBe(1);
    expect(valueAt({ "a.b": 1 }, "a.b")).toBe(1);
    expect(valueAt({ a: { "b.c": 1 } }, "a.b.c")).toBe(1);
    expect(valueAt({ "a.b": { c: 1 } }, "a.b.c")).toBe(1);
    expect(valueAt({ a: { b: null } }, "a.b")).toBeNull();
    expect(valueAt({ a: 1 }, "a.b")).toBeUndefined();
  });

  it("reads through a list of objects", () => {
    expect(valueAt({ items: [{ sku: "a" }, {}, { sku: "b" }] }, "items.sku")).toEqual(["a", "b"]);
  });

  it("writes a value as one line", () => {
    expect(cellText(["a", "b"])).toBe("a, b");
    expect(cellText(false)).toBe("false");
    expect(cellText(null)).toBe("");
  });
});

describe("the row inspector's edits", () => {
  it("picks the editor by type and by what the document holds", () => {
    expect(inspectorType(at("status"), "a")).toBe("text");
    expect(inspectorType(at("status"), ["a", "b"])).toBe("JSON");
    expect(inspectorType(at("items"), undefined)).toBe("JSON");
    expect(inspectorType(at("paid"), true)).toBe("boolean");
    expect(inspectorType(at("id"), 1)).toBe("integer");
    expect(inspectorType(at("total"), 1)).toBe("numeric");
    expect(inspectorType(at("created_at"), "2026-09-01T00:00:00Z")).toBe("timestamp");
    expect(inspectorType(at("created_at"), 1_700_000_000_000)).toBe("integer");
  });

  it("sends a date back as ISO 8601, unless the document writes it with a space", () => {
    const edited = "2026-09-25 10:00:00";
    expect(fromInspector("timestamp", edited, "2026-09-01T00:00:00Z")).toBe("2026-09-25T10:00:00Z");
    expect(fromInspector("timestamp", edited, "2026-09-01 00:00:00")).toBe(edited);
  });

  it("shows a date with an offset as the UTC moment it is", () => {
    expect(toInspector("timestamp", "2026-09-25T16:00:00+06:00")).toBe("2026-09-25T10:00:00Z");
    expect(toInspector("timestamp", "2026-09-25")).toBe("2026-09-25");
  });

  it("sends numbers as numbers, and one too large to hold as its text", () => {
    expect(fromInspector("integer", "12", null)).toBe(12);
    expect(fromInspector("numeric", "1.5", null)).toBe(1.5);
    expect(fromInspector("integer", "9007199254740993", null)).toBe("9007199254740993");
    // Not a number: Elasticsearch says what is wrong with it.
    expect(fromInspector("integer", "abc", null)).toBe("abc");
  });

  it("reads JSON back, and refuses what is not", () => {
    expect(fromInspector("JSON", '[{"a":1}]', null)).toEqual([{ a: 1 }]);
    expect(() => fromInspector("JSON", "{", null)).toThrow();
    expect(fromInspector("text", null, "x")).toBeNull();
  });
});

describe("grid cells", () => {
  it("draws objects as JSON, and a list of plain values as one line", () => {
    expect(columnType(at("items"), [])).toBe("json");
    expect(columnType(at("status"), ["a", { x: 1 }])).toBe("json");
    expect(columnType(at("status"), ["a", ["b"]])).toBe("keyword");
    expect(toCell("json", [{ a: 1 }])).toBe('[{"a":1}]');
    expect(toCell("keyword", ["a", "b"])).toBe("a, b");
    expect(toCell("long", 5)).toBe(5);
    expect(toCell("long", undefined)).toBeNull();
    // Typing over "a, b" would turn a list into one string.
    expect(needsJson("keyword", ["a", "b"])).toBe(true);
    expect(needsJson("keyword", "a")).toBe(false);
  });

  it("reads what was typed by the field's type", () => {
    expect(fromCell(at("total"), "5.5", 1)).toBe(5.5);
    expect(fromCell(at("paid"), "TRUE", false)).toBe(true);
    expect(fromCell(at("status"), "", "a")).toBeNull();
    expect(fromCell(at("total"), "abc", 1)).toBe("abc");
    expect(fromCell(at("created_at"), "2026-09-25 10:00:00", "2026-09-01T00:00:00Z")).toBe(
      "2026-09-25T10:00:00Z",
    );
  });
});

describe("new documents and fields", () => {
  it("starts a document with every field that has a known empty value", () => {
    const doc = skeleton(FIELDS, 0);
    expect(doc).toMatchObject({
      status: "",
      customer: { name: "" },
      total: 0,
      paid: false,
      ip: null,
      created_at: "1970-01-01T00:00:00Z",
    });
    expect(doc).not.toHaveProperty("items");
  });

  it("builds the mapping of a new field, level by level", () => {
    expect(newField(FIELDS, " customer.phone ", "keyword")).toEqual({
      properties: { customer: { properties: { phone: { type: "keyword" } } } },
    });
    expect(newField(FIELDS, "title", "text")).toEqual({
      properties: {
        title: { type: "text", fields: { keyword: { type: "keyword", ignore_above: 256 } } },
      },
    });
    // A nested list has to be named as one.
    expect(newField(FIELDS, "items.qty", "integer")).toEqual({
      properties: { items: { type: "nested", properties: { qty: { type: "integer" } } } },
    });
  });

  it("says why a field cannot be added", () => {
    expect(newField(FIELDS, "status", "text")).toEqual({ problem: "exists", at: "status" });
    expect(newField(FIELDS, "customer", "text")).toEqual({ problem: "exists", at: "customer" });
    expect(newField(FIELDS, "a b", "text")).toEqual({ problem: "name", at: "a b" });
    expect(newField(FIELDS, "status.x", "text")).toEqual({ problem: "notObject", at: "status" });
  });
});
