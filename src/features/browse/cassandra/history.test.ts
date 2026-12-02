import { describe, expect, it } from "vitest";

import type { HistoryEntry } from "../../workspaces/types";
import { cqlKeyspaceOf, isCqlWrite } from "./history";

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

describe("isCqlWrite", () => {
  it("is true for the statements that write data", () => {
    for (const cql of [
      "INSERT INTO t (id) VALUES (1)",
      "  update t SET a = 1 WHERE id = 1",
      "DELETE FROM t WHERE id = 1",
      "BEGIN BATCH INSERT INTO t (id) VALUES (1); APPLY BATCH",
      "begin unlogged batch insert into t (id) values (1); apply batch",
      "TRUNCATE t",
      "-- a note\nINSERT INTO t (id) VALUES (1)",
    ]) {
      expect(isCqlWrite(cql)).toBe(true);
    }
  });

  it("is false for reads, schema changes and shell commands", () => {
    for (const cql of ["SELECT * FROM t", "USE ks", "DESCRIBE TABLES", "CREATE TABLE t (id int)"]) {
      expect(isCqlWrite(cql)).toBe(false);
    }
  });
});
