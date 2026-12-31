import { describe, expect, it } from "vitest";

import {
  firstToOpen,
  infoOf,
  listed,
  maxReplicas,
  nameProblem,
  takesEdits,
  writeTarget,
} from "./names";
import { CLUSTER } from "./testdata";

const info = (name: string) => infoOf(CLUSTER, name)!;

describe("what a name stands for", () => {
  it("adds up what is behind it", () => {
    expect(info("orders")).toMatchObject({ kind: "index", docs: 96, health: "yellow" });
    expect(info("logs")).toMatchObject({ kind: "stream", docs: 12, bytes: 2000 });
    // The closed index behind an alias counts for its size, not for documents.
    expect(info("all")).toMatchObject({ kind: "alias", docs: 96, bytes: 2000, closed: false });
    expect(info("products-v2").closed).toBe(true);
    // Through an alias to a data stream, down to its indices.
    expect(info("all-logs").indices).toHaveLength(2);
    expect(infoOf(CLUSTER, "nope")).toBeNull();
  });

  it("knows where a new document lands", () => {
    expect(writeTarget(info("products"))).toBe("products-v3");
    expect(writeTarget(info("all"))).toBeNull();
    expect(writeTarget(info("logs"))).toBe(".ds-logs-2");
    expect(writeTarget(info("orders"))).toBe("orders");
  });

  it("edits no document of a data stream, also through an alias", () => {
    expect(takesEdits(CLUSTER, info("orders"))).toBe(true);
    expect(takesEdits(CLUSTER, info("all"))).toBe(true);
    expect(takesEdits(CLUSTER, info("logs"))).toBe(false);
    expect(takesEdits(CLUSTER, info("all-logs"))).toBe(false);
  });
});

describe("the lists", () => {
  it("leave out hidden and system names until asked", () => {
    const names = (hidden: boolean, q = "") => {
      const l = listed(CLUSTER, q, hidden);
      return [l.streams, l.indices, l.aliases].map((x) => x.map((y) => y.name));
    };
    expect(names(false)).toEqual([
      ["logs"],
      ["orders", "products-v2", "products-v3"],
      ["all", "all-logs", "products"],
    ]);
    expect(names(true)[1]).toContain(".kibana_1");
    expect(names(true)[2]).toContain(".kibana");
    expect(names(false, "PROD")).toEqual([[], ["products-v2", "products-v3"], ["products"]]);
  });

  it("open on the index that holds the most", () => {
    expect(firstToOpen(CLUSTER)).toBe("orders");
    expect(firstToOpen({ ...CLUSTER, indices: [] })).toBe("logs");
    expect(firstToOpen({ ...CLUSTER, indices: [], streams: [] })).toBeNull();
  });
});

describe("rules", () => {
  it("places at most one replica fewer than there are data nodes", () => {
    expect(maxReplicas(CLUSTER)).toBe(2);
    expect(maxReplicas({ ...CLUSTER, health: null })).toBeNull();
  });

  it("checks a new index's name", () => {
    const p = (n: string) => nameProblem(CLUSTER, n);
    expect(p("orders-v2")).toBeNull();
    expect(p("")).toBeNull();
    expect(p("Orders")).toBe("case");
    expect(p("a b")).toBe("chars");
    expect(p("a:b")).toBe("chars");
    expect(["-a", "_a", "+a", ".a"].map(p)).toEqual(["start", "start", "start", "start"]);
    expect(p("é".repeat(128))).toBe("long");
    expect(["orders", "products", "logs"].map(p)).toEqual(["taken", "taken", "taken"]);
  });
});
