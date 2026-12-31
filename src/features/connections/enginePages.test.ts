import { describe, expect, it } from "vitest";

import type { BadgeEngine } from "../../shared/types";
import { ENGINE_META } from "../../shared/ui/engineMeta";
import { ENGINE_FAMILY, familiesOn, pageOf, pagesOf, searchEngines } from "./enginePages";

describe("engine picker pages", () => {
  it("splits 23 engines into pages of 10, 10 and 3, keeping their order", () => {
    const many = Array.from({ length: 23 }, (_, i) => "e" + i);
    const pages = pagesOf(many);
    expect(pages.map((p) => p.length)).toEqual([10, 10, 3]);
    expect(pages.flat()).toEqual(many);
  });

  it("labels a page by the kinds of store on it, in family order", () => {
    expect(familiesOn(["consul"], ENGINE_FAMILY)).toEqual(["keyValue"]);
    expect(familiesOn(["typesense", "redis", "sqlite"], ENGINE_FAMILY)).toEqual([
      "relational",
      "keyValue",
      "searchGraph",
    ]);
    expect(familiesOn(["csv"], ENGINE_FAMILY)).toEqual(["files"]);
  });

  it("finds the page holding an engine", () => {
    const pages = pagesOf(["a", "b", "c"], 2);
    expect(pageOf(pages, "c")).toBe(1);
    expect(pageOf(pages, "z")).toBe(0);
  });

  it("is one page with ten or fewer engines", () => {
    expect(pagesOf(["a", "b"])).toHaveLength(1);
    expect(pagesOf([])).toEqual([]);
  });
});

describe("engine search", () => {
  const all = Object.keys(ENGINE_FAMILY) as BadgeEngine[];
  const family = { keyValue: "Key-value", searchGraph: "Search & graph" } as Record<string, string>;
  const find = (q: string) =>
    searchEngines(all, q, (e) => [
      ENGINE_META[e].label,
      family[ENGINE_FAMILY[e]] ?? ENGINE_FAMILY[e],
    ]);

  it("matches every engine, in order, when the query is blank", () => {
    expect(find("")).toEqual(all);
    expect(find("   ")).toEqual(all);
  });

  it("matches names in any case, and part of a name", () => {
    expect(find("MONGO")).toEqual(["mongodb"]);
    expect(find(" sql server ")).toEqual(["mssql"]);
    expect(find("sql")).toEqual(["postgres", "mysql", "mssql", "sqlite"]);
  });

  it("matches the kind of store, with or without its hyphen", () => {
    expect(find("key value")).toEqual(["redis", "dynamodb", "consul"]);
    expect(find("key-value")).toEqual(find("key value"));
  });

  it("matches aliases", () => {
    expect(find("pg")).toEqual(["postgres"]);
    expect(find("aws")).toEqual(["dynamodb", "s3"]);
    expect(find("cloudflare")).toEqual(["r2"]);
    expect(find("tsv")).toEqual(["csv"]);
  });

  it("matches nothing for an unknown name", () => {
    expect(find("oracle")).toEqual([]);
  });
});
