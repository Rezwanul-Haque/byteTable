import initSqlJs from "sql.js";
import { beforeAll, describe, expect, it } from "vitest";

import type { OpenResult } from "../../features/connections/api";
import { adhocSchema, analyze, parse, sniff, tableName } from "../../features/data_file/core";
import { DEMOS } from "../../features/data_file/demos";
import { buildLoadScript } from "../../features/data_file/sqlSession";
import type { QueryResult } from "../../shared/api/engine";
import { route, setLatency } from "./router";
import { setScratchFactory } from "./sqlite";

const openMemory = () =>
  route("connection_open", {
    params: { engine: "sqlite", path: ":memory:" },
  }) as Promise<OpenResult>;
const query = async (handleId: string, sql: string) =>
  ((await route("query_run", { handleId, sql })) as QueryResult).rows;

beforeAll(async () => {
  setLatency(() => 0);
  const SQL = await initSqlJs();
  setScratchFactory(async () => new SQL.Database());
});

describe("data files in the demo", () => {
  it.each(DEMOS.map((d) => [d.name, d] as const))("loads %s and queries it", async (name, demo) => {
    const { text } = demo;
    const parsed = parse(text, sniff(text));
    const { cols } = analyze(parsed);
    const schema = adhocSchema(tableName(name), cols, parsed.rows.length);
    const { handleId } = await openMemory();
    await route("execute_script_text", {
      handleId,
      schema: "main",
      sql: buildLoadScript(schema, cols, parsed.rows),
    });
    // The raw-WHERE filter maps rowids back onto file rows, so they must be 1…N.
    expect(
      await query(handleId, `SELECT count(*), min(rowid), max(rowid) FROM "${schema.name}"`),
    ).toEqual([[parsed.rows.length, 1, parsed.rows.length]]);
    await route("connection_close", { handleId });
  });

  it("gives each open its own database and frees it on close", async () => {
    const a = await openMemory();
    const b = await openMemory();
    expect(a.handleId).not.toBe(b.handleId);
    await route("execute_script_text", {
      handleId: a.handleId,
      schema: "main",
      sql: "CREATE TABLE t (x INTEGER);",
    });
    await expect(query(b.handleId, "SELECT * FROM t")).rejects.toMatchObject({ kind: "database" });
    await route("connection_close", { handleId: a.handleId });
    await expect(query(a.handleId, "SELECT 1")).rejects.toMatchObject({ kind: "notFound" });
    expect(await query(b.handleId, "SELECT 1")).toEqual([[1]]);
  });

  it("still refuses a database file of the visitor's own", async () => {
    await expect(
      route("connection_open", { params: { engine: "sqlite", path: "/tmp/mine.db" } }),
    ).rejects.toMatchObject({ kind: "unsupported" });
  });
});
