import { describe, expect, it } from "vitest";

import {
  cellLangFor,
  classifyCql,
  classifyPartiql,
  cqlMessage,
  cqlTable,
  partiqlTable,
  toCellValue,
  verbOf,
  partiqlKeySchemaFor,
  partiqlKeysOf,
  type PartiqlKeys,
} from "./nosqlCells";
import type { TableDescriptor } from "../browse/dynamo/api";
import { attributeUnion, orderAttributes } from "../browse/dynamo/helpers";

describe("cellLangFor", () => {
  it("gives Cassandra CQL, DynamoDB PartiQL, and SQL engines SQL", () => {
    expect(cellLangFor("cassandra")).toBe("cql");
    expect(cellLangFor("dynamodb")).toBe("partiql");
    expect(cellLangFor("postgres")).toBe("sql");
  });
});

describe("classifyCql", () => {
  it("reads SELECT and DESCRIBE", () => {
    expect(classifyCql("SELECT * FROM users LIMIT 5")).toBe("read");
    expect(classifyCql("  describe tables;")).toBe("read");
    expect(classifyCql("DESC KEYSPACES")).toBe("read");
  });

  it("treats every change as a write, batches included", () => {
    expect(classifyCql("INSERT INTO users (id) VALUES (1)")).toBe("write");
    expect(classifyCql("BEGIN BATCH UPDATE a SET x = 1 WHERE id = 1; APPLY BATCH")).toBe("write");
    expect(classifyCql("TRUNCATE users")).toBe("write");
    expect(classifyCql("DROP TABLE users")).toBe("write");
  });

  it("refuses USE: cells run in the notebook's keyspace", () => {
    expect(classifyCql("USE shop")).toBe("refused");
  });

  it("is not fooled by a comment in front", () => {
    expect(classifyCql("-- select\nDELETE FROM users WHERE id = 1")).toBe("write");
    expect(classifyCql("/* delete */ SELECT * FROM users")).toBe("read");
  });

  it("calls anything unknown a write, so Run all skips it", () => {
    expect(classifyCql("FROBNICATE")).toBe("write");
  });
});

describe("classifyPartiql", () => {
  const keys: Record<string, PartiqlKeys> = {
    Orders: { pk: "pk", indexes: { byStatus: "status" } },
  };

  it("reads a SELECT that pins the partition key", () => {
    expect(classifyPartiql(`SELECT * FROM "Orders" WHERE pk = 'u#1'`, keys)).toBe("read");
    expect(classifyPartiql(`SELECT * FROM Orders WHERE "pk" IN ['a', 'b']`, keys)).toBe("read");
    expect(
      classifyPartiql(`SELECT * FROM "Orders" WHERE pk = 'u#1' AND begins_with(sk, '2024')`, keys),
    ).toBe("read");
  });

  it("calls a SELECT with no WHERE a scan, known table or not", () => {
    expect(classifyPartiql(`SELECT * FROM "Orders"`, keys)).toBe("scan");
    expect(classifyPartiql(`SELECT * FROM "Unknown"`, keys)).toBe("scan");
  });

  it("calls a filter that misses the partition key a scan", () => {
    expect(classifyPartiql(`SELECT * FROM "Orders" WHERE total > 100`, keys)).toBe("scan");
    // `pk` only inside a string literal pins nothing.
    expect(classifyPartiql(`SELECT * FROM "Orders" WHERE note = 'pk = 1'`, keys)).toBe("scan");
    // A range on the key is not a key lookup.
    expect(classifyPartiql(`SELECT * FROM "Orders" WHERE pk >= 'a'`, keys)).toBe("scan");
  });

  it("calls an OR a scan", () => {
    expect(classifyPartiql(`SELECT * FROM "Orders" WHERE pk = 'a' OR total > 1`, keys)).toBe(
      "scan",
    );
  });

  it("checks an index read against the INDEX's partition key", () => {
    expect(classifyPartiql(`SELECT * FROM "Orders"."byStatus" WHERE status = 'paid'`, keys)).toBe(
      "read",
    );
    expect(classifyPartiql(`SELECT * FROM "Orders"."byStatus" WHERE pk = 'a'`, keys)).toBe("scan");
  });

  it("gives an unknown table's WHERE the benefit of the doubt", () => {
    expect(classifyPartiql(`SELECT * FROM "Other" WHERE id = 1`, keys)).toBe("read");
  });

  it("treats INSERT / UPDATE / DELETE as writes", () => {
    expect(classifyPartiql(`INSERT INTO "Orders" VALUE {'pk': 'a'}`, keys)).toBe("write");
    expect(classifyPartiql(`UPDATE "Orders" SET total = 1 WHERE pk = 'a'`, keys)).toBe("write");
    expect(classifyPartiql(`DELETE FROM "Orders" WHERE pk = 'a'`, keys)).toBe("write");
  });
});

describe("results as tables", () => {
  it("turns CQL rows into the grid, nested values as JSON", () => {
    const table = cqlTable({
      kind: "rows",
      columns: [
        { name: "id", type: "int", kind: "partition_key" },
        { name: "tags", type: "set<text>", kind: "regular" },
      ],
      rows: [{ id: 1, tags: ["a", "b"] }],
      returned: 1,
      ms: 2,
      warnings: [],
    });
    expect(table).toEqual({ columns: ["id", "tags"], rows: [[1, '["a","b"]']], rowCount: 1 });
  });

  it("shows DESCRIBE text and lists as one column", () => {
    expect(cqlTable({ kind: "ddl", text: "CREATE TABLE t" })?.rows).toEqual([["CREATE TABLE t"]]);
    expect(cqlTable({ kind: "list", items: ["a", "b"] })?.rowCount).toBe(2);
  });

  it("has no table for a write's acknowledgement, only its message", () => {
    const ok = { kind: "ok", message: "Applied" } as const;
    expect(cqlTable(ok)).toBeNull();
    expect(cqlMessage(ok)).toBe("Applied");
  });

  it("collects every attribute of schemaless PartiQL items, A–Z without keys", () => {
    const table = partiqlTable({
      columns: ["pk"],
      items: [
        { pk: "a", total: 3 },
        { pk: "b", meta: { x: 1 } },
      ],
      count: 2,
      op: "SELECT",
      nextToken: "tok",
    });
    expect(table.columns).toEqual(["meta", "pk", "total"]);
    expect(table.rows).toEqual([
      [null, "a", 3],
      ['{"x":1}', "b", null],
    ]);
    expect(table.truncated).toBe(true);
  });

  it("leads with the partition and sort key, like the DynamoDB grid", () => {
    const table = partiqlTable(
      {
        columns: ["status", "orderId", "SK", "userId", "PK", "entity"],
        items: [
          {
            status: "PENDING",
            orderId: "O-1",
            SK: "ORDER#O-1",
            userId: "U-1",
            PK: "USER#U-1",
            entity: "ORDER",
          },
        ],
        count: 1,
        op: "SELECT",
      },
      { pk: "PK", sk: "SK" },
    );
    expect(table.columns).toEqual(["PK", "SK", "entity", "orderId", "status", "userId"]);
    expect(table.rows[0]).toEqual(["USER#U-1", "ORDER#O-1", "ORDER", "O-1", "PENDING", "U-1"]);
  });

  it("keeps scalars and nulls as they are", () => {
    expect(toCellValue(undefined)).toBeNull();
    expect(toCellValue(false)).toBe(false);
  });

  it("names the verb for the confirmation", () => {
    expect(verbOf("  update x set a = 1")).toBe("UPDATE");
  });
});

describe("partiqlKeySchemaFor", () => {
  const keys: Record<string, PartiqlKeys> = {
    ShopApp: { pk: "PK", sk: "SK", indexes: { GSI1: "GSI1PK" } },
  };

  it("finds the FROM table's keys, quoted or not", () => {
    expect(partiqlKeySchemaFor(`SELECT * FROM "ShopApp" WHERE PK = 'a'`, keys)).toEqual({
      pk: "PK",
      sk: "SK",
    });
    expect(partiqlKeySchemaFor("SELECT * FROM ShopApp", keys)?.pk).toBe("PK");
  });

  it("uses the table's own keys when reading through an index", () => {
    expect(partiqlKeySchemaFor(`SELECT * FROM "ShopApp"."GSI1" WHERE GSI1PK = 'x'`, keys)).toEqual({
      pk: "PK",
      sk: "SK",
    });
  });

  it("is null for a table it does not know", () => {
    expect(partiqlKeySchemaFor(`SELECT * FROM "Other"`, keys)).toBeNull();
  });
});

describe("partiqlKeysOf", () => {
  it("reads each table's partition and sort key and its indexes' partition keys", () => {
    const keys = partiqlKeysOf([
      {
        name: "ShopApp",
        keySchema: { pk: "PK", sk: "SK" },
        gsis: [{ name: "GSI1", pk: "GSI1PK", sk: "GSI1SK", projection: "ALL" }],
        lsis: [],
      } as unknown as TableDescriptor,
    ]);
    expect(keys.ShopApp).toEqual({ pk: "PK", sk: "SK", indexes: { GSI1: "GSI1PK" } });
  });
});

describe("column order matches the DynamoDB query tab", () => {
  it("is the grid's own order: PK, SK, then the rest — GSI keys before lower-case names", () => {
    const item = {
      status: "PENDING",
      orderId: "O-1",
      entity: "ORDER",
      PK: "USER#U-1",
      GSI1SK: "2026",
      SK: "ORDER#O-1",
      GSI1PK: "ORDER#PENDING",
    };
    const keySchema = { pk: "PK", sk: "SK" };
    const grid = orderAttributes(attributeUnion([item]), keySchema);
    const nb = partiqlTable(
      { columns: Object.keys(item), items: [item], count: 1, op: "SELECT" },
      keySchema,
    ).columns;
    expect(nb).toEqual(grid);
    expect(nb).toEqual(["PK", "SK", "GSI1PK", "GSI1SK", "entity", "orderId", "status"]);
  });
});
