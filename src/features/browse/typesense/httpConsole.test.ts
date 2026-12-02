import { describe, expect, it } from "vitest";

import { httpWriteNote } from "./httpConsole";

describe("httpWriteNote", () => {
  it("lists a write with its method, path and body", () => {
    expect(
      httpWriteNote({
        method: "post",
        path: "/collections/products/documents",
        body: '{"id":"1"}',
      }),
    ).toBe('POST /collections/products/documents {"id":"1"}');
    expect(httpWriteNote({ method: "DELETE", path: "/collections/p/documents/1" })).toBe(
      "DELETE /collections/p/documents/1",
    );
  });

  it("leaves reads alone, searches sent as POST included", () => {
    expect(httpWriteNote({ method: "GET", path: "/collections" })).toBeNull();
    expect(httpWriteNote({ method: "POST", path: "/multi_search", body: "{}" })).toBeNull();
    expect(
      httpWriteNote({ method: "POST", path: "/collections/p/documents/search?q=a" }),
    ).toBeNull();
  });

  it("cuts a long body short", () => {
    const note = httpWriteNote({ method: "PUT", path: "/x", body: "a".repeat(1000) }) ?? "";
    expect(note.length).toBeLessThan(420);
    expect(note.endsWith("…")).toBe(true);
  });
});
