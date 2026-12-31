// Browser wiring for the SQLite backend: sql.js's wasm and the ByteShop
// fixture are fetched by URL (Vite emits both as hashed assets) the first time
// the ByteShop connection opens — not on page load.

import initSqlJs from "sql.js";
import wasmUrl from "sql.js/dist/sql-wasm.wasm?url";

import dbUrl from "../../test-fixtures/byteshop.db?url";
import { setMysqlFactory } from "./backend/mysql";
import { setScratchFactory, setSqliteLoader } from "./backend/sqlite";
import { enrichByteshop } from "./backend/sqliteSeed";

// One wasm instantiation shared by every SQL connection.
let sqlJs: ReturnType<typeof initSqlJs> | null = null;
const loadSqlJs = () => (sqlJs ??= initSqlJs({ locateFile: () => wasmUrl }));

export function installSqliteLoader(): void {
  setMysqlFactory(async () => new (await loadSqlJs()).Database());
  setScratchFactory(async () => new (await loadSqlJs()).Database());
  setSqliteLoader(async () => {
    const [SQL, bytes] = await Promise.all([
      loadSqlJs(),
      fetch(dbUrl).then((res) => {
        if (!res.ok) throw new Error(`Couldn't load the demo database (${res.status}).`);
        return res.arrayBuffer();
      }),
    ]);
    const db = new SQL.Database(new Uint8Array(bytes));
    db.run("PRAGMA foreign_keys = ON");
    enrichByteshop(db);
    return db;
  });
}
