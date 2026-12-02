import initSqlJs from "sql.js";
import { describe, expect, it } from "vitest";

import fixtureDataUrl from "../../../test-fixtures/byteshop.db?inline";
import { enrichByteshop } from "./sqliteSeed";

const fixture = Uint8Array.from(atob(fixtureDataUrl.split(",")[1] ?? ""), (c) => c.charCodeAt(0));

async function enriched() {
  const SQL = await initSqlJs();
  const db = new SQL.Database(fixture);
  db.run("PRAGMA foreign_keys = ON");
  enrichByteshop(db);
  return db;
}

const one = (db: Awaited<ReturnType<typeof enriched>>, sql: string) =>
  db.exec(sql)[0]?.values[0]?.[0];

describe("enrichByteshop", () => {
  it("grows the fixture without touching its original rows", async () => {
    const db = await enriched();
    expect(one(db, "select count(*) from users")).toBe(64);
    expect(one(db, "select count(*) from orders")).toBe(400);
    expect(one(db, "select name from users where id = 1")).toBe("Ada Lovelace");
  });

  it("keeps every foreign key valid", async () => {
    const db = await enriched();
    expect(db.exec("pragma foreign_key_check")).toEqual([]);
  });

  it("is deterministic", async () => {
    const [a, b] = await Promise.all([enriched(), enriched()]);
    const sql = "select group_concat(total) from orders";
    expect(one(a, sql)).toBe(one(b, sql));
  });
});
