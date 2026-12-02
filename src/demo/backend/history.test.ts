import initSqlJs from "sql.js";
import { beforeEach, describe, expect, it } from "vitest";

import type { ApplyOutcome, CheckView, Summary } from "../../features/change_history/api";
import { historyHandlers, resetHistory } from "./history";
import { openSqlite, resetSqlite, setSqliteLoader } from "./sqlite";
import { enrichByteshop } from "./sqliteSeed";
import { CONN_ID, HANDLE } from "./types";
import fixtureDataUrl from "../../../test-fixtures/byteshop.db?inline";

const fixture = Uint8Array.from(atob(fixtureDataUrl.split(",")[1] ?? ""), (c) => c.charCodeAt(0));

const call = <T>(cmd: string, args: Record<string, unknown> = {}): T =>
  historyHandlers[cmd]!({ handleId: HANDLE.sqlite, connectionId: CONN_ID.sqlite, ...args }) as T;

beforeEach(async () => {
  resetSqlite();
  resetHistory();
  const SQL = await initSqlJs();
  setSqliteLoader(async () => {
    const db = new SQL.Database(fixture);
    enrichByteshop(db);
    return db;
  });
  await openSqlite();
});

describe("demo change history", () => {
  it("seeds ByteShop and records there only", () => {
    expect(call<Summary[]>("history_list").length).toBeGreaterThanOrEqual(4);
    expect(call("history_recording")).toBe(true);
    expect(call("history_recording", { connectionId: CONN_ID.mysql })).toBe(false);
  });

  it("undoes the shipped orders, leaving alone the row changed since", () => {
    const e = call<Summary[]>("history_list").find((s) => s.sql.includes("shipped"))!;
    const view = call<CheckView>("history_check", { id: e.id });
    expect(view.verdicts.map((v) => v.state)).toEqual(["ok", "ok", "conflict"]);
    expect(view.statements).toHaveLength(2);
    const out = call<ApplyOutcome>("history_apply", {
      id: e.id,
      reviewed: view.verdicts.map((v) => v.state),
    });
    expect(out).toEqual({ applied: 2, skipped: 1, changed: false });
    const after = call<CheckView>("history_check", { id: e.id });
    expect(after.verdicts.map((v) => v.state)).toEqual(["done", "done", "conflict"]);
  });

  it("records a statement from a SQL tab and can undo it", () => {
    const rec = call<{ entries: string[] }>("history_record", {
      statements: ["UPDATE products SET price = 1 WHERE id = 1"],
      source: "statement",
      limits: { maxRows: 1000, keepDays: 30, keepEntries: 500 },
    });
    expect(rec.entries).toHaveLength(1);
    const view = call<CheckView>("history_check", { id: rec.entries[0] });
    expect(view.statements[0]).toMatch(/^UPDATE "products" SET "price" = /);
  });
});
