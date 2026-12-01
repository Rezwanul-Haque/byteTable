import { describe, expect, it } from "vitest";

import type { HistoryEntry } from "../../workspaces/types";
import { cqlKeyspaceOf } from "./history";

const entry = (payload: unknown): HistoryEntry => ({
  text: "SELECT * FROM t",
  source: "cql-tab",
  payload,
  ok: true,
  ranAt: 0,
});

describe("cqlKeyspaceOf", () => {
  it("reads the keyspace the statement ran in", () => {
    expect(cqlKeyspaceOf(entry({ keyspace: "shop" }))).toBe("shop");
  });

  it("is null when there is none", () => {
    expect(cqlKeyspaceOf(entry(undefined))).toBeNull();
    expect(cqlKeyspaceOf(entry({ keyspace: "" }))).toBeNull();
  });
});
