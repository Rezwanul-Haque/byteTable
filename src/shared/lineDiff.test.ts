import { describe, expect, it } from "vitest";

import { diffLines, review } from "./lineDiff";

describe("review", () => {
  it("lists only the changed lines and counts the rest", () => {
    expect(review("a\nb\nc\nd", "a\nB\nc\nd")).toEqual({
      rows: [
        { t: "same", n: 1 },
        { t: "gone", line: 2, text: "b" },
        { t: "came", line: 2, text: "B" },
        { t: "same", n: 2 },
      ],
      moreGone: 0,
      moreCame: 0,
    });
  });

  it("keeps scattered changes apart instead of listing the lines between them", () => {
    const before = ["a", "b", "c", "d", "e", "f"].join("\n");
    const after = ["a", "B", "c", "d", "E", "f"].join("\n");
    expect(
      review(before, after).rows.map((r) => (r.t === "same" ? "=" + r.n : r.t + r.line)),
    ).toEqual(["=1", "gone2", "came2", "=2", "gone5", "came5", "=1"]);
  });

  it("handles an added line and a removed line", () => {
    expect(review("a\nc", "a\nb\nc").rows).toEqual([
      { t: "same", n: 1 },
      { t: "came", line: 2, text: "b" },
      { t: "same", n: 1 },
    ]);
    expect(review("a\nb\nc", "a\nc").rows[1]).toEqual({ t: "gone", line: 2, text: "b" });
  });

  it("counts what is past the cap", () => {
    const before = Array.from({ length: 20 }, (_, i) => "old" + i).join("\n");
    const after = Array.from({ length: 16 }, (_, i) => "new" + i).join("\n");
    const r = review(before, after, 14);
    expect(r.rows.filter((x) => x.t === "gone")).toHaveLength(14);
    expect(r.rows.filter((x) => x.t === "came")).toHaveLength(14);
    expect([r.moreGone, r.moreCame]).toEqual([6, 2]);
  });

  it("is one unchanged run for equal texts", () => {
    expect(review("a\nb", "a\nb").rows).toEqual([{ t: "same", n: 2 }]);
  });
});

describe("diffLines", () => {
  it("pairs a removed run with an added run as changed lines", () => {
    const rows = diffLines("a\nb\nc", "a\nB\nc");
    expect(rows.map((r) => r.t)).toEqual(["same", "chg", "same"]);
    expect(rows[1]).toEqual({ t: "chg", a: "b", an: 2, b: "B", bn: 2 });
  });

  it("keeps the extra lines of an uneven change as added or removed", () => {
    expect(diffLines("a\nx\ny\nz", "a\nq\nz").map((r) => r.t)).toEqual([
      "same",
      "chg",
      "del",
      "same",
    ]);
    expect(diffLines("a\nz", "a\np\nq\nz").map((r) => r.t)).toEqual(["same", "add", "add", "same"]);
  });

  it("numbers each side on its own", () => {
    const rows = diffLines("a\nb", "x\na\nb");
    expect(rows[0]).toEqual({ t: "add", b: "x", bn: 1 });
    expect(rows[1]).toEqual({ t: "same", a: "a", b: "a", an: 1, bn: 2 });
  });
});
