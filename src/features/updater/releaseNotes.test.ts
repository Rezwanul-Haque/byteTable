import { describe, expect, it } from "vitest";

import { formatReleaseDate, isOlderVersion, parseNotes } from "./releaseNotes";

describe("parseNotes", () => {
  it("reads headings, bullets, rules and paragraphs", () => {
    const body = "## What's changed\n### Added\n- feat: one\n* two\n\n---\nDownload below.";
    expect(parseNotes(body)).toEqual([
      { kind: "h", text: "What's changed" },
      { kind: "h", text: "Added" },
      { kind: "ul", items: ["feat: one", "two"] },
      { kind: "hr", text: "" },
      { kind: "p", text: "Download below." },
    ]);
  });

  it("returns nothing for an empty body", () => {
    expect(parseNotes("")).toEqual([]);
  });
});

describe("isOlderVersion", () => {
  it("compares numerically, not lexically", () => {
    expect(isOlderVersion("0.0.9", "0.0.10")).toBe(true);
    expect(isOlderVersion("0.0.10", "0.0.9")).toBe(false);
  });

  it("is false when equal or ahead", () => {
    expect(isOlderVersion("0.0.43", "0.0.43")).toBe(false);
    expect(isOlderVersion("v0.1.0", "0.0.43")).toBe(false);
  });

  it("ignores a leading v, pre-release suffixes and missing parts", () => {
    expect(isOlderVersion("v0.0.42", "v0.0.43")).toBe(true);
    expect(isOlderVersion("0.0.43-beta.1", "0.0.44")).toBe(true);
    expect(isOlderVersion("1.2", "1.2.0")).toBe(false);
  });

  it("never reports an unparseable version as older", () => {
    expect(isOlderVersion("dev", "0.0.43")).toBe(false);
    expect(isOlderVersion("0.0.43", "")).toBe(false);
  });
});

describe("formatReleaseDate", () => {
  it("passes through null and unparseable input", () => {
    expect(formatReleaseDate(null)).toBeNull();
    expect(formatReleaseDate("not a date")).toBe("not a date");
  });

  it("formats RFC 3339 dates", () => {
    expect(formatReleaseDate("2026-11-20T09:00:00Z")).toMatch(/2026/);
  });
});
