import initSqlJs from "sql.js";
import { beforeAll, describe, expect, it } from "vitest";

import type {
  DbObjectDefinition,
  DbObjectInfo,
  QueryResult,
  RowsPage,
  TableInfo,
  TableMeta,
  UpdateResult,
} from "../../shared/api/engine";
import { buildBilling, openMysql, setMysqlFactory } from "./mysql";
import { sqliteHandlers } from "./sqlite";
import { HANDLE } from "./types";

function call<T>(cmd: string, args: Record<string, unknown>): T {
  const handler = sqliteHandlers[cmd];
  if (!handler) throw new Error(`no handler for ${cmd}`);
  return handler({ handleId: HANDLE.mysql, ...args }) as T;
}

beforeAll(async () => {
  const SQL = await initSqlJs();
  setMysqlFactory(async () => new SQL.Database());
});

describe("mysql demo connection", () => {
  it("opens as MySQL with a billing database", async () => {
    const open = await openMysql(false);
    expect(open.engineInfo).toEqual({ engine: "mysql", serverVersion: "MySQL 8.4.3" });
    expect(open.kind).toBe("sql");
    expect(open.schemas[0]).toMatchObject({ name: "billing", tableCount: 5 });
  });

  it("reports InnoDB tables with MySQL types and DDL", async () => {
    await openMysql(false);
    const tables = call<TableInfo[]>("connection_tables", { schema: "billing" });
    expect(tables.map((t) => t.name)).toEqual([
      "customers",
      "invoices",
      "payments",
      "plans",
      "subscriptions",
    ]);
    expect(tables[0]).toMatchObject({ engine: "InnoDB", collation: "utf8mb4_0900_ai_ci" });
    const meta = call<TableMeta>("table_meta", { schema: "billing", table: "invoices" });
    expect(meta.columns.find((c) => c.name === "id")).toMatchObject({
      dataType: "int",
      autoIncrement: true,
    });
    expect(meta.columns.find((c) => c.name === "amount")?.dataType).toBe("decimal(10,2)");
    expect(meta.ddl).toMatch(/^CREATE TABLE `invoices`/);
    expect(meta.ddl).toMatch(/ENGINE=InnoDB/);
    expect(meta.indexes.find((i) => i.primary)?.name).toBe("PRIMARY");
  });

  it("pages rows and quotes the edit toast with backticks", async () => {
    await openMysql(false);
    const page = call<RowsPage>("rows_fetch", {
      req: { schema: "billing", table: "customers", sort: null, offset: 0, limit: 10 },
    });
    expect(page.totalRows).toBe(84);
    const result = call<UpdateResult>("row_update", {
      req: {
        schema: "billing",
        table: "customers",
        column: "country",
        value: "IE",
        pk: [{ column: "id", value: 1 }],
      },
    });
    expect(result.statement).toBe(
      "UPDATE `billing`.`customers` SET `country` = 'IE' WHERE `id` = 1",
    );
  });

  it("speaks a little MySQL", async () => {
    await openMysql(false);
    const tables = call<QueryResult>("query_run", { sql: "SHOW TABLES;" });
    expect(tables.columns[0]?.name).toBe("Tables_in_billing");
    expect(tables.rowCount).toBe(5);
    const desc = call<QueryResult>("query_run", { sql: "describe plans" });
    expect(desc.rows[0]).toEqual(["id", "int", "NO", "PRI", null, "auto_increment"]);
    const fn = call<QueryResult>("query_run", {
      sql: "select CONCAT(code, '-', seats) as k, VERSION() as v from `plans` order by id limit 1",
    });
    expect(fn.rows[0]).toEqual(["starter-1", "8.4.3"]);
    const mrr = call<QueryResult>("query_run", { sql: "select * from mrr_by_plan" });
    expect(mrr.rowCount).toBeGreaterThan(0);
  });

  it("lists canned routines alongside the view and trigger", async () => {
    await openMysql(false);
    const fns = call<DbObjectInfo[]>("list_objects", { schema: "billing", kind: "function" });
    expect(fns.map((f) => f.name)).toEqual(["customer_ltv"]);
    const def = call<DbObjectDefinition>("object_definition", {
      schema: "billing",
      kind: "procedure",
      name: "close_period",
    });
    expect(def.ddl).toMatch(/CREATE DEFINER/);
    const views = call<DbObjectInfo[]>("list_objects", { schema: "billing", kind: "view" });
    expect(views.map((v) => v.name)).toEqual(["mrr_by_plan"]);
  });

  it("builds consistent data: every paid invoice has a successful payment", async () => {
    const SQL = await initSqlJs();
    const db = new SQL.Database();
    buildBilling(db);
    expect(db.exec("pragma billing.foreign_key_check")).toEqual([]);
    const orphan = db.exec(`select count(*) from billing.invoices i where i.status = 'paid'
      and not exists (select 1 from billing.payments p where p.invoice_id = i.id and p.succeeded = 1)`);
    expect(orphan[0]?.values[0]?.[0]).toBe(0);
  });
});
