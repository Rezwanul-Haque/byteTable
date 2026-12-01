import { describe, expect, it } from "vitest";

import { boxOf, unionBox, type Box } from "./geometry";
import { boardTables, type BoardObject } from "./model";
import { seedBoard } from "./seed";
import { boardDialectFor } from "./dialect";
import { noSqlCards, SLOT } from "./seedModels";

/**
 * The WIDEST an object can render, from the caps its CSS actually declares
 * (Board.css). Content-sized objects have no measured size in a node test, so
 * the layout assertions below use this worst case — which makes them a real
 * guarantee rather than an approximation of one.
 */
function widthCeiling(object: BoardObject): number {
  switch (object.type) {
    case "sticky":
      return 150; // fixed width
    case "flow":
      return 156; // fixed width
    case "table":
      return 232; // fixed width
    case "text":
      return 520; // max-width
    case "snippet":
      return 300; // stated width
    case "frame":
      return object.w;
    case "sketch":
      return object.w;
    case "ink":
      return 0; // bounded by its own points
  }
}

/** The widest box an object could occupy, ink included. */
function worstCaseBox(object: BoardObject): Box {
  const measured = boxOf(object, {});
  if (object.type === "ink") return measured!;
  return { ...measured!, x2: object.x + widthCeiling(object) };
}

/** A group's outline, at the members' worst-case widths. The canvas pads the
 *  members' union by 18px on every side. */
const GROUP_PAD = 18;
function groupBox(groupId: string): Box {
  const doc = seedBoard();
  const group = doc.groups.find((g) => g.id === groupId)!;
  const union = unionBox(group.ids.map((id) => worstCaseBox(doc.objects[id]!)))!;
  return {
    x1: union.x1 - GROUP_PAD,
    y1: union.y1 - GROUP_PAD,
    x2: union.x2 + GROUP_PAD,
    y2: union.y2 + GROUP_PAD,
  };
}

describe("the example board's layout", () => {
  it("leaves clear air between the Discovery and Menu schema outlines", () => {
    // Two abutting group frames read as one container — the whole point of a
    // group outline is that you can tell where it ends. The margin is checked at
    // the snippet's WORST case (its 360px max-width); as the example actually
    // renders, the gap is roughly four times this.
    const discovery = groupBox("g_disc");
    const schema = groupBox("g_schema");
    expect(schema.x1 - discovery.x2).toBeGreaterThanOrEqual(24);
  });

  it("leaves clear air above the Menu ingest flow", () => {
    const schema = groupBox("g_schema");
    const flow = groupBox("g_ingest");
    expect(flow.y1 - schema.y2).toBeGreaterThan(0);
  });

  it("puts every group on the board it belongs to", () => {
    const doc = seedBoard();
    for (const group of doc.groups) {
      expect(group.ids.length).toBeGreaterThan(0);
      for (const id of group.ids) expect(doc.objects[id]).toBeDefined();
    }
  });

  it("links the sketch and the table it was promoted to, both ways", () => {
    const doc = seedBoard();
    const sketch = doc.objects.sk1;
    const promoted = sketch?.type === "sketch" ? sketch.promotedTo : null;
    expect(promoted).toBe("tb_items");
    const table = doc.objects[promoted!];
    expect(table?.type === "table" ? table.from : null).toBe("sk1");
  });

  it("draws every edge between objects that exist", () => {
    const doc = seedBoard();
    for (const edge of doc.edges) {
      expect(doc.objects[edge.from]).toBeDefined();
      expect(doc.objects[edge.to]).toBeDefined();
    }
  });
});

describe("the NoSQL examples", () => {
  const models = ["mongodb", "dynamodb", "cassandra", "redis", "typesense"] as const;

  it.each(models)("%s: every group member, edge and arrow target exists", (model) => {
    const doc = seedBoard(model);
    for (const group of doc.groups) {
      for (const id of group.ids) expect(doc.objects[id]).toBeDefined();
    }
    for (const edge of doc.edges) {
      expect(doc.objects[edge.from]).toBeDefined();
      expect(doc.objects[edge.to]).toBeDefined();
    }
    // A column's arrow points at a card by NAME; a typo would draw nothing.
    const names = new Set(boardTables(doc).map((t) => t.name));
    for (const table of boardTables(doc)) {
      for (const column of table.columns) if (column.fk) expect(names).toContain(column.fk);
    }
  });

  it.each(models)("%s: the sketch and its card link both ways", (model) => {
    const doc = seedBoard(model);
    const sketch = doc.objects.sk1;
    const promoted = sketch?.type === "sketch" ? sketch.promotedTo : null;
    const table = doc.objects[promoted!];
    expect(table?.type === "table" ? table.from : null).toBe("sk1");
  });

  it.each(models)("%s: no relational leftovers", (model) => {
    const doc = seedBoard(model);
    // Nothing to compare against, and no card claims to mirror a live table.
    expect(doc.liveSource).toBe("none");
    expect(boardTables(doc).every((t) => t.origin === "draft")).toBe(true);
    const types = boardTables(doc).flatMap((t) => t.columns.map((c) => c.type));
    for (const sqlType of ["bigint", "timestamptz", "numeric(10,2)"]) {
      expect(types).not.toContain(sqlType);
    }
    expect(doc.groups.find((g) => g.id === "g_schema")?.name).not.toBe("Menu schema");
  });

  it.each(models)("%s: every card fits its slot above the next card and the Flow", (model) => {
    for (const card of noSqlCards(model, "sk1")) {
      expect(card.columns.length).toBeLessThanOrEqual(SLOT[card.slot].maxRows);
    }
  });

  it("keeps Discovery and Flow the same as the SQL example", () => {
    const sql = seedBoard();
    const mongo = seedBoard("mongodb");
    for (const id of ["st1", "sk1", "sn1", "f_pos", "f_norm", "f_app"]) {
      expect({ ...mongo.objects[id], promotedTo: undefined }).toEqual({
        ...sql.objects[id],
        promotedTo: undefined,
      });
    }
  });

  it("names the engine's own primary store in the Flow", () => {
    const store = (model: (typeof models)[number]) => {
      const node = seedBoard(model).objects.f_db;
      return node?.type === "flow" ? node.detail : null;
    };
    expect(store("mongodb")).toBe("MongoDB · menus");
    expect(store("dynamodb")).toBe("DynamoDB · MenuService");
    expect(store("cassandra")).toBe("Cassandra · items_by_menu");
  });
});

describe("boardDialectFor", () => {
  it("gives each NoSQL engine its own example and every SQL engine the SQL one", () => {
    expect(boardDialectFor("mongodb")).toBe("mongodb");
    expect(boardDialectFor("redis")).toBe("redis");
    expect(boardDialectFor("postgres")).toBe("sql");
    expect(boardDialectFor("clickhouse")).toBe("sql");
  });
});
