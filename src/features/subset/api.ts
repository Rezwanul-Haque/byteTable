// Typed invoke() wrappers for the masked copy, mirroring the Rust `subset`
// slice. Field names are camelCase per the serde attributes there.

import { Channel, invoke } from "@tauri-apps/api/core";

import type { Engine, Env } from "../../shared/types";
import type { Limits } from "../change_history/api";

/** `table`: one of the tables of a whole-database copy. */
export type Role = "root" | "parent" | "child" | "table";
export type Kind = "email" | "phone" | "secret" | "person" | "custom";
export type Rule = "fake" | "blank" | "keep";
export type WriteMode = "replace" | "add";

export interface TableChoice {
  name: string;
  rows: number | null;
}

/** Take the newest `take` rows, or every row `filter` matches. With `whole`,
 *  `take` rows of every table, or all of them when it is null. */
export interface Selection {
  root: string;
  take: number | null;
  filter: string | null;
  /** Related tables left out. */
  skip: string[];
  whole: boolean;
}

export interface TablePlan {
  table: string;
  role: Role;
  /** The foreign key behind it: `orders.user_id`, or the child's own column. */
  via: string;
  count: number;
}

export interface Offered {
  table: string;
  via: string;
  count: number;
  on: boolean;
}

export type PlanError =
  | { code: "statement" }
  | { code: "condition"; message: string }
  | { code: "tooBig"; total: number; partial: boolean; max: number };

export interface PlanColumn {
  table: string;
  col: string;
  type: string;
  kind: Kind | null;
  required: boolean;
  /** False for a type nothing made up would fit (an enum, an array). */
  fakeable: boolean;
  defaultRule: Rule;
  sample: string | null;
  fake: string | null;
}

export interface PlanView {
  error: PlanError | null;
  matched: number;
  tables: TablePlan[];
  offered: Offered[];
  total: number;
  /** The counts are the engine's own estimates. */
  approximate: boolean;
  /** Left out: no key, and too long to read in one go. */
  unkeyed: string[];
  columns: PlanColumn[];
}

export interface Destination {
  id: string;
  name: string;
  env: Env;
  engine: Engine;
  schema: string;
}

export interface DestinationView {
  tables: { table: string; exists: boolean; rows: number }[];
  /** `table.column` the destination has no place for. */
  missing: string[];
  /** Tables outside the copy whose rows stop a Replace. */
  blockers: { table: string; pointsAt: string; rows: number }[];
}

export interface Choices {
  mode: WriteMode;
  /** Rules the user changed, by `table.column`. */
  rules: Record<string, Rule>;
  /** What each column was shown as, so its made-up values keep that shape. */
  kinds: Record<string, Kind>;
  acknowledged: boolean;
}

export interface Progress {
  stage: "reading" | "writing" | "done";
  table: string;
  written: number;
  skipped: number;
}

export interface TableResult {
  table: string;
  written: number;
  skipped: number;
  columns: string[];
  replaced: string[];
  rows: (string | null)[][];
}

export interface CopyResult {
  cancelled: boolean;
  tables: TableResult[];
  total: number;
  masked: number;
  broken: number;
  entry: string | null;
}

/** Tables a copy can start from. Also re-reads the schema's keys. */
export function subsetTables(handleId: string, schema: string): Promise<TableChoice[]> {
  return invoke<TableChoice[]>("subset_tables", { handleId, schema });
}

/** What a selection brings along, and which columns are sensitive. */
export function subsetPlan(
  handleId: string,
  schema: string,
  selection: Selection,
): Promise<PlanView> {
  return invoke<PlanView>("subset_plan", { handleId, schema, selection });
}

export function subsetDestinations(handleId: string, schema: string): Promise<Destination[]> {
  return invoke<Destination[]>("subset_destinations", { handleId, schema });
}

/** A saved server a new database can be made on. */
export type Server = Omit<Destination, "schema">;

export function subsetServers(handleId: string, schema: string): Promise<Server[]> {
  return invoke<Server[]>("subset_servers", { handleId, schema });
}

/** Make an empty database, on a saved server or as a SQLite file, and save a
 *  connection to it. */
export function subsetNewDatabase(args: {
  serverId: string | null;
  path: string | null;
  name: string;
}): Promise<Destination> {
  return invoke<Destination>("subset_new_database", args);
}

/** What the destination already holds in these tables. */
export function subsetDestination(
  handleId: string,
  schema: string,
  destinationId: string,
  tables: string[],
): Promise<DestinationView> {
  return invoke<DestinationView>("subset_destination", { handleId, schema, destinationId, tables });
}

/** **Writes to the destination**, all or nothing. */
export function subsetCopy(
  args: {
    handleId: string;
    schema: string;
    destinationId: string;
    selection: Selection;
    choices: Choices;
    /** Present: record the write in the destination's change history. */
    limits: Limits | null;
    runId: string;
  },
  onProgress: (p: Progress) => void,
): Promise<CopyResult> {
  const channel = new Channel<Progress>();
  channel.onmessage = onProgress;
  return invoke<CopyResult>("subset_copy", { ...args, onProgress: channel });
}

export function subsetCancel(runId: string): Promise<void> {
  return invoke("subset_cancel", { runId });
}
