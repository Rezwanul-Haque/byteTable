import { describe, expect, it } from "vitest";

import { useRedisBrowseStore } from "./state";

const ws = "ws-focus-test";
/** The slice as stored (`ensure` hands back a fresh seed until a write). */
const slice = () => useRedisBrowseStore.getState().ensure(ws, 0);

describe("Redis tab focus", () => {
  it("counts every request to show one of its tabs, the active one included", () => {
    const s = useRedisBrowseStore.getState();
    const start = slice().focused ?? 0;
    s.openKeyTab(ws, 0, 0, "user:1", "string");
    const keyTab = slice().activeTabId;
    expect(slice().focused).toBe(start + 1);
    // Picking the same key again leaves the active tab as it was…
    s.openKeyTab(ws, 0, 0, "user:1", "string");
    expect(slice().activeTabId).toBe(keyTab);
    // …but still counts, so a hosted tab on screen steps aside.
    expect(slice().focused).toBe(start + 2);
  });

  it("does not count a refresh", () => {
    const s = useRedisBrowseStore.getState();
    const before = slice().focused;
    s.bumpVersion(ws, 0);
    expect(slice().focused).toBe(before);
  });
});
