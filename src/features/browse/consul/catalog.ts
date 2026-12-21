// Pure logic for the Consul catalog views: health rollups, intention
// resolution and the DNS names Consul answers.

import type { CheckStatus, HealthCheck, Intention, ServiceInstance } from "./api";

export const RANK: Record<CheckStatus, number> = { passing: 0, warning: 1, critical: 2 };

export const worst = (a: CheckStatus, b: CheckStatus): CheckStatus => (RANK[b] > RANK[a] ? b : a);

export const STATUS_ICON: Record<CheckStatus, string> = {
  passing: "check_circle",
  warning: "warning",
  critical: "error",
};

export const STATUS_COLOR: Record<CheckStatus, string> = {
  passing: "var(--accent)",
  warning: "var(--warn)",
  critical: "var(--danger)",
};

export type StatusCounts = Record<CheckStatus, number>;

const zero = (): StatusCounts => ({ passing: 0, warning: 0, critical: 0 });

export interface Rollup {
  counts: StatusCounts;
  status: CheckStatus;
  total: number;
}

/** Counts and the worst status over a set of checks. */
export function rollup(checks: readonly HealthCheck[]): Rollup {
  const counts = zero();
  let status: CheckStatus = "passing";
  for (const c of checks) {
    counts[c.status]++;
    status = worst(status, c.status);
  }
  return { counts, status, total: checks.length };
}

/** Each service's checks, rolled up. A service with no check is absent: it has
 *  nothing that could fail. */
export function serviceRollups(checks: readonly HealthCheck[]): Map<string, Rollup> {
  const by = new Map<string, HealthCheck[]>();
  for (const c of checks) {
    if (!c.serviceName) continue;
    const list = by.get(c.serviceName);
    if (list) list.push(c);
    else by.set(c.serviceName, [c]);
  }
  return new Map([...by].map(([name, list]) => [name, rollup(list)]));
}

/** Checks that are not passing, worst first, then by service. */
export function failing(checks: readonly HealthCheck[]): HealthCheck[] {
  return checks
    .filter((c) => c.status !== "passing")
    .sort((a, b) => RANK[b.status] - RANK[a.status] || a.serviceName.localeCompare(b.serviceName));
}

export type HealthFilter = "failing" | "critical" | "warning" | "passing" | "any";

/** The checks a filter and a search text leave, worst first. */
export function filterChecks(
  checks: readonly HealthCheck[],
  filter: HealthFilter,
  text: string,
): HealthCheck[] {
  const q = text.trim().toLowerCase();
  return checks
    .filter((c) =>
      filter === "any" ? true : filter === "failing" ? c.status !== "passing" : c.status === filter,
    )
    .filter(
      (c) =>
        !q ||
        (c.name + " " + c.serviceName + " " + c.node + " " + c.output).toLowerCase().includes(q),
    )
    .sort((a, b) => RANK[b.status] - RANK[a.status] || a.serviceName.localeCompare(b.serviceName));
}

// -- intentions --------------------------------------------------------------

export interface Resolution {
  /** `null` for an L7 rule, which decides per request. */
  action: "allow" | "deny" | null;
  /** The rule that decides, or null when none matches. */
  rule: Intention | null;
  why: "none" | "default" | "wildcardSource" | "wildcardDestination" | "explicit";
  /** Rules that also match but lose. */
  shadowed: Intention[];
}

/**
 * Which intention decides whether `src` may call `dst`. Consul resolves by
 * precedence, not list order: an exact source and destination beats a wildcard
 * on either side, which beats the catch-all. With no match the cluster's
 * default policy applies, which this view cannot see.
 */
export function resolveIntention(
  intentions: readonly Intention[],
  src: string,
  dst: string,
): Resolution {
  const matches = intentions.filter(
    (i) =>
      (i.source === src || i.source === "*") && (i.destination === dst || i.destination === "*"),
  );
  if (!matches.length) return { action: null, rule: null, why: "none", shadowed: [] };
  const score = (i: Intention) => (i.source === "*" ? 0 : 2) + (i.destination === "*" ? 0 : 1);
  const sorted = matches.slice().sort((a, b) => b.precedence - a.precedence || score(b) - score(a));
  const best = sorted[0]!;
  return {
    action: best.action ?? null,
    rule: best,
    why:
      best.source === "*" && best.destination === "*"
        ? "default"
        : best.source === "*"
          ? "wildcardSource"
          : best.destination === "*"
            ? "wildcardDestination"
            : "explicit",
    shadowed: sorted.slice(1),
  };
}

/** The services intentions name, sorted. Wildcards are not services. */
export function meshNames(intentions: readonly Intention[]): string[] {
  const names = new Set<string>();
  for (const i of intentions) {
    if (i.source !== "*") names.add(i.source);
    if (i.destination !== "*") names.add(i.destination);
  }
  return [...names].sort((a, b) => a.localeCompare(b));
}

// -- DNS ---------------------------------------------------------------------

export type DnsQuery =
  | { ok: true; kind: "service"; target: string; tag?: string; dc?: string }
  | { ok: true; kind: "node"; target: string; dc?: string }
  | { ok: false };

/** Read a Consul DNS name: `[tag.]<service>.service[.<dc>].consul` or
 *  `<node>.node[.<dc>].consul`. */
export function parseDnsName(name: string): DnsQuery {
  const m = /^(?:([\w-]+)\.)?([\w-]+)\.(service|node)(?:\.([\w-]+))?\.consul$/.exec(
    name.trim().toLowerCase().replace(/\.$/, ""),
  );
  if (!m) return { ok: false };
  const [, tag, target, kind, dc] = m;
  if (kind === "node") {
    // A node name has no tag: "a.b.node.consul" is not a name Consul answers.
    if (tag) return { ok: false };
    return { ok: true, kind: "node", target: target!, ...(dc ? { dc } : {}) };
  }
  return {
    ok: true,
    kind: "service",
    target: target!,
    ...(tag ? { tag } : {}),
    ...(dc ? { dc } : {}),
  };
}

export interface DnsAnswer {
  /** What DNS returns: instances that are not critical (and carry the tag). */
  records: ServiceInstance[];
  /** What it withholds, and why. */
  withheld: { instance: ServiceInstance; why: "critical" | "tag" }[];
}

/** What Consul DNS answers for a service: it withholds critical instances, and
 *  with a tag, instances that lack it. */
export function dnsAnswer(instances: readonly ServiceInstance[], tag?: string): DnsAnswer {
  const records: ServiceInstance[] = [];
  const withheld: DnsAnswer["withheld"] = [];
  for (const instance of instances) {
    if (instance.status === "critical") withheld.push({ instance, why: "critical" });
    else if (tag && !instance.tags.map((t) => t.toLowerCase()).includes(tag)) {
      withheld.push({ instance, why: "tag" });
    } else records.push(instance);
  }
  return { records, withheld };
}

/** The first part of a long id, for a table cell. */
export const shortId = (id: string, n = 18): string => (id.length > n ? id.slice(0, n) + "…" : id);
