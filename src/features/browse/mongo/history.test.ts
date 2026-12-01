import { describe, expect, it } from "vitest";

import type { HistoryEntry } from "../../workspaces/types";
import { pipelineHistoryText, pipelinePayloadOf } from "./history";

const entry = (payload: unknown): HistoryEntry => ({
  text: "t",
  source: "mongo-pipeline",
  payload,
  ok: true,
  ranAt: 0,
});

describe("pipelineHistoryText", () => {
  it("writes the run as the mongosh call", () => {
    expect(pipelineHistoryText("orders", [{ $match: { status: "paid" } }, { $limit: 5 }])).toBe(
      'db.orders.aggregate([{"$match":{"status":"paid"}},{"$limit":5}])',
    );
  });
});

describe("pipelinePayloadOf", () => {
  it("reads a well-formed payload", () => {
    const stages = [{ op: "$match", body: "{ a: 1 }" }];
    expect(pipelinePayloadOf(entry({ db: "shop", coll: "orders", stages }))).toEqual({
      db: "shop",
      coll: "orders",
      stages,
    });
  });

  it("is null without a payload (dropped for size)", () => {
    expect(pipelinePayloadOf(entry(undefined))).toBeNull();
  });

  it("is null when a field has the wrong type", () => {
    expect(pipelinePayloadOf(entry({ db: "shop", coll: 3, stages: [] }))).toBeNull();
  });

  it("skips stages that are not { op, body } strings", () => {
    const p = pipelinePayloadOf(
      entry({ db: "d", coll: "c", stages: [{ op: "$sort", body: "{}" }, { op: 1 }, null] }),
    );
    expect(p?.stages).toEqual([{ op: "$sort", body: "{}" }]);
  });
});
