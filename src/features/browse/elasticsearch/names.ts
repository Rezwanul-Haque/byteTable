// What a name stands for: an index, a data stream or an alias, with the totals
// of what is behind it, and which names a new index may have. Pure.

import type { AliasInfo, Health, IndexInfo, Overview, StreamInfo } from "./api";

export type Kind = "index" | "stream" | "alias";

export const KIND_ICON: Record<Kind, string> = {
  index: "table_rows",
  stream: "stream",
  alias: "alt_route",
};

/** One openable name, with everything behind it added up. */
export interface NameInfo {
  name: string;
  kind: Kind;
  /** The indices behind it, oldest first for a data stream. */
  indices: IndexInfo[];
  /** Only an index of its own is closed; an alias skips the closed ones. */
  closed: boolean;
  /** Null when no index behind it has a count to show. */
  docs: number | null;
  bytes: number | null;
  /** The worst health among the open ones. */
  health: Health | null;
  stream?: StreamInfo;
  alias?: AliasInfo;
}

const sum = (values: (number | null)[]): number | null => {
  const known = values.filter((v): v is number => v !== null);
  return known.length ? known.reduce((a, b) => a + b, 0) : null;
};

const RANK: Record<Health, number> = { green: 0, yellow: 1, red: 2 };

export function worstHealth(list: readonly IndexInfo[]): Health | null {
  let worst: Health | null = null;
  for (const i of list) {
    if (i.open && i.health && (worst === null || RANK[i.health] > RANK[worst])) worst = i.health;
  }
  return worst;
}

/** The concrete indices behind an index or a data stream. */
function behind(all: Overview, name: string): IndexInfo[] {
  const names = all.streams.find((s) => s.name === name)?.indices ?? [name];
  return names.flatMap((n) => all.indices.find((i) => i.name === n) ?? []);
}

/** What `name` is, or null when nothing has it (any more). */
export function infoOf(all: Overview, name: string): NameInfo | null {
  const index = all.indices.find((i) => i.name === name);
  const stream = all.streams.find((s) => s.name === name);
  const alias = all.aliases.find((a) => a.name === name);
  if (!index && !stream && !alias) return null;
  const indices =
    index || stream ? behind(all, name) : alias!.targets.flatMap((x) => behind(all, x.name));
  const open = indices.filter((i) => i.open);
  return {
    name,
    kind: index ? "index" : stream ? "stream" : "alias",
    indices,
    closed: !!index && !index.open,
    docs: sum(open.map((i) => i.docs)),
    bytes: sum(indices.map((i) => i.bytes)),
    health: worstHealth(indices),
    ...(stream && !index ? { stream } : {}),
    ...(alias && !index && !stream ? { alias } : {}),
  };
}

/** The index a data stream writes to: its newest. */
export const writeIndexOf = (stream: StreamInfo): string | undefined => stream.indices.at(-1);

/** Where a new document sent to `info` lands, or null when it is refused: an
 *  alias over several indices needs one of them marked for writes. */
export function writeTarget(info: NameInfo): string | null {
  if (info.stream) return writeIndexOf(info.stream) ?? null;
  if (info.alias) {
    const { targets } = info.alias;
    return (
      (targets.find((x) => x.write) ?? (targets.length === 1 ? targets[0] : null))?.name ?? null
    );
  }
  return info.name;
}

/** Whether documents reached through this name can be edited. A data stream
 *  only takes new ones, also when an alias points at it. */
export function takesEdits(all: Overview, info: NameInfo): boolean {
  if (info.kind === "stream") return false;
  if (!info.alias) return true;
  return !info.alias.targets.some((x) => all.streams.some((s) => s.name === x.name));
}

/** Aliases of one index. */
export const aliasesOf = (all: Overview, index: string): AliasInfo[] =>
  all.aliases.filter((a) => a.targets.some((x) => x.name === index));

/** An alias every target of which is hidden is one Kibana or Elasticsearch made. */
export function aliasHidden(all: Overview, alias: AliasInfo): boolean {
  if (alias.name.startsWith(".")) return true;
  const info = infoOf(all, alias.name);
  return !!info && info.indices.length > 0 && info.indices.every((i) => i.hidden && !i.stream);
}

/** What the sidebar and the home tab list. */
export function listed(all: Overview, filter: string, hidden: boolean) {
  const q = filter.trim().toLowerCase();
  const has = (n: string) => !q || n.toLowerCase().includes(q);
  const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);
  return {
    streams: all.streams
      .filter((s) => (hidden || (!s.hidden && !s.system)) && has(s.name))
      .sort(byName),
    indices: all.indices
      .filter((i) => (hidden || (!i.hidden && !i.system)) && has(i.name))
      .sort(byName),
    aliases: all.aliases
      .filter((a) => (hidden || !aliasHidden(all, a)) && has(a.name))
      .sort(byName),
  };
}

/** The index a new workspace opens beside the home tab: the open one that holds
 *  the most, else a data stream. */
export function firstToOpen(all: Overview): string | null {
  const { indices, streams } = listed(all, "", false);
  const open = indices.filter((i) => i.open);
  const most = open.reduce<IndexInfo | undefined>(
    (best, i) => (!best || (i.docs ?? 0) > (best.docs ?? 0) ? i : best),
    undefined,
  );
  return most?.name ?? streams[0]?.name ?? null;
}

/** Two copies of a shard never share a node, so an index can place at most one
 *  replica fewer than there are data nodes. Null when health may not be read. */
export function maxReplicas(all: Overview): number | null {
  return all.health ? Math.max(0, all.health.dataNodes - 1) : null;
}

/** Why a new index may not be called `name`, or null. */
export type NameProblem = "case" | "chars" | "start" | "long" | "taken";

export function nameProblem(all: Overview | null, name: string): NameProblem | null {
  if (!name) return null;
  if (name !== name.toLowerCase()) return "case";
  if (/[\\/*?"<>| ,#:]/.test(name)) return "chars";
  if (/^[-_+.]/.test(name)) return "start";
  if (new TextEncoder().encode(name).length > 255) return "long";
  if (all && infoOf(all, name)) return "taken";
  return null;
}
