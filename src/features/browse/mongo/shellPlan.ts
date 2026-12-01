// What a mongosh line asks for, before anything runs. Shared by the docked
// mongosh shell and MongoDB notebook cells, so both accept exactly the same
// commands: find (with its cursor chain), findOne, count/countDocuments,
// aggregate, getIndexes, plus the shell's own `show dbs` / `show collections` /
// `use <db>` / help / clear. Every one of them reads — the shell runs no writes.
//
// Pure: parsing errors come back as a plan (`kind: "error"`), never thrown.

import { t } from "../../../shared/i18n";
import type { FindRequest } from "./api";
import { shellCalls, shellJson } from "./helpers";

export type ShellPlan =
  | { kind: "help" }
  | { kind: "clear" }
  | { kind: "showDbs" }
  | { kind: "showCollections" }
  | { kind: "use"; db: string }
  | { kind: "find"; coll: string; req: FindRequest }
  | { kind: "findCount"; coll: string; filter: unknown }
  | { kind: "findOne"; coll: string; filter: unknown; projection: unknown }
  | { kind: "count"; coll: string; filter: unknown }
  | { kind: "aggregate"; coll: string; pipeline: unknown[] }
  | { kind: "getIndexes"; coll: string }
  | { kind: "error"; message: string };

/** The most a `.limit(n)` may ask for, so a typo can't pull a whole collection. */
export const FIND_LIMIT_MAX = 1000;

/** Chained calls that only shape the output, which a table already does. */
const cosmetic = (name: string) => name === "pretty" || name === "toArray";

/**
 * Plan one mongosh line. `defaultLimit` is what a bare `find` returns: the
 * shell shows 20 like mongosh; a notebook cell, which keeps its rows, more.
 */
export function planShellCommand(raw: string, defaultLimit = 20): ShellPlan {
  const cmd = raw.trim();
  const low = cmd.toLowerCase().replace(/;$/, "");
  if (low === "help") return { kind: "help" };
  if (low === "cls" || low === "clear") return { kind: "clear" };
  if (low === "show dbs" || low === "show databases") return { kind: "showDbs" };
  if (/^use\s+\w+/.test(low)) return { kind: "use", db: cmd.split(/\s+/)[1] ?? "" };
  if (low === "show collections" || low === "db.getcollectionnames()") {
    return { kind: "showCollections" };
  }
  const chain = shellCalls(cmd);
  if (!chain)
    return { kind: "error", message: "SyntaxError: try db.<collection>.find({…}) or 'help'" };
  try {
    const coll = chain.coll;
    const [first, ...rest] = chain.calls;
    const op = first?.name ?? "";
    const parseArg = (s: string | undefined): unknown => (s?.trim() ? shellJson(s) : undefined);
    const arg = (k: number): unknown => parseArg(first?.args[k]);
    if (op !== "find") {
      const bad = rest.find((c) => !cosmetic(c.name));
      if (bad) return { kind: "error", message: t("mongo.shell.badChain", { name: bad.name, op }) };
    }
    switch (op) {
      case "find": {
        // Cursor modifiers, as mongosh chains them.
        const req: FindRequest = { filter: arg(0) ?? {}, projection: arg(1), limit: defaultLimit };
        let count = false;
        for (const c of rest) {
          const v = parseArg(c.args[0]);
          if (c.name === "sort") req.sort = v;
          else if (c.name === "limit")
            req.limit = Math.min(Math.max(Number(v) || defaultLimit, 1), FIND_LIMIT_MAX);
          else if (c.name === "skip") req.skip = Math.max(Number(v) || 0, 0);
          else if (c.name === "projection") req.projection = v;
          else if (c.name === "count" || c.name === "countDocuments") count = true;
          else if (!cosmetic(c.name))
            return { kind: "error", message: t("mongo.shell.badChain", { name: c.name, op }) };
        }
        return count
          ? { kind: "findCount", coll, filter: req.filter }
          : { kind: "find", coll, req };
      }
      case "findOne":
        return { kind: "findOne", coll, filter: arg(0) ?? {}, projection: arg(1) };
      case "countDocuments":
      case "count":
        return { kind: "count", coll, filter: arg(0) ?? {} };
      case "aggregate":
        return { kind: "aggregate", coll, pipeline: (arg(0) as unknown[]) ?? [] };
      case "getIndexes":
        return { kind: "getIndexes", coll };
      default:
        return { kind: "error", message: t("mongo.shell.unsupported", { op }) };
    }
  } catch (e) {
    // shellJson: an argument that does not parse says what is wrong.
    return { kind: "error", message: e instanceof Error ? e.message : String(e) };
  }
}
