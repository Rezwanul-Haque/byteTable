// The example board's Schema group for the NoSQL engines. The menu service is
// the same story on every engine — the same Discovery notes, the same ingest
// Flow — but each engine models its data in its own idiom, and an example that
// draws relational tables with foreign keys in a Redis workspace teaches the
// wrong thing. So the Schema group is per engine:
//
//   mongodb    documents, with sections and items EMBEDDED in the menu
//   dynamodb   one table, every entity an item shape under PK/SK patterns
//   cassandra  one table per query, partition + clustering keys, no joins
//   redis      key patterns and their data types
//   typesense  collections with facet/sort fields, synonyms, curation
//
// Cards use the board's table card (a name and name/type rows): `pk` marks a
// key, `fk` draws an arrow to the card it names — an embedding (Mongo), the
// table an item shape lives in (Dynamo), or a key that points at another key.
//
// Layout: the same five slots as the SQL example (see `SLOT`), so the group
// keeps clear of the Discovery group on its left and the Flow group below.

import type { BoardDialect } from "./dialect";
import { cloneColumns, type BoardColumn, type TableObject } from "./model";

/** An engine's Schema group for the example. */
export interface SchemaPart {
  cards: TableObject[];
  /** The group's outline label. */
  groupName: string;
  /** The card the Discovery sketch ("Menu item") was promoted to. */
  itemCardId: string;
  /** What the ingest Flow's primary store says it is. */
  storeDetail: string;
}

/** Left edge of the Schema group's first column — as in the SQL example. */
export const SCHEMA_X = 900;

/**
 * The five card positions, and the most rows each can hold before running
 * into the card below it (or, for the bottom slots, the Flow group at y=620).
 * A card is a 30px header plus ~17px a row; the seed test checks every card
 * against its slot's limit.
 */
export const SLOT = {
  a1: { x: SCHEMA_X, y: 40, maxRows: 12 },
  b1: { x: SCHEMA_X + 280, y: 40, maxRows: 9 },
  b2: { x: SCHEMA_X + 280, y: 230, maxRows: 9 },
  a2: { x: SCHEMA_X, y: 300, maxRows: 15 },
  b3: { x: SCHEMA_X + 280, y: 420, maxRows: 7 },
} as const;
export type SlotId = keyof typeof SLOT;

type Col = Partial<BoardColumn> & { name: string; type: string };

function card(
  id: string,
  slot: SlotId,
  name: string,
  columns: Col[],
  from?: string,
): TableObject & { slot: SlotId } {
  return {
    id,
    type: "table",
    layer: "schema",
    origin: "draft",
    x: SLOT[slot].x,
    y: SLOT[slot].y,
    name,
    columns: cloneColumns(columns),
    ...(from ? { from } : {}),
    slot,
  };
}

/** Drop the layout-only `slot` before a card goes on the board. */
function place(cards: (TableObject & { slot: SlotId })[]): TableObject[] {
  return cards.map((c) => {
    const copy: TableObject & { slot?: SlotId } = { ...c };
    delete copy.slot;
    return copy;
  });
}

/** Every NoSQL engine's Schema group, with each card's slot (for the tests). */
export function noSqlCards(
  model: Exclude<BoardDialect, "sql">,
  sketchId: string,
): (TableObject & { slot: SlotId })[] {
  switch (model) {
    case "mongodb":
      return [
        card("tb_rest", "a1", "restaurants", [
          { name: "_id", type: "ObjectId", pk: true },
          { name: "name", type: "string" },
          { name: "cuisine", type: "string", nullable: true },
          { name: "is_open", type: "bool" },
          { name: "timezone", type: "string" },
          { name: "location", type: "GeoJSON Point" },
        ]),
        card("tb_menus", "b1", "menus", [
          { name: "_id", type: "ObjectId", pk: true },
          { name: "restaurant_id", type: "ObjectId", fk: "restaurants" },
          { name: "name", type: "string" },
          { name: "is_default", type: "bool" },
          { name: "sections", type: "array", fk: "menus.sections[]" },
        ]),
        card("tb_sections", "b2", "menus.sections[]", [
          { name: "name", type: "string" },
          { name: "position", type: "int" },
          { name: "items", type: "array", fk: "menus.sections[].items[]" },
        ]),
        card(
          "tb_items",
          "a2",
          "menus.sections[].items[]",
          [
            { name: "item_id", type: "ObjectId", pk: true },
            { name: "name", type: "string" },
            { name: "base_price", type: "Decimal128" },
            { name: "prices", type: "{ app, kiosk }" },
            { name: "photo_url", type: "string", nullable: true },
            { name: "is_available", type: "bool" },
            { name: "mods", type: "array<string>" },
          ],
          sketchId,
        ),
        card("tb_changes", "b3", "menu_changes", [
          { name: "_id", type: "ObjectId", pk: true },
          { name: "menu_id", type: "ObjectId", fk: "menus" },
          { name: "at", type: "Date" },
          { name: "diff", type: "object" },
        ]),
      ];
    case "dynamodb":
      return [
        card("tb_table", "a1", "MenuService", [
          { name: "PK", type: "S · partition key", pk: true },
          { name: "SK", type: "S · sort key", pk: true },
          { name: "entity", type: "S" },
          { name: "GSI1PK", type: "S" },
          { name: "GSI1SK", type: "S" },
          { name: "ttl", type: "N", nullable: true },
        ]),
        card("tb_rest", "b1", "REST#<rid> · META", [
          { name: "entity", type: '"restaurant"', fk: "MenuService" },
          { name: "name", type: "S" },
          { name: "cuisine", type: "S" },
          { name: "is_open", type: "BOOL" },
          { name: "timezone", type: "S" },
        ]),
        card("tb_menus", "b2", "REST#<rid> · MENU#<mid>", [
          { name: "entity", type: '"menu"', fk: "MenuService" },
          { name: "name", type: "S" },
          { name: "is_default", type: "BOOL" },
        ]),
        card(
          "tb_items",
          "a2",
          "MENU#<mid> · ITEM#<iid>",
          [
            { name: "entity", type: '"item"', fk: "MenuService" },
            { name: "name", type: "S" },
            { name: "section", type: "S" },
            { name: "base_price", type: "N" },
            { name: "prices", type: "M { app, kiosk }" },
            { name: "photo_url", type: "S", nullable: true },
            { name: "is_available", type: "BOOL" },
          ],
          sketchId,
        ),
        card("tb_gsi", "b3", "GSI1 · prices by item", [
          { name: "GSI1PK", type: "ITEM#<iid>", pk: true },
          { name: "GSI1SK", type: "CHAN#<channel>", pk: true },
          { name: "price", type: "N" },
        ]),
      ];
    case "cassandra":
      return [
        card("tb_rest", "a1", "restaurants_by_id", [
          { name: "restaurant_id", type: "uuid · partition", pk: true },
          { name: "name", type: "text" },
          { name: "cuisine", type: "text" },
          { name: "is_open", type: "boolean" },
          { name: "timezone", type: "text" },
        ]),
        card("tb_menus", "b1", "menus_by_restaurant", [
          { name: "restaurant_id", type: "uuid · partition", pk: true },
          { name: "menu_name", type: "text · clustering", pk: true },
          { name: "is_default", type: "boolean" },
        ]),
        card("tb_prices", "b2", "prices_by_item", [
          { name: "item_id", type: "timeuuid · partition", pk: true },
          { name: "channel", type: "text · clustering", pk: true },
          { name: "price", type: "decimal" },
        ]),
        card(
          "tb_items",
          "a2",
          "items_by_menu",
          [
            { name: "restaurant_id", type: "uuid · partition", pk: true },
            { name: "menu_name", type: "text · partition", pk: true },
            { name: "section", type: "text · clustering", pk: true },
            { name: "item_id", type: "timeuuid · clustering", pk: true },
            { name: "name", type: "text" },
            { name: "base_price", type: "decimal" },
            { name: "prices", type: "map<text, decimal>" },
            { name: "is_available", type: "boolean" },
          ],
          sketchId,
        ),
        card("tb_soldout", "b3", "soldout_by_restaurant", [
          { name: "restaurant_id", type: "uuid · partition", pk: true },
          { name: "item_id", type: "timeuuid · clustering", pk: true },
          { name: "since", type: "timestamp" },
        ]),
      ];
    case "redis":
      return [
        card("tb_rest", "a1", "restaurant:{rid} · hash", [
          { name: "name", type: "string" },
          { name: "timezone", type: "string" },
          { name: "is_open", type: "0 | 1" },
        ]),
        card("tb_menu", "b1", "menu:{rid} · string", [
          { name: "value", type: "JSON · whole menu" },
          { name: "TTL", type: "300 s" },
        ]),
        card("tb_soldout", "b2", "soldout:{rid} · set", [
          { name: "member", type: "item id", fk: "item:{iid} · hash" },
        ]),
        card(
          "tb_items",
          "a2",
          "item:{iid} · hash",
          [
            { name: "name", type: "string" },
            { name: "section", type: "string" },
            { name: "base_price", type: "decimal" },
            { name: "photo_url", type: "string", nullable: true },
            { name: "is_available", type: "0 | 1" },
            { name: "prices", type: "key", fk: "prices:{iid} · hash" },
          ],
          sketchId,
        ),
        card("tb_prices", "b3", "prices:{iid} · hash", [
          { name: "app", type: "decimal" },
          { name: "kiosk", type: "decimal" },
        ]),
      ];
    case "typesense":
      return [
        card("tb_rest", "a1", "restaurants", [
          { name: "id", type: "string", pk: true },
          { name: "name", type: "string" },
          { name: "cuisine", type: "string · facet" },
          { name: "is_open", type: "bool · facet" },
          { name: "location", type: "geopoint" },
        ]),
        card("tb_synonyms", "b1", "synonyms · menu_items", [
          { name: "soda", type: "pop, soft drink" },
          { name: "fries", type: "chips" },
        ]),
        card("tb_curation", "b2", "curation · menu_items", [
          { name: 'q = "pizza"', type: "pin item 42 first" },
          { name: 'q = "vegan"', type: "filter is_vegan:true" },
        ]),
        card(
          "tb_items",
          "a2",
          "menu_items",
          [
            { name: "id", type: "string", pk: true },
            { name: "name", type: "string" },
            { name: "section", type: "string · facet" },
            { name: "price_app", type: "float · sort" },
            { name: "restaurant_id", type: "string · facet", fk: "restaurants" },
            { name: "is_available", type: "bool · facet" },
            { name: "popularity", type: "int32 · default sort" },
          ],
          sketchId,
        ),
      ];
  }
}

const GROUP_NAME: Record<Exclude<BoardDialect, "sql">, string> = {
  mongodb: "Menu documents",
  dynamodb: "Menu single table",
  cassandra: "Menu tables · one per query",
  redis: "Menu keys",
  typesense: "Menu collections",
};

/** Where the ingest Flow writes, on each engine. Redis and Typesense keep the
 *  SQL example's Postgres store: the Flow already shows them as the cache and
 *  the search index — the parts they play in this service. */
const STORE_DETAIL: Record<Exclude<BoardDialect, "sql">, string> = {
  mongodb: "MongoDB · menus",
  dynamodb: "DynamoDB · MenuService",
  cassandra: "Cassandra · items_by_menu",
  redis: "Postgres · menu_items",
  typesense: "Postgres · menu_items",
};

/** A NoSQL engine's Schema group for the example board. */
export function noSqlSchema(model: Exclude<BoardDialect, "sql">, sketchId: string): SchemaPart {
  return {
    cards: place(noSqlCards(model, sketchId)),
    groupName: GROUP_NAME[model],
    itemCardId: "tb_items",
    storeDetail: STORE_DETAIL[model],
  };
}
