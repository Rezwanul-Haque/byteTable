// The engine picker's pages: ten engines to a page (two rows of five), in the
// order the New connection form lists them, so the picker keeps the same
// height however many engines ByteTable supports. Each engine's kind of store
// (ENGINE_FAMILY, which the compiler asks for) names what a page holds.

import type { BadgeEngine } from "../../shared/types";

/** Kinds of store, in the order a page's label lists them. */
export const ENGINE_FAMILIES = [
  "relational",
  "analytical",
  "keyValue",
  "document",
  "searchGraph",
  "files",
] as const;
export type EngineFamily = (typeof ENGINE_FAMILIES)[number];

/** Each engine's kind of store, for the page label. */
export const ENGINE_FAMILY: Record<BadgeEngine, EngineFamily> = {
  postgres: "relational",
  mysql: "relational",
  mssql: "relational",
  sqlite: "relational",
  clickhouse: "analytical",
  redis: "keyValue",
  dynamodb: "keyValue",
  consul: "keyValue",
  mongodb: "document",
  cassandra: "document",
  typesense: "searchGraph",
  elasticsearch: "searchGraph",
  minio: "files",
  s3: "files",
  r2: "files",
  csv: "files",
};

/** Tiles on one page: two rows of five. */
export const ENGINE_PAGE = 10;

/** Split the engines, in their given order, into pages of `size`. */
export function pagesOf<E>(order: readonly E[], size: number = ENGINE_PAGE): E[][] {
  const pages: E[][] = [];
  for (let i = 0; i < order.length; i += size) pages.push(order.slice(i, i + size));
  return pages;
}

/** The page holding `engine`; the first page when it isn't listed. */
export function pageOf<E>(pages: readonly (readonly E[])[], engine: E): number {
  const i = pages.findIndex((p) => p.includes(engine));
  return i < 0 ? 0 : i;
}

/** The families with at least one engine on `page`, in family order. */
export function familiesOn<E extends string>(
  page: readonly E[],
  family: Partial<Record<E, EngineFamily>>,
): EngineFamily[] {
  return ENGINE_FAMILIES.filter((f) => page.some((e) => family[e] === f));
}

/** Other names people type for an engine, beyond its label and family. */
const ENGINE_ALIASES: Partial<Record<BadgeEngine, string>> = {
  postgres: "pg psql",
  mssql: "mssql microsoft",
  dynamodb: "aws",
  s3: "aws",
  r2: "cloudflare",
  elasticsearch: "elastic search",
  csv: "tsv",
};

/** Lower case, with hyphens and underscores as spaces ("Key-value"). */
const plain = (s: string) => s.toLowerCase().replace(/[-_\s]+/g, " ");

/**
 * The engines matching `query`, in their given order: every word of it must
 * appear in the engine's names (`namesOf`: whatever the picker shows for it)
 * or its aliases. An empty query matches every engine.
 */
export function searchEngines(
  engines: readonly BadgeEngine[],
  query: string,
  namesOf: (engine: BadgeEngine) => readonly string[],
): BadgeEngine[] {
  const words = plain(query).split(" ").filter(Boolean);
  return engines.filter((e) => {
    const text = plain([...namesOf(e), ENGINE_ALIASES[e] ?? ""].join(" "));
    return words.every((w) => text.includes(w));
  });
}
