import initSqlJs from "sql.js";
import { beforeEach, describe, expect, it } from "vitest";

import type {
  ColumnStats,
  QueryResult,
  RowsPage,
  StatementOutcome,
  TableInfo,
  TableMeta,
  UpdateResult,
} from "../../shared/api/engine";
import { openSqlite, resetSqlite, setSqliteLoader, sqliteHandlers } from "./sqlite";
import { HANDLE } from "./types";
import fixtureDataUrl from "../../../test-fixtures/byteshop.db?inline";

// `?inline` makes Vite hand the fixture over as a base64 data URL, so the test
// needs no Node file APIs (the app's tsconfig has no Node types).
const fixture = Uint8Array.from(atob(fixtureDataUrl.split(",")[1] ?? ""), (c) => c.charCodeAt(0));

function call<T>(cmd: string, args: Record<string, unknown>): T {
  const handler = sqliteHandlers[cmd];
  if (!handler) throw new Error(`no handler for ${cmd}`);
  return handler({ handleId: HANDLE.sqlite, ...args }) as T;
}

beforeEach(async () => {
  resetSqlite();
  const SQL = await initSqlJs();
  setSqliteLoader(async () => new SQL.Database(fixture));
  await openSqlite();
});

describe("sqlite demo backend", () => {
  it("lists the fixture tables with row counts", () => {
    const tables = call<TableInfo[]>("connection_tables", { schema: "main" });
    expect(tables.map((t) => t.name)).toEqual(
      expect.arrayContaining([
        "accounts",
        "documents",
        "order_items",
        "orders",
        "products",
        "users",
      ]),
    );
    expect(tables.find((t) => t.name === "users")?.approxRowCount).toBeGreaterThan(0);
  });

  it("describes a table like the Rust adapter", () => {
    const meta = call<TableMeta>("table_meta", { schema: "main", table: "users" });
    const id = meta.columns.find((c) => c.name === "id");
    expect(id).toMatchObject({ pk: true, dataType: "INTEGER", autoIncrement: true });
    expect(meta.indexes.some((i) => i.primary)).toBe(true);
    expect(meta.referencedBy.some((r) => r.table === "orders")).toBe(true);
    expect(meta.ddl).toMatch(/CREATE TABLE/i);
  });

  it("pages, sorts and filters rows with an exact count", () => {
    const page = call<RowsPage>("rows_fetch", {
      req: {
        schema: "main",
        table: "users",
        sort: { column: "id", direction: "desc" },
        filter: {
          mode: "conditions",
          combinator: "and",
          items: [{ column: "email", op: "endsWith", value: "@byteshop.io" }],
        },
        offset: 0,
        limit: 2,
      },
    });
    expect(page.rows).toHaveLength(2);
    expect(page.totalRows).toBeGreaterThanOrEqual(2);
    expect(Number(page.rows[0]?.[0])).toBeGreaterThan(Number(page.rows[1]?.[0]));
    expect(page.columns[0]).toEqual({ name: "id", typeHint: "INTEGER" });
  });

  it("treats LIKE metacharacters in filter values literally", () => {
    const page = call<RowsPage>("rows_fetch", {
      req: {
        schema: "main",
        table: "users",
        sort: null,
        filter: {
          mode: "conditions",
          combinator: "and",
          items: [{ column: "name", op: "contains", value: "%" }],
        },
        offset: 0,
        limit: 50,
      },
    });
    expect(page.totalRows).toBe(0);
  });

  it("updates one cell by full primary key and reports the statement", () => {
    const result = call<UpdateResult>("row_update", {
      req: {
        schema: "main",
        table: "users",
        column: "name",
        value: "Ada K. Lovelace",
        pk: [{ column: "id", value: 1 }],
      },
    });
    expect(result).toEqual({
      affected: 1,
      statement: `UPDATE "main"."users" SET "name" = 'Ada K. Lovelace' WHERE "id" = 1`,
    });
    const q = call<QueryResult>("query_run", { sql: "select name from users where id = 1" });
    expect(q.rows[0]?.[0]).toBe("Ada K. Lovelace");
  });

  it("refuses an update that doesn't name the primary key", () => {
    expect(() =>
      call("row_update", {
        req: {
          schema: "main",
          table: "users",
          column: "name",
          value: "x",
          pk: [{ column: "email", value: "ada@byteshop.io" }],
        },
      }),
    ).toThrow(/primary key/);
  });

  it("runs a save-bar script atomically", () => {
    const ok = call<{ statements: number }>("execute_script_text", {
      schema: "main",
      sql: `UPDATE users SET country = 'IE' WHERE id = 1;\nUPDATE users SET country = 'IE' WHERE id = 2;`,
    });
    expect(ok.statements).toBe(2);
    expect(() =>
      call("execute_script_text", {
        schema: "main",
        sql: "UPDATE users SET country = 'FR' WHERE id = 1; UPDATE nope SET x = 1;",
      }),
    ).toThrow(expect.objectContaining({ kind: "database" }));
    const q = call<QueryResult>("query_run", { sql: "select country from users where id = 1" });
    expect(q.rows[0]?.[0]).toBe("IE");
  });

  it("runs ad-hoc SQL and reports errors as database errors", () => {
    const q = call<QueryResult>("query_run", { sql: "select count(*) as n from orders" });
    expect(q.columns[0]?.name).toBe("n");
    expect(q.rowCount).toBe(1);
    expect(() => call("query_run", { sql: "select * from nope" })).toThrow(
      expect.objectContaining({ kind: "database" }),
    );
  });

  it("truncates results at the row limit", () => {
    const q = call<QueryResult>("query_run", {
      sql: "select * from users",
      options: { rowLimit: 1 },
    });
    expect(q.rowCount).toBe(1);
    expect(q.truncated).toBe(true);
  });

  it("keeps going after a failing statement in a batch", () => {
    const out = call<StatementOutcome[]>("query_run_batch", {
      statements: ["select 1", "select * from nope", "select 2"],
    });
    expect(out.map((o) => o.error === null)).toEqual([true, false, true]);
  });

  it("computes column stats over the filtered set", () => {
    const stats = call<ColumnStats>("column_stats", {
      req: { schema: "main", table: "users", column: "country" },
    });
    expect(stats.total).toBeGreaterThan(0);
    expect(stats.top.length).toBeGreaterThan(0);
    expect(stats.numeric).toBe(false);
  });

  it("rejects a foreign handle", () => {
    expect(() => sqliteHandlers.connection_tables?.({ handleId: "nope", schema: "main" })).toThrow(
      expect.objectContaining({ kind: "notFound" }),
    );
  });
});
