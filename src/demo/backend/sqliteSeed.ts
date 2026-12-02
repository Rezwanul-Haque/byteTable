// Grows the tiny ByteShop test fixture into a dataset worth browsing: enough
// users, products and orders that paging, filters, column insights and FK hops
// have something to show. Deterministic (seeded PRNG), so every visitor sees
// the same rows, and it only appends to the fixture: the original rows and
// their ids are untouched.

import type { Database } from "sql.js";

import { rng } from "./prng";

const FIRST = [
  "Grace",
  "Linus",
  "Margaret",
  "Dennis",
  "Barbara",
  "Ken",
  "Radia",
  "Edsger",
  "Frances",
  "Tim",
  "Hedy",
  "Donald",
  "Katherine",
  "Guido",
  "Annie",
  "Bjarne",
  "Shafi",
  "Yukihiro",
  "Sophie",
  "Anders",
  "Lynn",
  "Rasmus",
  "Jean",
  "Brendan",
  "Mary",
  "Niklaus",
  "Adele",
  "James",
  "Evelyn",
  "John",
  "Ida",
  "Larry",
];
const LAST = [
  "Hopper",
  "Torvalds",
  "Hamilton",
  "Ritchie",
  "Liskov",
  "Thompson",
  "Perlman",
  "Dijkstra",
  "Allen",
  "Berners-Lee",
  "Lamarr",
  "Knuth",
  "Johnson",
  "van Rossum",
  "Easley",
  "Stroustrup",
  "Goldwasser",
  "Matsumoto",
  "Wilson",
  "Hejlsberg",
  "Conway",
  "Lerdorf",
  "Sammet",
  "Eich",
  "Keller",
  "Wirth",
  "Goldberg",
  "Gosling",
  "Boyd",
  "Backus",
  "Rhodes",
  "Page",
];
const COUNTRIES = ["US", "GB", "DE", "BD", "IN", "JP", "BR", "CA", "FR", "NL", "SE", "AU"];
const PRODUCTS: [string, string, number][] = [
  ["HOOD-01", "Zip Hoodie", 48],
  ["CAP-01", "Dad Cap", 22],
  ["NB-01", "Grid Notebook", 9.5],
  ["BTL-01", "Steel Bottle", 18],
  ["DESK-01", "Desk Mat XL", 29],
  ["KEY-01", "Keycap Set", 39],
  ["SOCK-01", "Query Socks", 11],
  ["PIN-01", "Enamel Pin", 7.5],
  ["TOTE-01", "Canvas Tote", 16],
  ["LAMP-01", "Desk Lamp", 64],
  ["CABLE-01", "Braided Cable", 14],
  ["STAND-01", "Laptop Stand", 52],
  ["POST-01", "Schema Poster", 19],
  ["MUG-02", "Night Mode Mug", 13.5],
  ["TEE-02", "SELECT * Tee", 26],
];
const STATUS: [string, number][] = [
  ["delivered", 0.55],
  ["shipped", 0.18],
  ["pending", 0.12],
  ["processing", 0.08],
  ["cancelled", 0.05],
  ["refunded", 0.02],
];
const METHODS = ["card", "card", "card", "paypal", "paypal", "apple_pay", "bank_transfer"];

export function enrichByteshop(db: Database, users = 60, orders = 395): void {
  const rand = rng(20261202);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(rand() * list.length)]!;
  const weighted = (): string => {
    let r = rand();
    for (const [status, weight] of STATUS) {
      if ((r -= weight) <= 0) return status;
    }
    return "delivered";
  };
  const day = (offsetDays: number): string => {
    const d = new Date(Date.UTC(2026, 10, 30) - offsetDays * 86_400_000);
    d.setUTCHours(Math.floor(rand() * 24), Math.floor(rand() * 60), Math.floor(rand() * 60));
    return d.toISOString().slice(0, 19).replace("T", " ");
  };

  db.run("BEGIN");
  try {
    const user = db.prepare(
      "INSERT INTO users (name, email, country, active, created_at) VALUES (?, ?, ?, ?, ?)",
    );
    const used = new Set<string>();
    for (let i = 0; i < users; i++) {
      let first = pick(FIRST);
      let last = pick(LAST);
      while (used.has(first + last)) {
        first = pick(FIRST);
        last = pick(LAST);
      }
      used.add(first + last);
      const email =
        rand() < 0.08
          ? null
          : `${first}.${last}`.toLowerCase().replace(/[^a-z.]/g, "") + "@example.dev";
      user.run([
        `${first} ${last}`,
        email,
        pick(COUNTRIES),
        rand() < 0.86 ? 1 : 0,
        day(400 - i * 6),
      ]);
    }
    user.free();

    const product = db.prepare("INSERT INTO products (sku, name, price) VALUES (?, ?, ?)");
    for (const [sku, name, price] of PRODUCTS) product.run([sku, name, price]);
    product.free();

    const userCount = Number(db.exec("SELECT MAX(id) FROM users")[0]?.values[0]?.[0] ?? 0);
    const prices = (db.exec("SELECT id, price FROM products")[0]?.values ?? []).map(
      ([id, price]) => [Number(id), Number(price)] as const,
    );

    const order = db.prepare(
      "INSERT INTO orders (user_id, total, status, method, paid) VALUES (?, ?, ?, ?, ?)",
    );
    const item = db.prepare("INSERT INTO order_items (order_id, product_id, qty) VALUES (?, ?, ?)");
    for (let i = 0; i < orders; i++) {
      const lines = 1 + Math.floor(rand() * 3);
      const chosen: (readonly [number, number])[] = [];
      for (let l = 0; l < lines; l++) chosen.push(pick(prices));
      const qty = chosen.map(() => (rand() < 0.75 ? 1 : 2 + Math.floor(rand() * 3)));
      const total = Math.round(chosen.reduce((sum, [, p], k) => sum + p * qty[k]!, 0) * 100) / 100;
      const status = weighted();
      const paid = status === "pending" || status === "cancelled" ? 0 : 1;
      order.run([1 + Math.floor(rand() * userCount), total, status, pick(METHODS), paid]);
      const orderId = Number(db.exec("SELECT last_insert_rowid()")[0]?.values[0]?.[0]);
      chosen.forEach(([productId], k) => item.run([orderId, productId, qty[k]!]));
    }
    order.free();
    item.free();

    db.run(`CREATE VIEW IF NOT EXISTS customer_revenue AS
      SELECT u.id, u.name, u.country, COUNT(o.id) AS orders, ROUND(SUM(o.total), 2) AS revenue
      FROM users u LEFT JOIN orders o ON o.user_id = u.id AND o.status NOT IN ('cancelled', 'refunded')
      GROUP BY u.id ORDER BY revenue DESC`);
    db.run("COMMIT");
  } catch (err) {
    db.run("ROLLBACK");
    throw err;
  }
}
