import { describe, expect, it } from "vitest";

import { FEATURE_GROUPS, featureHtml, windowGroups } from "./catalog";
import { RECIPES } from "./recipes";

describe("feature catalog", () => {
  it("only names recipes that exist", () => {
    const missing = FEATURE_GROUPS.flatMap((g) => g.items)
      .map((i) => i.demo)
      .filter((d): d is string => !!d && !(d in RECIPES));
    expect(missing).toEqual([]);
  });

  it("has unique group ids", () => {
    const ids = FEATURE_GROUPS.map((g) => g.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("starts with Connect, the screen the demo opens on", () => {
    expect(FEATURE_GROUPS[0]?.id).toBe("connect");
  });

  it("keeps the group order in the drawer, runnable items first within each", () => {
    const groups = windowGroups();
    expect(groups.map((g) => g.id)).toEqual(FEATURE_GROUPS.map((g) => g.id));
    for (const g of groups) {
      const firstDesktop = g.items.findIndex((i) => !i.demo);
      if (firstDesktop >= 0) expect(g.items.slice(firstDesktop).some((i) => i.demo)).toBe(false);
    }
  });

  it("matches the v1 landing page's list: 151 features in 12 sections", () => {
    expect(FEATURE_GROUPS).toHaveLength(12);
    expect(FEATURE_GROUPS.reduce((n, g) => n + g.items.length, 0)).toBe(151);
  });

  it("renders a double-backtick span holding a backtick", () => {
    expect(featureHtml("terminal (``Ctrl+` ``)")).toBe("terminal (<code>Ctrl+`</code>)");
  });

  it("escapes HTML and renders code spans", () => {
    expect(featureHtml("a <b> & `⌘K`")).toBe("a &lt;b&gt; &amp; <code>⌘K</code>");
  });
});
