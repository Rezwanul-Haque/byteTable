import { describe, expect, it } from "vitest";

import { closeCsTab, initialCsTabs, KV_TAB_ID, type CsTab } from "./workspaceTabs";

const TABS: CsTab[] = [
  { id: KV_TAB_ID, kind: "kv" },
  { id: "a", kind: "nodes" },
  { id: "b", kind: "health" },
];

describe("the Consul tab strip", () => {
  it("opens on key-value, at the top folder", () => {
    const s = initialCsTabs();
    expect(s.tabs).toEqual([{ id: KV_TAB_ID, kind: "kv" }]);
    expect(s.activeId).toBe(KV_TAB_ID);
    expect([s.kvPath, s.kvSel]).toEqual(["", null]);
  });

  it("never closes the home tab", () => {
    expect(closeCsTab(TABS, KV_TAB_ID, KV_TAB_ID)).toEqual({ tabs: TABS, activeId: KV_TAB_ID });
  });

  it("moves to the tab before a closed active tab", () => {
    expect(closeCsTab(TABS, "b", "b")).toEqual({ tabs: TABS.slice(0, 2), activeId: "a" });
    expect(closeCsTab(TABS, "a", "a").activeId).toBe(KV_TAB_ID);
  });

  it("keeps the active tab when another one closes", () => {
    expect(closeCsTab(TABS, "b", "a")).toEqual({ tabs: [TABS[0], TABS[2]], activeId: "b" });
    expect(closeCsTab(TABS, "b", "nope").tabs).toEqual(TABS);
  });
});
