import { describe, expect, it } from "vitest";

import { ENGINE_FAMILY, familiesOn, pageOf, pagesOf } from "./enginePages";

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
