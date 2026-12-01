import { describe, expect, it } from "vitest";

import type { SavedQuery } from "./api";
import { selectQueriesForConnection } from "./state";

const q = (id: string, extra: Partial<SavedQuery> = {}): SavedQuery => ({
  id,
  name: id,
  sql: "x",
  savedAt: 0,
  ...extra,
});

describe("selectQueriesForConnection", () => {
  const all = [
    q("sql-global"),
    q("sql-here", { connectionId: "c1" }),
    q("sql-elsewhere", { connectionId: "c2" }),
    q("redis-global", { lang: "redis" }),
    q("redis-here", { lang: "redis", connectionId: "c1" }),
    q("cql-global", { lang: "cql" }),
  ];
  const ids = (list: SavedQuery[]) => list.map((x) => x.id);

  it("lists SQL by default, as every caller before NoSQL expects", () => {
    expect(ids(selectQueriesForConnection(all, "c1"))).toEqual(["sql-global", "sql-here"]);
  });

  it("lists only the workspace's own language, global or attached", () => {
    expect(ids(selectQueriesForConnection(all, "c1", "redis"))).toEqual([
      "redis-global",
      "redis-here",
    ]);
    expect(ids(selectQueriesForConnection(all, "c2", "redis"))).toEqual(["redis-global"]);
    expect(ids(selectQueriesForConnection(all, "c2", "cql"))).toEqual(["cql-global"]);
  });

  it("never shows a SQL query in a NoSQL workspace, nor the reverse", () => {
    expect(ids(selectQueriesForConnection(all, "c1", "mongodb"))).toEqual([]);
    expect(ids(selectQueriesForConnection(all, "c1", "sql"))).not.toContain("redis-global");
  });
});
