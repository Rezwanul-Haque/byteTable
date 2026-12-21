import { describe, expect, it } from "vitest";

import type { HealthCheck, Intention, ServiceInstance } from "./api";
import {
  dnsAnswer,
  failing,
  filterChecks,
  meshNames,
  parseDnsName,
  resolveIntention,
  rollup,
  serviceRollups,
  shortId,
  worst,
} from "./catalog";

const check = (over: Partial<HealthCheck>): HealthCheck => ({
  id: "c",
  node: "n1",
  name: "check",
  status: "passing",
  output: "",
  notes: "",
  serviceId: "",
  serviceName: "",
  checkType: "",
  interval: "",
  ...over,
});

const CHECKS = [
  check({ id: "serf", node: "n1" }),
  check({ id: "a", serviceName: "web", status: "passing" }),
  check({ id: "b", serviceName: "web", status: "warning", output: "slow upstream" }),
  check({ id: "c", serviceName: "api", status: "critical", node: "n2" }),
  check({ id: "d", serviceName: "api", status: "passing" }),
];

describe("health", () => {
  it("picks the worse status", () => {
    expect(worst("passing", "warning")).toBe("warning");
    expect(worst("critical", "warning")).toBe("critical");
  });

  it("rolls checks up", () => {
    expect(rollup(CHECKS)).toEqual({
      counts: { passing: 3, warning: 1, critical: 1 },
      status: "critical",
      total: 5,
    });
    expect(rollup([]).status).toBe("passing");
  });

  it("rolls up per service, leaving node checks out", () => {
    const by = serviceRollups(CHECKS);
    expect([...by.keys()].sort()).toEqual(["api", "web"]);
    expect(by.get("web")!.status).toBe("warning");
    expect(by.get("api")!.counts).toEqual({ passing: 1, warning: 0, critical: 1 });
  });

  it("lists failing checks worst first", () => {
    expect(failing(CHECKS).map((c) => c.id)).toEqual(["c", "b"]);
  });

  it("filters by status and by text", () => {
    expect(filterChecks(CHECKS, "failing", "").map((c) => c.id)).toEqual(["c", "b"]);
    expect(filterChecks(CHECKS, "passing", "").length).toBe(3);
    expect(filterChecks(CHECKS, "any", "UPSTREAM").map((c) => c.id)).toEqual(["b"]);
    expect(filterChecks(CHECKS, "any", "n2").map((c) => c.id)).toEqual(["c"]);
    expect(filterChecks(CHECKS, "critical", "web")).toEqual([]);
  });
});

const rule = (source: string, destination: string, action: "allow" | "deny", precedence: number) =>
  ({ source, destination, action, precedence, description: "" }) satisfies Intention;

describe("intentions", () => {
  const RULES = [
    rule("*", "*", "deny", 5),
    rule("*", "payments", "deny", 8),
    rule("checkout", "payments", "allow", 9),
    rule("web", "*", "allow", 6),
  ];

  it("lets the exact rule win over wildcards", () => {
    const r = resolveIntention(RULES, "checkout", "payments");
    expect(r.action).toBe("allow");
    expect(r.why).toBe("explicit");
    expect(r.shadowed.map((s) => s.precedence)).toEqual([8, 5]);
  });

  it("falls to a wildcard rule, then to the catch-all", () => {
    expect(resolveIntention(RULES, "web", "payments")).toMatchObject({
      action: "deny",
      why: "wildcardSource",
    });
    expect(resolveIntention(RULES, "web", "search")).toMatchObject({
      action: "allow",
      why: "wildcardDestination",
    });
    expect(resolveIntention(RULES, "api", "search")).toMatchObject({
      action: "deny",
      why: "default",
    });
  });

  it("says when no rule matches", () => {
    expect(resolveIntention([rule("a", "b", "allow", 9)], "x", "y")).toEqual({
      action: null,
      rule: null,
      why: "none",
      shadowed: [],
    });
  });

  it("reports an L7 rule as undecided", () => {
    const l7: Intention = { source: "a", destination: "b", precedence: 9, description: "" };
    expect(resolveIntention([l7], "a", "b")).toMatchObject({ action: null, why: "explicit" });
  });

  it("names the services intentions mention", () => {
    expect(meshNames(RULES)).toEqual(["checkout", "payments", "web"]);
  });
});

const instance = (
  id: string,
  status: ServiceInstance["status"],
  tags: string[] = [],
): ServiceInstance => ({
  id,
  service: "checkout",
  node: "n1",
  address: "10.0.0.1",
  port: 8080,
  tags,
  status,
  kind: "",
  checks: [],
});

describe("DNS", () => {
  it("reads service and node names", () => {
    expect(parseDnsName("checkout.service.consul")).toEqual({
      ok: true,
      kind: "service",
      target: "checkout",
    });
    expect(parseDnsName("Canary.Checkout.service.dc2.consul.")).toEqual({
      ok: true,
      kind: "service",
      target: "checkout",
      tag: "canary",
      dc: "dc2",
    });
    expect(parseDnsName("server-1.node.consul")).toEqual({
      ok: true,
      kind: "node",
      target: "server-1",
    });
  });

  it("refuses anything else", () => {
    expect(parseDnsName("checkout.consul")).toEqual({ ok: false });
    expect(parseDnsName("example.com")).toEqual({ ok: false });
    expect(parseDnsName("a.b.node.consul")).toEqual({ ok: false });
  });

  it("withholds critical instances and those without the tag", () => {
    const all = [
      instance("a", "passing", ["v2", "Canary"]),
      instance("b", "warning", ["v2"]),
      instance("c", "critical", ["canary"]),
    ];
    expect(dnsAnswer(all).records.map((i) => i.id)).toEqual(["a", "b"]);
    const tagged = dnsAnswer(all, "canary");
    expect(tagged.records.map((i) => i.id)).toEqual(["a"]);
    expect(tagged.withheld.map((w) => [w.instance.id, w.why])).toEqual([
      ["b", "tag"],
      ["c", "critical"],
    ]);
  });
});

describe("shortId", () => {
  it("cuts a long id", () => {
    expect(shortId("0123456789abcdefghij")).toBe("0123456789abcdefgh…");
    expect(shortId("short")).toBe("short");
  });
});
