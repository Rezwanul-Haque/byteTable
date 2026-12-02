// The demo's MySQL connection ("Billing"): a small SaaS billing database.
//
// It runs on the same sql.js engine as the SQLite demo, so the shared SQL
// handlers in `sqlite.ts` serve it; what makes it read as MySQL is here:
// - the data lives in an attached `billing` schema (a MySQL database), so
//   renderer-generated `billing`.`table` SQL resolves;
// - columns are declared with MySQL type names (SQLite keeps them verbatim);
// - a handful of MySQL functions are registered (NOW, CONCAT, VERSION, …);
// - `SHOW TABLES` / `SHOW DATABASES` / `DESCRIBE t` are answered;
// - stored routines are canned for the Objects panel.

import type { Database, SqlValue } from "sql.js";

import type { OpenResult } from "../../features/connections/api";
import type { QueryResult } from "../../shared/api/engine";
import { rng } from "./prng";
import { getSqlConn, registerSqlConn, type CannedRoutine } from "./sqlite";
import { fail, HANDLE } from "./types";

export const MYSQL_SCHEMA = "billing";
export const MYSQL_VERSION = "8.4.3";

type Factory = () => Promise<Database>;

let factory: Factory | null = null;
let opening: Promise<void> | null = null;

/** How to get an empty sql.js database (the browser and tests differ). */
export function setMysqlFactory(next: Factory): void {
  factory = next;
}

export function resetMysql(): void {
  getSqlConn(HANDLE.mysql)?.db.close();
  // Re-registering on next open replaces the closed connection.
  opening = null;
}

export async function openMysql(readOnly: boolean): Promise<OpenResult> {
  const existing = getSqlConn(HANDLE.mysql);
  if (!existing || isClosed(existing.db)) {
    if (!factory) fail("io", "The demo database loader is not configured.");
    const make = factory;
    opening ??= make().then((db) => {
      buildBilling(db);
      registerSqlConn(HANDLE.mysql, {
        db,
        schema: MYSQL_SCHEMA,
        dialect: "mysql",
        version: `MySQL ${MYSQL_VERSION}`,
        routines: ROUTINES,
        shim: mysqlShim,
      });
    });
    try {
      await opening;
    } finally {
      opening = null;
    }
  }
  const db = getSqlConn(HANDLE.mysql)!.db;
  const count = db.exec(
    `select count(*) from ${MYSQL_SCHEMA}.sqlite_master where type = 'table'`,
  )[0]?.values[0]?.[0];
  return {
    handleId: HANDLE.mysql,
    engineInfo: { engine: "mysql", serverVersion: `MySQL ${MYSQL_VERSION}` },
    kind: "sql",
    schemas: [
      {
        name: MYSQL_SCHEMA,
        tableCount: typeof count === "number" ? count : null,
        isSystem: false,
      },
    ],
    readOnly,
  };
}

function isClosed(db: Database): boolean {
  try {
    db.exec("select 1");
    return false;
  } catch {
    return true;
  }
}

// ---------------------------------------------------------------------------
// MySQL-flavoured queries: SHOW / DESCRIBE answered from the catalog.
// ---------------------------------------------------------------------------

function result(names: string[], rows: SqlValue[][]): QueryResult {
  return {
    columns: names.map((name) => ({ name, typeHint: "VARCHAR" })),
    rows: rows.map((r) => r.map((v) => (v instanceof Uint8Array ? null : v))),
    rowCount: rows.length,
    truncated: false,
    elapsedMs: 0,
  };
}

/**
 * Answer the MySQL statements SQLite has no syntax for, or `null` to let the
 * statement run as-is. Only plain forms are covered; anything fancier runs and
 * fails with SQLite's own error, which still reads sensibly.
 */
export function mysqlShim(db: Database, sql: string): QueryResult | null {
  const text = sql.trim().replace(/;$/, "").trim();
  if (/^show\s+databases$/i.test(text)) {
    return result(
      ["Database"],
      [["billing"], ["information_schema"], ["mysql"], ["performance_schema"], ["sys"]],
    );
  }
  if (/^show\s+(full\s+)?tables$/i.test(text)) {
    const rows = db.exec(
      `select name from ${MYSQL_SCHEMA}.sqlite_master where type = 'table' order by name`,
    )[0]?.values;
    return result([`Tables_in_${MYSQL_SCHEMA}`], rows ?? []);
  }
  const describe = /^(?:describe|desc|show\s+columns\s+from)\s+`?(\w+)`?$/i.exec(text);
  if (describe) {
    const table = describe[1]!;
    const cols = db.exec(`pragma ${MYSQL_SCHEMA}.table_info(\`${table}\`)`)[0]?.values;
    if (!cols?.length) fail("database", `Table '${MYSQL_SCHEMA}.${table}' doesn't exist`);
    return result(
      ["Field", "Type", "Null", "Key", "Default", "Extra"],
      cols.map((c) => {
        const pk = Number(c[5]) > 0;
        const type = String(c[2]).toUpperCase() === "INTEGER" ? "int" : String(c[2]);
        return [
          String(c[1]),
          type,
          c[3] === 1 || pk ? "NO" : "YES",
          pk ? "PRI" : "",
          c[4] ?? null,
          pk && type === "int" ? "auto_increment" : "",
        ];
      }),
    );
  }
  return null;
}

/** Register the MySQL functions people reach for first. */
function registerFunctions(db: Database): void {
  const now = () => new Date().toISOString().slice(0, 19).replace("T", " ");
  db.create_function("NOW", now);
  db.create_function("CURRENT_TIMESTAMP", now);
  db.create_function("CURDATE", () => now().slice(0, 10));
  db.create_function("VERSION", () => MYSQL_VERSION);
  db.create_function("DATABASE", () => MYSQL_SCHEMA);
  db.create_function("YEAR", (d: SqlValue) =>
    typeof d === "string" ? Number(d.slice(0, 4)) : null,
  );
  db.create_function("MONTH", (d: SqlValue) =>
    typeof d === "string" ? Number(d.slice(5, 7)) : null,
  );
  db.create_function("DAY", (d: SqlValue) =>
    typeof d === "string" ? Number(d.slice(8, 10)) : null,
  );
  // CONCAT is variadic; sql.js registers one arity per function `length`.
  for (let n = 1; n <= 8; n++) {
    const fn = (...args: SqlValue[]) =>
      args.some((a) => a === null) ? null : args.map((a) => String(a)).join("");
    Object.defineProperty(fn, "length", { value: n });
    db.create_function("CONCAT", fn);
  }
}

// ---------------------------------------------------------------------------
// Schema + deterministic data.
// ---------------------------------------------------------------------------

const DDL = `
CREATE TABLE billing.plans (
  id INTEGER PRIMARY KEY,
  code varchar(32) NOT NULL UNIQUE,
  name varchar(64) NOT NULL,
  monthly_price decimal(10,2) NOT NULL,
  seats int NOT NULL DEFAULT 1,
  is_public tinyint(1) NOT NULL DEFAULT 1
);
CREATE TABLE billing.customers (
  id INTEGER PRIMARY KEY,
  company varchar(120) NOT NULL,
  email varchar(190) NOT NULL UNIQUE,
  country char(2),
  vat_id varchar(32),
  created_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE billing.subscriptions (
  id INTEGER PRIMARY KEY,
  customer_id int NOT NULL REFERENCES customers(id),
  plan_id int NOT NULL REFERENCES plans(id),
  status varchar(16) NOT NULL DEFAULT 'trialing'
    CHECK (status IN ('trialing','active','past_due','canceled')),
  seats int NOT NULL DEFAULT 1,
  started_at datetime NOT NULL,
  canceled_at datetime
);
CREATE INDEX billing.idx_subscriptions_customer ON subscriptions(customer_id);
CREATE TABLE billing.invoices (
  id INTEGER PRIMARY KEY,
  subscription_id int NOT NULL REFERENCES subscriptions(id),
  number varchar(24) NOT NULL UNIQUE,
  amount decimal(10,2) NOT NULL,
  currency char(3) NOT NULL DEFAULT 'USD',
  status varchar(16) NOT NULL CHECK (status IN ('draft','open','paid','void','uncollectible')),
  issued_at datetime NOT NULL,
  due_at datetime NOT NULL,
  meta json
);
CREATE INDEX billing.idx_invoices_subscription ON invoices(subscription_id);
CREATE TABLE billing.payments (
  id INTEGER PRIMARY KEY,
  invoice_id int NOT NULL REFERENCES invoices(id),
  amount decimal(10,2) NOT NULL,
  method varchar(16) NOT NULL,
  succeeded tinyint(1) NOT NULL DEFAULT 1,
  paid_at datetime NOT NULL
);
CREATE INDEX billing.idx_payments_invoice ON payments(invoice_id);
CREATE VIEW billing.mrr_by_plan AS
  SELECT p.code AS plan, COUNT(s.id) AS subscriptions,
         ROUND(SUM(p.monthly_price * s.seats), 2) AS mrr
  FROM subscriptions s JOIN plans p ON p.id = s.plan_id
  WHERE s.status IN ('active','past_due')
  GROUP BY p.code ORDER BY mrr DESC;
CREATE TRIGGER billing.invoices_paid AFTER INSERT ON payments
  WHEN NEW.succeeded = 1
  BEGIN UPDATE invoices SET status = 'paid' WHERE id = NEW.invoice_id; END;
`;

const PLANS: [string, string, number, number][] = [
  ["starter", "Starter", 9, 1],
  ["team", "Team", 29, 5],
  ["business", "Business", 99, 20],
  ["enterprise", "Enterprise", 499, 100],
];

const COMPANY_A = [
  "Acme",
  "Northwind",
  "Globex",
  "Initech",
  "Umbrella",
  "Hooli",
  "Vandelay",
  "Stark",
  "Wayne",
  "Tyrell",
  "Soylent",
  "Cyberdyne",
  "Aperture",
  "Massive",
  "Pied Piper",
  "Wonka",
  "Gringotts",
  "Monarch",
  "Oscorp",
  "Dunder",
];
const COMPANY_B = [
  "Labs",
  "Systems",
  "Analytics",
  "Cloud",
  "Robotics",
  "Foods",
  "Studio",
  "Health",
];
const COUNTRIES = ["US", "GB", "DE", "BD", "IN", "JP", "BR", "CA", "FR", "NL", "SE", "AU"];
const METHODS = ["card", "card", "card", "sepa", "ach", "wire"];

const ROUTINES: CannedRoutine[] = [
  {
    name: "customer_ltv",
    kind: "function",
    returns: "decimal(12,2)",
    args: [{ mode: null, name: "cid", dataType: "int" }],
    ddl: `CREATE DEFINER=\`app\`@\`%\` FUNCTION \`customer_ltv\`(cid INT) RETURNS decimal(12,2)
    READS SQL DATA
    DETERMINISTIC
BEGIN
  RETURN (
    SELECT COALESCE(SUM(p.amount), 0)
    FROM payments p
    JOIN invoices i ON i.id = p.invoice_id
    JOIN subscriptions s ON s.id = i.subscription_id
    WHERE s.customer_id = cid AND p.succeeded = 1
  );
END`,
  },
  {
    name: "close_period",
    kind: "procedure",
    returns: null,
    args: [{ mode: "IN", name: "period_end", dataType: "date" }],
    ddl: `CREATE DEFINER=\`app\`@\`%\` PROCEDURE \`close_period\`(IN period_end DATE)
BEGIN
  UPDATE invoices
     SET status = 'uncollectible'
   WHERE status = 'open'
     AND due_at < period_end - INTERVAL 60 DAY;
END`,
  },
];

export function buildBilling(db: Database): void {
  const rand = rng(84_302);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(rand() * list.length)]!;
  const stamp = (d: Date) => d.toISOString().slice(0, 19).replace("T", " ");
  const daysAgo = (n: number) => {
    const d = new Date(Date.UTC(2026, 10, 30) - n * 86_400_000);
    d.setUTCHours(8 + Math.floor(rand() * 10), Math.floor(rand() * 60), Math.floor(rand() * 60));
    return d;
  };

  db.run(`ATTACH DATABASE ':memory:' AS ${MYSQL_SCHEMA}`);
  db.run("PRAGMA foreign_keys = ON");
  registerFunctions(db);
  db.exec(DDL);

  db.run("BEGIN");
  try {
    const plan = db.prepare(
      "INSERT INTO billing.plans (code, name, monthly_price, seats, is_public) VALUES (?, ?, ?, ?, ?)",
    );
    PLANS.forEach(([code, name, price, seats]) =>
      plan.run([code, name, price, seats, code === "enterprise" ? 0 : 1]),
    );
    plan.free();

    const customer = db.prepare(
      "INSERT INTO billing.customers (company, email, country, vat_id, created_at) VALUES (?, ?, ?, ?, ?)",
    );
    const used = new Set<string>();
    const customers = 84;
    for (let i = 0; i < customers; i++) {
      let name = `${pick(COMPANY_A)} ${pick(COMPANY_B)}`;
      while (used.has(name)) name = `${pick(COMPANY_A)} ${pick(COMPANY_B)}`;
      used.add(name);
      const country = pick(COUNTRIES);
      const slug = name.toLowerCase().replace(/[^a-z]+/g, "");
      const vat = ["DE", "FR", "NL", "SE"].includes(country)
        ? `${country}${100_000_000 + Math.floor(rand() * 899_999_999)}`
        : null;
      customer.run([name, `billing@${slug}.example`, country, vat, stamp(daysAgo(700 - i * 7))]);
    }
    customer.free();

    const sub = db.prepare(
      "INSERT INTO billing.subscriptions (customer_id, plan_id, status, seats, started_at, canceled_at) VALUES (?, ?, ?, ?, ?, ?)",
    );
    const inv = db.prepare(
      "INSERT INTO billing.invoices (subscription_id, number, amount, currency, status, issued_at, due_at, meta) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    const pay = db.prepare(
      "INSERT INTO billing.payments (invoice_id, amount, method, succeeded, paid_at) VALUES (?, ?, ?, ?, ?)",
    );
    let invoiceNo = 1000;
    for (let c = 1; c <= customers; c++) {
      const planIdx = rand() < 0.45 ? 0 : rand() < 0.7 ? 1 : rand() < 0.9 ? 2 : 3;
      const [, , price, baseSeats] = PLANS[planIdx]!;
      const seats = baseSeats + Math.floor(rand() * baseSeats);
      const months = 1 + Math.floor(rand() * 18);
      const r = rand();
      const status =
        r < 0.72 ? "active" : r < 0.82 ? "past_due" : r < 0.9 ? "trialing" : "canceled";
      const started = daysAgo(months * 30 + 3);
      const canceled = status === "canceled" ? stamp(daysAgo(Math.floor(rand() * 60))) : null;
      sub.run([c, planIdx + 1, status, seats, stamp(started), canceled]);
      const subId = Number(db.exec("SELECT last_insert_rowid()")[0]?.values[0]?.[0]);
      if (status === "trialing") continue;

      for (let m = 0; m < months; m++) {
        const issued = new Date(started.getTime() + m * 30 * 86_400_000);
        const due = new Date(issued.getTime() + 14 * 86_400_000);
        const amount = Math.round(price * seats * 100) / 100;
        const latest = m === months - 1;
        const invStatus =
          latest && status === "past_due" ? "open" : latest && rand() < 0.06 ? "void" : "paid";
        const meta = JSON.stringify({ period: issued.toISOString().slice(0, 7), seats });
        inv.run([
          subId,
          `INV-${invoiceNo++}`,
          amount,
          "USD",
          "open",
          stamp(issued),
          stamp(due),
          meta,
        ]);
        const invId = Number(db.exec("SELECT last_insert_rowid()")[0]?.values[0]?.[0]);
        if (invStatus === "paid") {
          const paidAt = new Date(issued.getTime() + Math.floor(rand() * 10) * 86_400_000);
          pay.run([invId, amount, pick(METHODS), 1, stamp(paidAt)]);
        } else if (invStatus === "void") {
          db.run("UPDATE billing.invoices SET status = 'void' WHERE id = ?", [invId]);
        } else if (rand() < 0.5) {
          // A failed attempt on an overdue invoice.
          pay.run([invId, amount, "card", 0, stamp(due)]);
        }
      }
    }
    sub.free();
    inv.free();
    pay.free();
    db.run("COMMIT");
  } catch (err) {
    db.run("ROLLBACK");
    throw err;
  }
}
