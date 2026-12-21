import { describe, expect, it } from "vitest";

import { collapseSame, compare, diffFields, diffLines, flatten } from "./kvDiff";

describe("collapseSame", () => {
  it("keeps two lines of context and counts what it hides", () => {
    const left = Array.from({ length: 12 }, (_, i) => "l" + i).join("\n");
    const right = left.replace("l6", "CHANGED");
    const shown = collapseSame(diffLines(left, right));
    expect(shown.map((r) => (r.t === "gap" ? "gap" + r.n : r.t))).toEqual([
      "gap4",
      "same",
      "same",
      "chg",
      "same",
      "same",
      "gap3",
    ]);
  });

  it("collapses everything when nothing differs", () => {
    expect(collapseSame(diffLines("a\nb", "a\nb"))).toEqual([{ t: "gap", n: 2 }]);
  });
});

describe("flatten / diffFields", () => {
  it("flattens to paths, marking empty containers", () => {
    expect(flatten({ a: { b: [1, { c: "x" }] }, d: {}, e: [] })).toEqual({
      "a.b[0]": "1",
      "a.b[1].c": '"x"',
      d: "{}",
      e: "[]",
    });
    expect(flatten(5)).toEqual({ "(top)": "5" });
  });

  it("lists settings that differ, sorted by path", () => {
    expect(diffFields({ a: 1, b: 2, c: { d: true } }, { b: 3, c: { d: true }, e: "x" })).toEqual([
      { path: "a", t: "del", a: "1" },
      { path: "b", t: "chg", a: "2", b: "3" },
      { path: "e", t: "add", b: '"x"' },
    ]);
  });
});

describe("compare", () => {
  it("says two JSON values in a different order are the same settings", () => {
    const c = compare('{"a":1,"b":2}', '{ "b": 2, "a": 1 }');
    expect(c.bothJson).toBe(true);
    expect(c.fields).toEqual([]);
    expect(c.verdict).toEqual({ kind: "sameSettings" });
  });

  it("says identical values are the same", () => {
    expect(compare('{"a":1}', '{"a":1}').verdict).toEqual({ kind: "same" });
    expect(compare("x\ny", "x\ny").verdict).toEqual({ kind: "same" });
  });

  it("counts settings for JSON and lines for anything else", () => {
    expect(compare('{\n"a":1,\n"b":2\n}', '{\n"a":9,\n"b":2\n}').verdict).toEqual({
      kind: "settings",
      count: 1,
      lines: 1,
    });
    const text = compare("a\nb", "a\nc");
    expect(text.bothJson).toBe(false);
    expect(text.verdict).toEqual({ kind: "lines", count: 1 });
  });

  it("does not compare by setting when one side is not a JSON container", () => {
    expect(compare("12", "13").bothJson).toBe(false);
    expect(compare('{"a":1}', "not json").bothJson).toBe(false);
  });
});
