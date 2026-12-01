import { describe, expect, it } from "vitest";

import { effectiveLiveSource } from "./live";

describe("effectiveLiveSource", () => {
  it("keeps the chosen source on a normal board", () => {
    expect(effectiveLiveSource("workspace", false)).toBe("workspace");
    expect(effectiveLiveSource("sample", false)).toBe("sample");
  });

  it("compares against nothing on a sketch-only board, whatever was stored", () => {
    expect(effectiveLiveSource("workspace", true)).toBe("none");
    expect(effectiveLiveSource("sample", true)).toBe("none");
    expect(effectiveLiveSource("none", true)).toBe("none");
  });
});
