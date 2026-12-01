// The board's data-modelling dialect: which engine's types the Schema layer
// speaks. A SQL workspace's board speaks SQL (and diffs against the live
// schema); a NoSQL workspace's board is sketch-only and speaks its engine's
// own types — in the worked example, in a promoted sketch's inferred columns,
// and in the column type picker.

import type { Engine } from "../../shared/types";
import { TYPES } from "./model";

export type BoardDialect = "sql" | "mongodb" | "dynamodb" | "cassandra" | "redis" | "typesense";

/** The dialect for a workspace's engine; every SQL engine speaks SQL. */
export function boardDialectFor(engine: Engine): BoardDialect {
  switch (engine) {
    case "mongodb":
    case "dynamodb":
    case "cassandra":
    case "redis":
    case "typesense":
      return engine;
    default:
      return "sql";
  }
}

/** The type a promoted sketch line gets, by what the line is about (see infer.ts). */
export interface TypeVocab {
  /** An `id` line — the key. */
  id: string;
  /** `x -> y` / `x_id` — a reference to another card. */
  ref: string;
  text: string;
  bool: string;
  money: string;
  time: string;
  int: string;
  json: string;
}

export const TYPE_VOCAB: Record<BoardDialect, TypeVocab> = {
  sql: {
    id: "bigint",
    ref: "bigint",
    text: "text",
    bool: "boolean",
    money: "numeric(10,2)",
    time: "timestamptz",
    int: "integer",
    json: "jsonb",
  },
  mongodb: {
    id: "ObjectId",
    ref: "ObjectId",
    text: "string",
    bool: "bool",
    money: "Decimal128",
    time: "Date",
    int: "int",
    json: "object",
  },
  dynamodb: {
    id: "S",
    ref: "S",
    text: "S",
    bool: "BOOL",
    money: "N",
    time: "S · ISO 8601",
    int: "N",
    json: "M",
  },
  cassandra: {
    id: "uuid",
    ref: "uuid",
    text: "text",
    bool: "boolean",
    money: "decimal",
    time: "timestamp",
    int: "int",
    json: "map<text, text>",
  },
  redis: {
    id: "string",
    ref: "key",
    text: "string",
    bool: "0 | 1",
    money: "decimal",
    time: "unix ms",
    int: "integer",
    json: "JSON",
  },
  typesense: {
    id: "string",
    ref: "string",
    text: "string",
    bool: "bool",
    money: "float",
    time: "int64 · unix",
    int: "int32",
    json: "object",
  },
};

/** Further types the column picker offers, beyond the vocabulary's own. */
const EXTRA_TYPES: Record<Exclude<BoardDialect, "sql">, readonly string[]> = {
  mongodb: ["double", "long", "array", "array<string>", "GeoJSON Point"],
  dynamodb: ["SS", "NS", "L", "B"],
  cassandra: ["timeuuid", "bigint", "list<text>", "set<text>", "frozen<udt>", "counter"],
  redis: ["hash", "set", "sorted set", "list", "stream", "TTL"],
  typesense: ["string[]", "float[]", "bool[]", "geopoint", "string · facet", "int32 · sort"],
};

/** The column type picker's options for a dialect, de-duplicated, in order. */
export function columnTypesFor(dialect: BoardDialect): readonly string[] {
  if (dialect === "sql") return TYPES;
  const v = TYPE_VOCAB[dialect];
  const all = [
    v.text,
    v.int,
    v.money,
    v.bool,
    v.time,
    v.id,
    v.ref,
    v.json,
    ...EXTRA_TYPES[dialect],
  ];
  return all.filter((type, i) => all.indexOf(type) === i);
}
