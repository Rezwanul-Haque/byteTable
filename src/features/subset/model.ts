// The masked copy's rules as the tab applies them. Pure.

import type { Kind, PlanColumn, Rule, Selection } from "./api";

export const TAKE = [10, 20, 50, 100] as const;
/** Rows per table of a whole-database copy; 0 is all of them. */
export const PER_TABLE = [100, 1000, 10_000, 0] as const;
/** Reading more rows than this in one go is confirmed first. */
export const BIG_READ = 50_000;

export const columnId = (c: Pick<PlanColumn, "table" | "col">): string => c.table + "." + c.col;

export const ruleOf = (c: PlanColumn, rules: Record<string, Rule>): Rule =>
  rules[columnId(c)] ?? c.defaultRule;

export interface ColumnSummary {
  /** Columns that will not hold their real values. */
  changed: PlanColumn[];
  /** Sensitive columns that will. */
  kept: PlanColumn[];
  sensitive: PlanColumn[];
}

export function summarise(columns: PlanColumn[], rules: Record<string, Rule>): ColumnSummary {
  const sensitive = columns.filter((c) => c.kind);
  return {
    changed: columns.filter((c) => ruleOf(c, rules) !== "keep"),
    kept: sensitive.filter((c) => ruleOf(c, rules) === "keep"),
    sensitive,
  };
}

/** What each column was shown as, to send with the copy. */
export function shownKinds(columns: PlanColumn[]): Record<string, Kind> {
  const out: Record<string, Kind> = {};
  for (const c of columns) if (c.kind) out[columnId(c)] = c.kind;
  return out;
}

/** The value a column's sample becomes under a rule. */
export function afterOf(c: PlanColumn, rule: Rule): string | null {
  if (rule === "fake") return c.fake;
  return rule === "blank" ? null : c.sample;
}

export interface Start {
  root: string;
  mode: "latest" | "where" | "whole";
  take: number;
  where: string;
  skip: string[];
  perTable: number;
}

/** The selection to plan, or null while there is nothing to ask yet. */
export function selectionOf(s: Start): Selection | null {
  if (s.mode === "whole") {
    return { root: "", take: s.perTable || null, filter: null, skip: s.skip, whole: true };
  }
  if (!s.root) return null;
  const filter = s.where.trim();
  if (s.mode === "where" && !filter) return null;
  return {
    root: s.root,
    take: s.mode === "latest" ? s.take : null,
    filter: s.mode === "where" ? filter : null,
    skip: s.skip,
    whole: false,
  };
}

/** The table to start from: the one asked for, `orders`, else the first. */
export function firstRoot(names: string[], asked?: string): string {
  if (asked && names.includes(asked)) return asked;
  return names.includes("orders") ? "orders" : (names[0] ?? "");
}
