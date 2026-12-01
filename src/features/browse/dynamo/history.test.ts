import { describe, expect, it } from "vitest";

import type { HistoryEntry } from "../../workspaces/types";
import { dynamoQueryPayloadOf, dynamoQueryText } from "./history";

const keys = { pk: "pk", sk: "sk" };

describe("dynamoQueryText", () => {
  it("writes the partition-key condition", () => {
    expect(dynamoQueryText("Orders", keys, { pk: "u#1" })).toBe('Query Orders WHERE pk = "u#1"');
  });

  it("names the index after the table", () => {
    expect(dynamoQueryText("Orders", { pk: "status" }, { pk: "paid", index: "byStatus" })).toBe(
      'Query Orders.byStatus WHERE status = "paid"',
    );
  });

  it("writes begins_with as the function", () => {
    expect(dynamoQueryText("Orders", keys, { pk: "u#1", sk: "2024", skOp: "begins_with" })).toBe(
      'Query Orders WHERE pk = "u#1" AND begins_with(sk, "2024")',
    );
  });

  it("writes between with both bounds", () => {
    expect(dynamoQueryText("Orders", keys, { pk: "u#1", sk: "a", sk2: "m", skOp: "between" })).toBe(
      'Query Orders WHERE pk = "u#1" AND sk BETWEEN "a" AND "m"',
    );
  });

  it("writes comparison operators as symbols", () => {
    expect(dynamoQueryText("T", keys, { pk: "p", sk: "5", skOp: "gte" })).toBe(
      'Query T WHERE pk = "p" AND sk >= "5"',
    );
  });

  it("leaves the sort key out when the table has none", () => {
    expect(dynamoQueryText("T", { pk: "id" }, { pk: "1", sk: "x", skOp: "eq" })).toBe(
      'Query T WHERE id = "1"',
    );
  });
});

describe("dynamoQueryPayloadOf", () => {
  const entry = (payload: unknown): HistoryEntry => ({
    text: "t",
    source: "dynamo-query",
    payload,
    ok: true,
    ranAt: 0,
  });

  it("reads a full payload", () => {
    const seed = { pk: "u#1", sk: "a", sk2: "m", skOp: "between", index: "byDate" };
    expect(dynamoQueryPayloadOf(entry({ table: "Orders", seed }))).toEqual({
      table: "Orders",
      seed,
    });
  });

  it("drops an unknown sort operator and empty strings", () => {
    expect(
      dynamoQueryPayloadOf(entry({ table: "T", seed: { pk: "p", sk: "", skOp: "like" } })),
    ).toEqual({ table: "T", seed: { pk: "p" } });
  });

  it("is null without a table or partition key", () => {
    expect(dynamoQueryPayloadOf(entry({ seed: { pk: "p" } }))).toBeNull();
    expect(dynamoQueryPayloadOf(entry({ table: "T", seed: {} }))).toBeNull();
    expect(dynamoQueryPayloadOf(entry(undefined))).toBeNull();
  });
});
