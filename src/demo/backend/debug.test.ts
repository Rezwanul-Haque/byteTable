import { describe, expect, it } from "vitest";

import { plan } from "./debug";

const SQL = `SELECT u.country, COUNT(*) AS orders
FROM orders o
JOIN users u ON u.id = o.user_id
WHERE o.status <> 'cancelled' AND o.total > 10
GROUP BY u.country
ORDER BY orders DESC
LIMIT 5;`;

describe("debug plan", () => {
  it("cuts a SELECT into run-order steps", () => {
    const out = plan(SQL);
    if (out.kind !== "ready") throw new Error("not ready");
    expect(out.plan.steps.map((s) => s.key)).toEqual([
      "from",
      "join0",
      "where",
      "groupBy",
      "select",
      "orderBy",
      "limit",
    ]);
  });

  it("probes an equality join and splits AND-ed conditions", () => {
    const out = plan(SQL);
    if (out.kind !== "ready") throw new Error("not ready");
    const join = out.plan.steps[1]!.join!;
    expect(join.alias).toBe("u");
    expect(join.noneSql).toMatch(
      /WHERE NOT EXISTS \(SELECT 1 FROM users u WHERE u\.id = o\.user_id\)/,
    );
    expect(out.plan.steps[2]!.conds?.map((c) => c.text)).toEqual([
      "o.status <> 'cancelled'",
      "o.total > 10",
    ]);
  });

  it("explains what it can't step", () => {
    expect(plan("")).toEqual({ kind: "cannot", cannot: { reason: "empty" } });
    expect(plan("SELECT 1")).toEqual({ kind: "cannot", cannot: { reason: "noFrom" } });
    expect(plan("INSERT INTO t VALUES (1)")).toEqual({
      kind: "cannot",
      cannot: { reason: "notSelect" },
    });
    expect(plan("SELECT 1 FROM a; SELECT 2 FROM b").kind).toBe("cannot");
  });

  it("steps an UPDATE as a dry run with → previews", () => {
    const sql =
      "UPDATE invoices SET status = 'void' WHERE status = 'open' AND due_at < '2026-06-01';";
    const out = plan(sql);
    if (out.kind !== "ready") throw new Error(JSON.stringify(out));
    expect(out.plan.write).toEqual({
      kind: "update",
      table: "invoices",
      joined: false,
      preview: true,
    });
    expect(out.plan.steps.map((s) => s.key)).toEqual(["from", "where", "write"]);
    const write = out.plan.steps.at(-1)!;
    expect(write.kw).toBe("UPDATE");
    expect(write.sql).toMatch(/^SELECT invoices\.\*, 'void' AS "→ status"/);
    expect(write.sql).not.toMatch(/UPDATE/i);
    expect(write.notes).toEqual([{ kind: "dryRun" }]);
    // The WHERE step points back at the user's own WHERE text.
    const where = out.plan.steps[1]!;
    expect(sql.slice(where.range[0], where.range[1])).toMatch(/^WHERE status = 'open'/);
  });

  it("steps a DELETE as the SELECT of the rows it would remove", () => {
    const out = plan("DELETE FROM orders AS o WHERE o.status = 'cancelled'");
    if (out.kind !== "ready") throw new Error(JSON.stringify(out));
    expect(out.plan.write).toEqual({
      kind: "delete",
      table: "orders",
      joined: false,
      preview: false,
    });
    const write = out.plan.steps.at(-1)!;
    expect(write.kw).toBe("DELETE");
    expect(write.sql).toMatch(/^SELECT o\.\*\nFROM orders AS o\nWHERE o\.status = 'cancelled'/);
  });

  it("refuses an unreadable write", () => {
    expect(plan("UPDATE SET a = 1")).toEqual({
      kind: "cannot",
      cannot: { reason: "unreadableWrite" },
    });
    expect(plan("DELETE a, b FROM a JOIN b ON a.id = b.id").kind).toBe("cannot");
  });
});
