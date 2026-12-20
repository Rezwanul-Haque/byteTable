import { describe, expect, it } from "vitest";

import { riskOf, risksIn } from "./riskyStatement";

describe("riskOf — UPDATE / DELETE without WHERE", () => {
  it("flags a bare UPDATE and a bare DELETE", () => {
    expect(riskOf("UPDATE users SET active = 0")).toBe("updateNoWhere");
    expect(riskOf("delete from users")).toBe("deleteNoWhere");
    expect(riskOf("DELETE users")).toBe("deleteNoWhere");
  });

  it("passes one that has its own WHERE", () => {
    expect(riskOf("UPDATE users SET active = 0 WHERE id = 7")).toBeNull();
    expect(riskOf("DELETE FROM users\nWHERE id = 7")).toBeNull();
    expect(riskOf("DELETE FROM t USING u WHERE t.id = u.id")).toBeNull();
    expect(riskOf("UPDATE t SET a = 1 FROM u WHERE t.id = u.id")).toBeNull();
    expect(riskOf("DELETE FROM t WHERE CURRENT OF cur")).toBeNull();
  });

  it("does not count a WHERE that belongs to a subquery", () => {
    expect(riskOf("UPDATE t SET x = (SELECT max(y) FROM u WHERE u.id = 1)")).toBe("updateNoWhere");
    expect(riskOf("DELETE FROM t RETURNING (SELECT 1 FROM u WHERE u.a = t.a)")).toBe(
      "deleteNoWhere",
    );
  });

  it("does not count a WHERE inside a string, comment or quoted identifier", () => {
    expect(riskOf("UPDATE t SET note = 'see WHERE clause'")).toBe("updateNoWhere");
    expect(riskOf("DELETE FROM t -- WHERE id = 1")).toBe("deleteNoWhere");
    expect(riskOf("DELETE FROM t /* WHERE id = 1 */")).toBe("deleteNoWhere");
    expect(riskOf('UPDATE t SET "where" = 1')).toBe("updateNoWhere");
    expect(riskOf("UPDATE t SET `where` = 1")).toBe("updateNoWhere");
    expect(riskOf("UPDATE t SET [where] = 1")).toBe("updateNoWhere");
    expect(riskOf("UPDATE t SET a = @where")).toBe("updateNoWhere");
  });

  it("looks past leading comments and dialect modifiers", () => {
    expect(riskOf("-- clean up\nDELETE FROM logs")).toBe("deleteNoWhere");
    expect(riskOf("/* x */ UPDATE t SET a = 1")).toBe("updateNoWhere");
    expect(riskOf("DELETE LOW_PRIORITY QUICK FROM t")).toBe("deleteNoWhere");
    expect(riskOf("DELETE TOP (10) FROM t")).toBe("deleteNoWhere");
    expect(riskOf("UPDATE ONLY t SET a = 1 LIMIT 5")).toBe("updateNoWhere");
  });

  it("ignores UPDATE / DELETE that is not the statement's verb", () => {
    expect(riskOf("SELECT * FROM t FOR UPDATE")).toBeNull();
    expect(riskOf("INSERT INTO t (a) VALUES (1) ON CONFLICT (a) DO UPDATE SET a = 2")).toBeNull();
    expect(riskOf("INSERT INTO t VALUES (1) ON DUPLICATE KEY UPDATE a = 2")).toBeNull();
    expect(riskOf("SELECT updated_at, deleted FROM t")).toBeNull();
    expect(riskOf("ALTER TABLE t DELETE WHERE id = 1")).toBeNull();
    expect(riskOf("CREATE TRIGGER trg AFTER DELETE ON t BEGIN SELECT 1; END")).toBeNull();
  });
});

describe("riskOf — CTEs and EXPLAIN", () => {
  it("checks the statement a CTE leads into", () => {
    expect(riskOf("WITH old AS (SELECT id FROM t WHERE a < 1) DELETE FROM t")).toBe(
      "deleteNoWhere",
    );
    expect(
      riskOf("WITH old AS (SELECT id FROM t) DELETE FROM t WHERE id IN (SELECT id FROM old)"),
    ).toBeNull();
    expect(riskOf("WITH x AS (SELECT 1) SELECT * FROM x")).toBeNull();
  });

  it("checks a data-modifying CTE body", () => {
    expect(riskOf("WITH gone AS (DELETE FROM t RETURNING *) SELECT * FROM gone")).toBe(
      "deleteNoWhere",
    );
    expect(
      riskOf("WITH gone AS (DELETE FROM t WHERE a = 1 RETURNING *) SELECT * FROM gone WHERE b = 2"),
    ).toBeNull();
    // The outer WHERE is not the CTE body's.
    expect(riskOf("WITH u AS (UPDATE t SET a = 1 RETURNING *) SELECT * FROM u WHERE a = 1")).toBe(
      "updateNoWhere",
    );
  });

  it("only flags EXPLAIN when it executes", () => {
    expect(riskOf("EXPLAIN DELETE FROM t")).toBeNull();
    expect(riskOf("EXPLAIN ANALYZE DELETE FROM t")).toBe("deleteNoWhere");
    expect(riskOf("EXPLAIN (ANALYZE, BUFFERS) UPDATE t SET a = 1")).toBe("updateNoWhere");
    expect(riskOf("EXPLAIN ANALYZE DELETE FROM t WHERE id = 1")).toBeNull();
    expect(riskOf("EXPLAIN ANALYZE WITH x AS (SELECT 1) DELETE FROM t")).toBe("deleteNoWhere");
    expect(riskOf("EXPLAIN ANALYZE SELECT * FROM t")).toBeNull();
  });
});

describe("riskOf — TRUNCATE and DROP", () => {
  it("flags every TRUNCATE", () => {
    expect(riskOf("TRUNCATE orders")).toBe("truncate");
    expect(riskOf("truncate table only orders restart identity")).toBe("truncate");
  });

  it("flags DROP of a table, database, schema or keyspace", () => {
    expect(riskOf("DROP TABLE IF EXISTS orders, items")).toBe("dropTable");
    expect(riskOf("DROP DATABASE shop")).toBe("dropDatabase");
    expect(riskOf("drop schema app cascade")).toBe("dropSchema");
    expect(riskOf("DROP KEYSPACE shop", "cql")).toBe("dropKeyspace");
  });

  it("leaves other drops and temporary tables alone", () => {
    expect(riskOf("DROP INDEX idx_orders")).toBeNull();
    expect(riskOf("DROP VIEW v")).toBeNull();
    expect(riskOf("DROP TEMPORARY TABLE scratch")).toBeNull();
    expect(riskOf("ALTER TABLE t DROP COLUMN c")).toBeNull();
  });
});

describe("riskOf — CQL", () => {
  it("leaves row writes to the server, which rejects them without a WHERE", () => {
    expect(riskOf("DELETE FROM shop.orders", "cql")).toBeNull();
    expect(riskOf("UPDATE shop.orders SET a = 1", "cql")).toBeNull();
  });

  it("still flags TRUNCATE and DROP", () => {
    expect(riskOf("TRUNCATE shop.orders", "cql")).toBe("truncate");
    expect(riskOf("DROP TABLE shop.orders", "cql")).toBe("dropTable");
  });
});

describe("riskOf — harmless input", () => {
  it("returns null for reads, inserts and blanks", () => {
    expect(riskOf("")).toBeNull();
    expect(riskOf("   -- nothing here")).toBeNull();
    expect(riskOf("SELECT * FROM t")).toBeNull();
    expect(riskOf("INSERT INTO t SELECT * FROM u")).toBeNull();
    expect(riskOf("CREATE TABLE t (id int)")).toBeNull();
  });
});

describe("risksIn", () => {
  it("returns the risky statements with their position in the run", () => {
    const statements = [
      "SELECT 1",
      "DELETE FROM t",
      "UPDATE t SET a = 1 WHERE id = 2",
      "TRUNCATE t",
    ];
    expect(risksIn(statements)).toEqual([
      { kind: "deleteNoWhere", sql: "DELETE FROM t", index: 1 },
      { kind: "truncate", sql: "TRUNCATE t", index: 3 },
    ]);
  });

  it("is empty when nothing is risky", () => {
    expect(risksIn(["SELECT 1", "INSERT INTO t VALUES (1)"])).toEqual([]);
  });
});
