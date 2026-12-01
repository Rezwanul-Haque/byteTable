import { describe, expect, it } from "vitest";

import type { HistoryEntry } from "../../workspaces/types";
import { isRecordableSearch, tsSearchPayloadOf, tsSearchText } from "./history";

describe("tsSearchText", () => {
  it("writes the query alone for a plain search", () => {
    expect(tsSearchText("products", { q: "shoe" })).toBe("products ?q=shoe");
  });

  it("adds filter_by and a non-default sort_by", () => {
    expect(
      tsSearchText("products", { q: "shoe", filterBy: "price:<100", sortBy: "price:asc" }),
    ).toBe("products ?q=shoe&filter_by=price:<100&sort_by=price:asc");
  });

  it("leaves out the default relevance sort", () => {
    expect(tsSearchText("p", { q: "x", sortBy: "_text_match:desc" })).toBe("p ?q=x");
  });
});

describe("isRecordableSearch", () => {
  it("records a successful, real query", () => {
    expect(isRecordableSearch("shoe", false)).toBe(true);
  });

  it("skips failures, empty queries and the * browse", () => {
    expect(isRecordableSearch("shoe", true)).toBe(false);
    expect(isRecordableSearch("   ", false)).toBe(false);
    expect(isRecordableSearch("*", false)).toBe(false);
  });
});

describe("tsSearchPayloadOf", () => {
  const entry = (payload: unknown): HistoryEntry => ({
    text: "t",
    source: "ts-search",
    payload,
    ok: true,
    ranAt: 0,
  });

  it("reads the collection and query", () => {
    expect(tsSearchPayloadOf(entry({ coll: "products", q: "shoe" }))).toEqual({
      coll: "products",
      q: "shoe",
    });
  });

  it("is null without a collection", () => {
    expect(tsSearchPayloadOf(entry({ coll: "", q: "x" }))).toBeNull();
    expect(tsSearchPayloadOf(entry(undefined))).toBeNull();
  });
});
