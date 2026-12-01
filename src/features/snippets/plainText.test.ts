import { describe, expect, it } from "vitest";

import { snippetPlainText } from "./plainText";

describe("snippetPlainText", () => {
  it("fills each tab stop with its placeholder", () => {
    expect(snippetPlainText("HGETALL #{1:key}")).toBe("HGETALL key");
    expect(snippetPlainText("db.#{1:coll}.find(#{2:{}})#{0}")).toBe("db.coll.find({})");
  });

  it("drops bare tab stops and the final caret", () => {
    expect(snippetPlainText("SCAN #{1} MATCH #{2:pattern}#{0}")).toBe("SCAN  MATCH pattern");
  });

  it("leaves a ${param} alone — that is a query parameter, not a tab stop", () => {
    expect(snippetPlainText("GET ${key}")).toBe("GET ${key}");
  });
});
