import { describe, expect, it } from "vitest";

import { moveInRail, railDrop, railSiblings, type RailItem } from "./railOrder";

// a (a1, a2, a3), b, c (c1)
const items: RailItem[] = [
  { id: "a" },
  { id: "a1", parentId: "a" },
  { id: "a2", parentId: "a" },
  { id: "a3", parentId: "a" },
  { id: "b", parentId: null },
  { id: "c" },
  { id: "c1", parentId: "c" },
];
const ids = (list: RailItem[]) => list.map((w) => w.id).join(" ");

describe("railSiblings", () => {
  it("lists top-level workspaces, or the children of one parent", () => {
    expect(railSiblings(items, "b")).toEqual(["a", "b", "c"]);
    expect(railSiblings(items, "a2")).toEqual(["a1", "a2", "a3"]);
    expect(railSiblings(items, "gone")).toEqual([]);
  });
});

describe("moveInRail", () => {
  it("moves a parent together with its children", () => {
    expect(ids(moveInRail(items, "a", 1))).toBe("b a a1 a2 a3 c c1");
    expect(ids(moveInRail(items, "c", 0))).toBe("c c1 a a1 a2 a3 b");
  });

  it("reorders a child only within its parent", () => {
    expect(ids(moveInRail(items, "a1", 2))).toBe("a a2 a3 a1 b c c1");
    expect(ids(moveInRail(items, "a3", 0))).toBe("a a3 a1 a2 b c c1");
    expect(ids(moveInRail(items, "a1", 99))).toBe("a a2 a3 a1 b c c1");
  });

  it("returns the same array when nothing moves", () => {
    expect(moveInRail(items, "a", 0)).toBe(items);
    expect(moveInRail(items, "a", -1)).toBe(items);
    expect(moveInRail(items, "c", 3)).toBe(items);
    expect(moveInRail(items, "c1", 5)).toBe(items);
    expect(moveInRail(items, "gone", 0)).toBe(items);
  });

  it("never loses an item whose parent is missing", () => {
    const orphan = [{ id: "x", parentId: "gone" }, { id: "y" }];
    expect(ids(moveInRail(orphan, "y", 0))).toBe("y x");
  });
});

describe("railDrop", () => {
  const spans = [
    { top: 0, bottom: 40 },
    { top: 48, bottom: 88 },
    { top: 96, bottom: 136 },
  ];

  it("maps the pointer to a final position and a line in the gap", () => {
    expect(railDrop(spans, 0, 80)).toEqual({ to: 1, lineY: 92 });
    expect(railDrop(spans, 0, 500)).toEqual({ to: 2, lineY: 140 });
    expect(railDrop(spans, 2, -10)).toEqual({ to: 0, lineY: -4 });
    expect(railDrop(spans, 2, 30)).toEqual({ to: 1, lineY: 44 });
  });

  it("is null in the gaps either side of the dragged tile", () => {
    expect(railDrop(spans, 1, 50)).toBeNull();
    expect(railDrop(spans, 1, 100)).toBeNull();
  });
});
