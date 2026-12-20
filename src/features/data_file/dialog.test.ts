// Pasted text as a file. The naming rule is the part worth pinning down: it is
// what the workspace tab, the scratch table and the Save As default all inherit.

import { describe, expect, it } from "vitest";

import { pastedFile } from "./dialog";

describe("pastedFile", () => {
  it("names comma-separated text pasted.csv and keeps it path-less", () => {
    const text = "id,name\n1,ada\n2,grace\n";
    expect(pastedFile(text)).toEqual({ name: "pasted.csv", path: null, size: 22, text });
  });

  it("names a spreadsheet copy (tab-separated) pasted.tsv", () => {
    expect(pastedFile("id\tname\n1\tada\n2\tgrace\n").name).toBe("pasted.tsv");
  });

  it("reports the size in bytes, not characters", () => {
    expect(pastedFile("name\nզ\n").size).toBe(8);
  });

  it("keeps the text verbatim, leading blank lines and all", () => {
    const text = "\n\na;b\n1;2\n";
    expect(pastedFile(text).text).toBe(text);
  });

  it("rejects an empty or whitespace-only clipboard", () => {
    expect(() => pastedFile("")).toThrow();
    expect(() => pastedFile(" \n\t ")).toThrow();
  });
});
