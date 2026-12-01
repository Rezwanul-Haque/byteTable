import { describe, expect, it } from "vitest";

import { boardDialectFor, columnTypesFor, TYPE_VOCAB } from "./dialect";
import { promoteSketch } from "./infer";
import { TYPES } from "./model";

describe("columnTypesFor", () => {
  it("is exactly the SQL list on a SQL board", () => {
    expect(columnTypesFor("sql")).toBe(TYPES);
  });

  it("offers each engine its own types, without repeats", () => {
    for (const dialect of ["mongodb", "dynamodb", "cassandra", "redis", "typesense"] as const) {
      const types = columnTypesFor(dialect);
      expect(new Set(types).size).toBe(types.length);
      expect(types).toContain(TYPE_VOCAB[dialect].text);
      expect(types).not.toContain("timestamptz");
    }
  });
});

describe("promoteSketch in a NoSQL dialect", () => {
  const sketch = {
    title: "Menu item",
    lines: ["name", "price (per channel?)", "section -> Mains", "is it available now?", "added at"],
  };

  it("keeps SQL types by default", () => {
    const { columns } = promoteSketch(sketch, ["sections"]);
    expect(columns.map((c) => c.type)).toEqual([
      "bigint",
      "text",
      "numeric(10,2)",
      "bigint",
      "boolean",
      "timestamptz",
    ]);
  });

  it("uses the engine's types, same columns and keys", () => {
    const sql = promoteSketch(sketch, ["sections"]);
    const mongo = promoteSketch(sketch, ["sections"], TYPE_VOCAB.mongodb);
    expect(mongo.columns.map((c) => c.name)).toEqual(sql.columns.map((c) => c.name));
    expect(mongo.columns.map((c) => c.type)).toEqual([
      "ObjectId",
      "string",
      "Decimal128",
      "ObjectId",
      "bool",
      "Date",
    ]);
    expect(mongo.columns[0]?.pk).toBe(true);
    expect(mongo.columns[3]?.fk).toBe("sections");
  });
});

describe("boardDialectFor", () => {
  it("maps NoSQL engines to themselves and SQL engines to sql", () => {
    expect(boardDialectFor("cassandra")).toBe("cassandra");
    expect(boardDialectFor("sqlite")).toBe("sql");
  });
});
