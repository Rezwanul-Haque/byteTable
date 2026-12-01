// Run-history entries from the DynamoDB Query bar: the readable line the
// drawer shows for a Query, and the inputs that refill the bar when the entry
// is loaded back.

import type { HistoryEntry } from "../../workspaces/types";
import type { SortKeyOp } from "./api";

/** The Query bar's inputs, as typed — what a loaded entry refills. */
export interface DynamoQuerySeed {
  pk: string;
  sk?: string;
  sk2?: string;
  skOp?: SortKeyOp;
  /** GSI/LSI name; absent = the table's own key. */
  index?: string;
}

export interface DynamoQueryPayload {
  table: string;
  seed: DynamoQuerySeed;
}

/**
 * The drawer's line for a Query: the key condition as DynamoDB writes it, e.g.
 * `Query Orders WHERE pk = "u#1" AND begins_with(sk, "2024")`, with the index
 * after the table (`Orders.byStatus`) when one was used.
 */
export function dynamoQueryText(
  table: string,
  keys: { pk: string; sk?: string },
  seed: DynamoQuerySeed,
): string {
  let text =
    "Query " +
    table +
    (seed.index ? "." + seed.index : "") +
    " WHERE " +
    keys.pk +
    " = " +
    JSON.stringify(seed.pk);
  const sk = seed.sk?.trim();
  if (sk && seed.skOp && keys.sk) {
    text += " AND " + sortCondition(keys.sk, seed.skOp, sk, seed.sk2?.trim());
  }
  return text;
}

const OP_SYMBOL: Partial<Record<SortKeyOp, string>> = {
  eq: "=",
  lt: "<",
  lte: "<=",
  gt: ">",
  gte: ">=",
};

function sortCondition(name: string, op: SortKeyOp, v: string, v2: string | undefined): string {
  if (op === "begins_with") return "begins_with(" + name + ", " + JSON.stringify(v) + ")";
  if (op === "between") {
    return name + " BETWEEN " + JSON.stringify(v) + " AND " + JSON.stringify(v2 ?? "");
  }
  return name + " " + (OP_SYMBOL[op] ?? op) + " " + JSON.stringify(v);
}

const SORT_OPS: readonly SortKeyOp[] = ["eq", "lt", "lte", "gt", "gte", "begins_with", "between"];

/** The payload of a `dynamo-query` entry, or null if it is missing or malformed. */
export function dynamoQueryPayloadOf(entry: HistoryEntry): DynamoQueryPayload | null {
  const p = entry.payload as Partial<DynamoQueryPayload> | undefined;
  const seed = p?.seed as Partial<DynamoQuerySeed> | undefined;
  if (!p || typeof p.table !== "string" || !seed || typeof seed.pk !== "string") return null;
  const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : undefined);
  const skOp = SORT_OPS.includes(seed.skOp as SortKeyOp) ? seed.skOp : undefined;
  return {
    table: p.table,
    seed: {
      pk: seed.pk,
      ...(str(seed.sk) ? { sk: str(seed.sk) } : {}),
      ...(str(seed.sk2) ? { sk2: str(seed.sk2) } : {}),
      ...(skOp ? { skOp } : {}),
      ...(str(seed.index) ? { index: str(seed.index) } : {}),
    },
  };
}
