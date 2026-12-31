import { describe, expect, it } from "vitest";

import { MAX_BARS, stepFor, STEPS } from "./histogram";
import { curl, searchBody, searchPath } from "./request";
import { FIELDS } from "./testdata";
import {
  closeTab,
  HOME,
  initialDocs,
  initialEsState,
  openCluster,
  openName,
  stage,
} from "./workspaceTabs";

describe("the search request", () => {
  it("sorts text through its keyword copy, and says a missing field's type for several indices", () => {
    const sort = { path: "customer.name", dir: "desc" } as const;
    expect(searchBody(null, sort, 25, 50, FIELDS, false)).toEqual({
      from: 25,
      size: 50,
      sort: [{ "customer.name.keyword": { order: "desc" } }],
      version: true,
      seq_no_primary_term: true,
      track_total_hits: true,
    });
    const several = searchBody(null, { path: "id", dir: "asc" }, 9900, 300, FIELDS, true);
    // Past 10,000 hits Elasticsearch refuses, so the last page is shorter.
    expect(several.size).toBe(100);
    expect(several.sort).toEqual([{ id: { order: "asc", unmapped_type: "long" } }]);
  });

  it("goes to one name, skipping closed indices when asked", () => {
    expect(searchPath("orders", false)).toBe("/orders/_search");
    expect(searchPath("all", true)).toBe("/all/_search?ignore_unavailable=true");
  });

  it("copies as curl without the secret", () => {
    const body = { query: { term: { name: "it's" } } };
    const s = curl("https://es:9200", "apiKey", "POST", "/orders/_search", body);
    expect(s).toContain("'https://es:9200/orders/_search'");
    expect(s).toContain("ApiKey $ES_API_KEY");
    expect(s).toContain("it'\\''s");
    expect(curl("http://h", "none", "GET", "/")).toBe("curl -X GET 'http://h/'");
    expect(curl("http://h", "basic", "GET", "/")).toContain('-u "$ES_USER:$ES_PASSWORD"');
  });
});

describe("the width of a slice", () => {
  const H = 3_600_000;
  it("is the narrowest that keeps the chart under its bars", () => {
    expect(stepFor(0, 0).interval).toBe("1m");
    expect(stepFor(0, 24 * H).interval).toBe("1h");
    expect(stepFor(0, 30 * 24 * H).interval).toBe("1d");
    expect(stepFor(0, 40 * 365 * 24 * H).interval).toBe("30d");
    for (const s of STEPS.slice(0, -1)) {
      // Whatever the offset from the epoch, never one bar too many.
      const step = stepFor(s.ms / 2, s.ms / 2 + s.ms * (MAX_BARS - 1));
      const bars = Math.floor((s.ms / 2 + s.ms * (MAX_BARS - 1)) / step.ms) + 1;
      expect(bars).toBeLessThanOrEqual(MAX_BARS);
    }
  });
});

describe("tabs", () => {
  it("keeps the home tab and gives a name one tab", () => {
    let s = initialEsState();
    s = { ...s, ...openName(s, "orders") };
    s = { ...s, ...openCluster(s) };
    s = { ...s, ...openName(s, "orders", "mapping") };
    expect(s.tabs.map((x) => x.id)).toEqual([HOME, "es-name-orders", "es-cluster"]);
    expect(s.activeId).toBe("es-name-orders");
    expect(s.tabs[1]!.view).toBe("mapping");
    expect(closeTab(s, HOME)).toEqual({});
    s = { ...s, ...closeTab(s, "es-name-orders") };
    expect(s.activeId).toBe(HOME);
    expect(s.tabs).toHaveLength(2);
  });

  it("starts a data stream on its last 24 hours, and an index on everything", () => {
    expect(initialDocs(FIELDS, true, 300).applied.text).toBe("created_at in the last 24h");
    const index = initialDocs(FIELDS, false, 300);
    expect(index.applied.query).toBeNull();
    expect(index.cols).toContain("items");
    expect(index.cols).not.toContain("items.sku");
  });
});

describe("staged edits", () => {
  const doc = { index: "orders", id: "1", routing: null, guard: { seqNo: 4, primaryTerm: 1 } };
  const stored = (path: string) => ({ status: "a", total: 5 })[path];
  it("keeps the version of the first edit, and drops a field set back", () => {
    let s = initialDocs(FIELDS, false, 300);
    s = { ...s, ...stage(s, doc, { status: "b" }, stored) };
    s = { ...s, failed: { "orders/1": "x" } };
    const later = { ...doc, guard: { seqNo: 9, primaryTerm: 1 } };
    s = { ...s, ...stage(s, later, { total: 6 }, stored) };
    expect(s.staged["orders/1"]).toMatchObject({
      guard: { seqNo: 4 },
      changes: { status: "b", total: 6 },
    });
    expect(s.failed).toEqual({});
    s = { ...s, ...stage(s, later, { status: "a", total: 5 }, stored) };
    expect(s.staged).toEqual({});
  });
});
