import initSqlJs from "sql.js";
import { beforeEach, describe, expect, it } from "vitest";

import type { Prepared, StreamEvent } from "../../features/assistant/api";
import { parseFixAnswer, parseIndexAnswer, parseSqlAnswer } from "../../features/assistant/logic";
import { DEFAULTS } from "../../features/settings/api";
import type { QueryResult } from "../../shared/api/engine";
import fixtureDataUrl from "../../../test-fixtures/byteshop.db?inline";
import {
  assistantHandlers,
  describeAi,
  hostOf,
  keyPattern,
  maskKey,
  resetAssistant,
  setAssistantPace,
} from "./assistant";
import { openSqlite, resetSqlite, setSqliteLoader, sqliteHandlers } from "./sqlite";
import { enrichByteshop } from "./sqliteSeed";
import { CONN_ID, HANDLE } from "./types";

const fixture = Uint8Array.from(atob(fixtureDataUrl.split(",")[1] ?? ""), (c) => c.charCodeAt(0));

const on = { ...DEFAULTS, aiEnabledFor: { [CONN_ID.sqlite]: true } };

async function ask(
  kind: string,
  fields: Record<string, unknown>,
  settings = on,
): Promise<{ prompt: Prepared; reply: string; events: StreamEvent[] }> {
  const prompt = (await assistantHandlers.assistant_prepare!({
    request: { handleId: HANDLE.sqlite, schema: "main", kind, scope: [], ...fields },
    settings,
  })) as Prepared;
  const events: StreamEvent[] = [];
  await assistantHandlers.assistant_send!({
    id: prompt.id,
    settings,
    onEvent: { onmessage: (e: StreamEvent) => events.push(e) },
  });
  const reply = events.map((e) => (e.event === "token" ? e.text : "")).join("");
  return { prompt, reply, events };
}

const run = (sql: string) =>
  sqliteHandlers.query_run!({ handleId: HANDLE.sqlite, sql }) as QueryResult;

beforeEach(async () => {
  resetSqlite();
  resetAssistant();
  setAssistantPace(0);
  const SQL = await initSqlJs();
  setSqliteLoader(async () => {
    const db = new SQL.Database(fixture);
    enrichByteshop(db);
    return db;
  });
  await openSqlite();
});

describe("demo assistant", () => {
  it("is off until switched on, and locks production until allowed", () => {
    expect(describeAi(DEFAULTS, false, CONN_ID.sqlite).state).toBe("off");
    expect(describeAi(on, false, CONN_ID.sqlite).state).toBe("on");
    const billing = { ...DEFAULTS, aiEnabledFor: { [CONN_ID.mysql]: true } };
    expect(describeAi(billing, true, CONN_ID.mysql).state).toBe("locked");
    expect(
      describeAi({ ...billing, aiAllowed: { [CONN_ID.mysql]: true } }, true, CONN_ID.mysql).state,
    ).toBe("on");
    expect(describeAi(on, true, CONN_ID.sqlite).rowsAllowed).toBe(false);
    expect(() =>
      assistantHandlers.assistant_prepare!({
        request: { handleId: HANDLE.sqlite, schema: "main", kind: "ask", request: "x" },
        settings: DEFAULTS,
      }),
    ).toThrow(/off for this workspace/);
  });

  it("ports the destination and masking rules", () => {
    expect(hostOf("http://localhost:11434")).toMatchObject({
      host: "localhost:11434",
      loopback: true,
      ok: true,
    });
    expect(hostOf("http://192.168.1.20:11434").loopback).toBe(false);
    expect(maskKey("sk-ant-api03-abcdefgh3f9a")).toBe("sk-ant-••••3f9a");
    expect(keyPattern("user:1042:session")).toBe("user:*:session");
  });

  it("builds a structure-only prompt and streams SQL that runs", async () => {
    const { prompt, reply, events } = await ask("ask", { request: "revenue by country" });
    expect(prompt.parts[0]).toEqual({ k: "sec", t: "[system]" });
    expect(prompt.text).toMatch(/\[schema\] main · 6 tables · metadata only/);
    expect(prompt.text).toMatch(/orders\(id integer pk, user_id integer -> users\.id/);
    expect(prompt.text).not.toMatch(/\[sample rows\]/);
    expect(events.at(-1)?.event).toBe("done");
    const a = parseSqlAnswer(reply);
    expect(a.assumptions.length).toBeGreaterThan(0);
    expect(run(a.sql!).rowCount).toBeGreaterThan(3);

    const follow = await ask("ask", { request: "only Germany", prevSql: a.sql });
    expect(follow.prompt.text).toMatch(
      /\[current draft\][\s\S]*\[change requested\]\nonly Germany/,
    );
    const b = parseSqlAnswer(follow.reply);
    expect(b.sql).toMatch(/u\.country = 'DE'/);
    const rows = run(b.sql!).rows;
    expect(rows.length).toBe(1);
    expect(rows[0]![0]).toBe("DE");
  });

  it("sends rows only when asked, and logs what was sent", async () => {
    const { prompt } = await ask("ask", { request: "how many pending orders", rowData: true });
    expect(prompt.rowTables).toEqual(["orders"]);
    expect(prompt.text).toMatch(/\[sample rows\] 5 per table/);
    const log = assistantHandlers.assistant_log_read!({ limit: 5 }) as { total: number };
    expect(log.total).toBe(1);
  });

  it("answers fix, index and plan questions", async () => {
    const failed =
      "-- o.state is wrong\nSELECT u.name, o.total\nFROM orders o\nJOIN users u ON u.id = o.user_id\nWHERE o.state = 'pending';";
    const fix = await ask("fix", { sql: failed, error: "no such column: o.state" });
    const f = parseFixAnswer(fix.reply, failed);
    expect(f.ok && f.lines).toEqual([
      { n: 5, old: "WHERE o.state = 'pending';", now: "WHERE o.status = 'pending';" },
    ]);
    if (f.ok) expect(run(f.sql).rowCount).toBeGreaterThan(0);

    const sql =
      "SELECT u.country, SUM(o.total) FROM orders o JOIN users u ON u.id = o.user_id WHERE o.status <> 'cancelled' GROUP BY u.country;";
    const plan = await ask("plan", { sql });
    expect(plan.reply).toMatch(/SCAN/);

    const idx = await ask("index", { sql });
    expect(idx.prompt.text).toMatch(/\[plan\] EXPLAIN/);
    const r = parseIndexAnswer(idx.reply, []);
    expect(r.outcome).toBe("ddl");
    if (r.outcome === "ddl") run(r.ddl);
  });

  it("refuses an unreachable endpoint without logging", async () => {
    const lm = { ...on, aiRuntime: "lmstudio" as const };
    const { events } = await ask("ask", { request: "count users" }, lm);
    expect(events).toEqual([expect.objectContaining({ event: "error", kind: "unreachable" })]);
    expect((assistantHandlers.assistant_log_read!({}) as { total: number }).total).toBe(0);
  });
});
