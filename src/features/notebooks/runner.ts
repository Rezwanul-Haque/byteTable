// Running notebook cells (M47 §3 "Running", tasks F1–F7).
//
// Module functions on the notebooks store, not component code, so a query
// keeps running — and lands its result — when its tab is switched away from.
//
// | Statement            | Its own Run                                  | Run all            |
// |----------------------|----------------------------------------------|--------------------|
// | read                 | runs; the result replaces the old one        | runs, in order     |
// | write                | the confirmation, with the rows it changes   | skipped, says so   |
// | transaction control  | an error: not run from a notebook            | skipped            |
//
// The affected-row count comes from the query debugger's dry run (the SELECT
// that finds the rows an UPDATE / DELETE would change), so it is a real count,
// not an estimate. Writes apply at once: the app has no manual-transaction
// mode, so nothing is "held".
//
// CQL (Cassandra) and PartiQL (DynamoDB) cells follow the same table through
// their own runner (nosqlCells.ts), with three differences: a write's
// confirmation has no row count (neither engine has a dry run); nothing is
// recorded in the change history; and Stop abandons the run (neither engine
// can cancel one) — the cell is free at once and a late result is dropped.
// PartiQL adds a fourth row: a SELECT that scans the whole table warns first
// from its own Run, and Run all skips it.

import { appErrorMessage } from "../../shared/api/error";
import { t } from "../../shared/i18n";
import { cassRunCql } from "../browse/cassandra/api";
import { dynamoExecuteStatement, dynamoListTables } from "../browse/dynamo/api";
import {
  mongoAggregate,
  mongoCount,
  mongoFind,
  mongoListCollections,
  mongoListDatabases,
  mongoListIndexes,
  type MongoDoc,
} from "../browse/mongo/api";
import { kvCommand } from "../browse/redis/api";
import { tokenizeCommand } from "../browse/redis/helpers";
import { typesenseRawHttp } from "../browse/typesense/api";
import type { StringKey } from "../../shared/i18n";
import {
  classifyHttp,
  classifyMongo,
  classifyRedis,
  httpCellRequest,
  httpError,
  httpTable,
  mongoAggregateTable,
  mongoCellPlan,
  mongoDocsTable,
  mongoFindTable,
  redisTable,
  singleColumn,
} from "./shellCells";
import { debugCancel, debugPlan, debugRunStep } from "../workspaces/debugServer";
import { cancelCell, classify, runCell, type StatementKind } from "./api";
import { MAX_SHOWN_ROWS, stamp, type CellLang, type QueryCell } from "./format";
import {
  classifyCql,
  classifyPartiql,
  cqlMessage,
  cqlTable,
  partiqlKeySchemaFor,
  partiqlKeysOf,
  partiqlTable,
  verbOf as nosqlVerbOf,
  type CellTable,
  type PartiqlKeys,
} from "./nosqlCells";
import { useNotebooksStore } from "./state";
import { historyRecord } from "../change_history/api";
import { currentLimits, recordingFor } from "../change_history/recording";
import { useHistoryStore } from "../change_history/state";
import { dynamoNoteIfOn } from "../change_history/documentWrites";
import { noteIfOn } from "../change_history/documentWrites";
import { isCqlWrite } from "../browse/cassandra/history";
import { isMutatingCommand } from "../browse/redis/helpers";
import { httpWriteNote } from "../browse/typesense/httpConsole";

/** What a run needs from the workspace it runs in. */
export interface RunContext {
  handleId: string;
  schema: string;
  readOnly: boolean;
  prod: boolean;
  /** Saved connection id for the change history; null = never recorded
   *  (a data file's scratch database, a NoSQL connection). */
  connectionId: string | null;
  /** The language this workspace runs. A cell in another language is not run. */
  lang: CellLang;
  /** DynamoDB: each table's partition keys, to tell a Query from a scan. */
  partiqlKeys?: Record<string, PartiqlKeys>;
}

/** What one cell is, for running it. */
type Kind = StatementKind | "scan" | "refused" | "mismatch";

const langOf = (c: QueryCell): CellLang => c.lang ?? "sql";

/** Classify cells for this workspace: SQL by the backend, CQL / PartiQL here. */
/** A cell's kind, and — when it is refused — the message that says why. */
interface Verdict {
  kind: Kind;
  reason?: StringKey;
}

/** The verdict for one non-SQL cell in this workspace's language. */
function noSqlVerdict(text: string, ctx: RunContext): Verdict {
  switch (ctx.lang) {
    case "cql": {
      const kind = classifyCql(text);
      return kind === "refused" ? { kind, reason: "notebook.useRefused" } : { kind };
    }
    case "partiql":
      return { kind: classifyPartiql(text, ctx.partiqlKeys ?? {}) };
    case "mongodb":
      return classifyMongo(text);
    case "redis":
      return classifyRedis(text);
    case "http":
      return classifyHttp(text);
    default:
      return { kind: "read" };
  }
}

/** Classify cells for this workspace: SQL by the backend, the rest here. */
async function kindsOf(cells: QueryCell[], ctx: RunContext): Promise<Verdict[]> {
  const verdicts: Verdict[] = cells.map((c) => ({
    kind: langOf(c) === ctx.lang ? "read" : "mismatch",
  }));
  const ours = cells
    .map((c, i) => [c, i] as const)
    .filter(([, i]) => verdicts[i]!.kind !== "mismatch");
  if (ctx.lang === "sql") {
    try {
      const sql = await classify(ours.map(([c]) => c.sql));
      ours.forEach(([, i], j) => (verdicts[i] = { kind: sql[j] ?? "read" }));
    } catch {
      // The backend could not say: run as reads, the old behaviour.
    }
  } else {
    for (const [c, i] of ours) verdicts[i] = noSqlVerdict(c.sql, ctx);
  }
  return verdicts;
}

/** One cell's run, whatever the engine: a table, or a row-less acknowledgement. */
interface TextRun {
  table: CellTable | null;
  message: string | null;
  cancelled: boolean;
  ms: number | null;
}

/** A mongosh cell, run in the notebook's database (`ctx.schema`). */
async function runMongo(ctx: RunContext, text: string): Promise<CellTable> {
  const db = ctx.schema;
  const plan = mongoCellPlan(text);
  switch (plan.kind) {
    case "find":
      return mongoFindTable(await mongoFind(ctx.handleId, db, plan.coll, plan.req));
    case "findCount":
    case "count":
      return singleColumn("count", [await mongoCount(ctx.handleId, db, plan.coll, plan.filter)]);
    case "findOne": {
      const r = await mongoFind(ctx.handleId, db, plan.coll, {
        filter: plan.filter,
        projection: plan.projection,
        limit: 1,
      });
      return mongoDocsTable(r.docs);
    }
    case "aggregate":
      return mongoAggregateTable(await mongoAggregate(ctx.handleId, db, plan.coll, plan.pipeline));
    case "getIndexes":
      return mongoDocsTable(
        (await mongoListIndexes(ctx.handleId, db, plan.coll)) as unknown as MongoDoc[],
      );
    case "showDbs":
      return singleColumn("name", await mongoListDatabases(ctx.handleId));
    case "showCollections":
      return singleColumn(
        "name",
        (await mongoListCollections(ctx.handleId, db)).map((c) => c.name),
      );
    case "error":
      throw new Error(plan.message);
    default:
      // use / help / clear are refused before a run; never reached.
      throw new Error(t("notebook.shellOnlyRefused"));
  }
}

/** Runs abandoned by Stop on an engine that cannot cancel one. */
const abandoned = new Set<string>();

async function runText(ctx: RunContext, runId: string, text: string): Promise<TextRun> {
  if (ctx.lang === "sql") {
    const run = await runCell(ctx.handleId, runId, text, ctx.schema);
    if (run.cancelled || !run.result)
      return { table: null, message: null, cancelled: true, ms: null };
    const r = run.result;
    return {
      table: {
        columns: r.columns.map((c) => c.name),
        rows: r.rows,
        rowCount: r.rowCount,
        truncated: r.truncated,
      },
      message: null,
      cancelled: false,
      ms: r.elapsedMs || null,
    };
  }
  try {
    if (ctx.lang === "cql") {
      const r = await cassRunCql(ctx.handleId, ctx.schema, text);
      // A CQL data write is listed in the change history (not undoable).
      if (isCqlWrite(text)) void noteIfOn(ctx.handleId, text);
      return {
        table: cqlTable(r),
        message: cqlMessage(r),
        cancelled: abandoned.has(runId),
        ms: r.kind === "rows" ? r.ms : null,
      };
    }
    if (ctx.lang === "mongodb") {
      const table = await runMongo(ctx, text);
      return { table, message: null, cancelled: abandoned.has(runId), ms: null };
    }
    if (ctx.lang === "redis") {
      const reply = await kvCommand(
        ctx.handleId,
        Number(ctx.schema) || 0,
        tokenizeCommand(text.trim()),
      );
      // A server error reply (WRONGTYPE, ERR …) comes back as data, not thrown.
      if (reply.kind === "error") throw new Error(reply.value);
      // A write is listed in the change history (not undoable).
      const verb = tokenizeCommand(text.trim())[0] ?? "";
      if (isMutatingCommand(verb)) void noteIfOn(ctx.handleId, text.trim());
      return {
        table: redisTable(text, reply),
        message: null,
        cancelled: abandoned.has(runId),
        ms: null,
      };
    }
    if (ctx.lang === "http") {
      const req = httpCellRequest(text);
      if ("error" in req) throw new Error(req.error);
      const res = await typesenseRawHttp(ctx.handleId, req.request);
      if (res.status >= 400) throw new Error(httpError(res));
      const note = httpWriteNote(req.request);
      if (note) void noteIfOn(ctx.handleId, note);
      return {
        table: httpTable(res.body),
        message: null,
        cancelled: abandoned.has(runId),
        ms: null,
      };
    }
    const r = await dynamoExecuteStatement(ctx.handleId, text);
    // The table's keys order the columns (PK, SK, then A–Z, as in its tab). Not
    // in the list the notebook loaded — it was still loading, or the table is
    // new — ask once more rather than fall back to plain A–Z.
    let keySchema = partiqlKeySchemaFor(text, ctx.partiqlKeys ?? {});
    if (!keySchema) {
      const fresh = await dynamoListTables(ctx.handleId).catch(() => []);
      keySchema = partiqlKeySchemaFor(text, partiqlKeysOf(fresh));
    }
    return {
      table: partiqlTable(r, keySchema),
      message: null,
      cancelled: abandoned.has(runId),
      ms: null,
    };
  } finally {
    abandoned.delete(runId);
  }
}

let runSeq = 0;
const nextRunId = () => `nbrun-${Date.now().toString(36)}-${++runSeq}`;

const store = () => useNotebooksStore.getState();
const cellOf = (tabId: string, cellId: string): QueryCell | undefined => {
  const c = store().docs[tabId]?.nb.cells.find((x) => x.id === cellId);
  return c?.type === "query" ? c : undefined;
};
const verbOf = (sql: string) => sql.trim().split(/\s+/)[0]?.toUpperCase() ?? "";

/** Run one read statement into its cell. Resolves true when it worked; a Stop
 *  resolves false without an error (the old result stays). */
async function execRead(tabId: string, cellId: string, ctx: RunContext): Promise<boolean> {
  const cell = cellOf(tabId, cellId);
  if (!cell) return false;
  const sql = cell.sql;
  const runId = nextRunId();
  store().patchCell(tabId, cellId, {
    running: true,
    runId,
    error: null,
    notice: null,
    skipped: false,
    confirm: null,
  });
  const started = performance.now();
  try {
    const run = await runText(ctx, runId, sql);
    if (run.cancelled) {
      // An abandoned NoSQL run was already marked stopped by Stop, and the
      // cell may have been run again since: touch it only if it is still ours.
      if (cellOf(tabId, cellId)?.runId === runId) {
        store().patchCell(tabId, cellId, {
          running: false,
          runId: undefined,
          notice: t("notebook.stopped"),
        });
      }
      return false;
    }
    const r = run.table ?? { columns: [], rows: [], rowCount: 0 };
    store().patchCell(tabId, cellId, {
      running: false,
      runId: undefined,
      ranSql: sql,
      collapsed: false,
      notice: run.table ? null : run.message,
      result: {
        columns: r.columns,
        rows: r.rows.slice(0, MAX_SHOWN_ROWS),
        rowCount: r.rowCount,
        truncated: r.truncated,
        ms: Math.max(1, Math.round(run.ms ?? performance.now() - started)),
        at: stamp(),
        saved: false,
      },
    });
    return true;
  } catch (err) {
    if (cellOf(tabId, cellId)?.runId !== runId) return false; // abandoned, then failed
    // F3: the error replaces the old result.
    store().patchCell(tabId, cellId, {
      running: false,
      runId: undefined,
      error: appErrorMessage(err, t("notebook.queryFailed")),
      result: null,
      ranSql: null,
    });
    return false;
  }
}

/** Count the rows an UPDATE / DELETE would change, with the dry run. */
async function countWrite(
  sql: string,
  ctx: RunContext,
): Promise<{ rows: number | null; error?: string }> {
  try {
    const out = await debugPlan(ctx.handleId, sql, ctx.schema);
    if (out.kind === "cannot") {
      // INSERT, DDL, or a shape the dry run cannot read: no count, still a
      // confirmation. A statement the engine rejects outright is an error.
      return out.cannot.reason === "parse"
        ? { rows: null, error: out.cannot.message }
        : { rows: null };
    }
    const step = out.plan.steps[out.plan.steps.length - 1];
    if (!step || !out.plan.write) return { rows: null };
    // A debug run registers a cancel token; cancelling releases it.
    const runId = `nbcount-${nextRunId()}`;
    const r = await debugRunStep(ctx.handleId, runId, step, ctx.schema).finally(
      () => void debugCancel(runId).catch(() => {}),
    );
    if (r.error) return { rows: null, error: r.error };
    return { rows: r.count ?? null };
  } catch (err) {
    return { rows: null, error: appErrorMessage(err, t("notebook.queryFailed")) };
  }
}

/** Run a cell from its own Run button (or ⌘↩). */
export async function runOne(tabId: string, cellId: string, ctx: RunContext): Promise<void> {
  const cell = cellOf(tabId, cellId);
  if (!cell || !cell.sql.trim() || cell.running) return;
  const [{ kind, reason }] = (await kindsOf([cell], ctx)) as [Verdict];
  if (kind === "transaction" || kind === "refused" || kind === "mismatch") {
    store().patchCell(tabId, cellId, {
      error:
        kind === "transaction"
          ? t("notebook.txnRefused")
          : kind === "refused"
            ? t(reason ?? "notebook.useRefused")
            : t("notebook.langMismatch", { lang: langOf(cell), here: ctx.lang }),
      result: null,
      ranSql: null,
      notice: null,
      confirm: null,
    });
    return;
  }
  if (kind === "scan") {
    // A read, so a read-only workspace may run it — but it reads every item.
    store().patchCell(tabId, cellId, {
      confirm: {
        rows: null,
        scan: true,
        prod: ctx.prod,
        verb: ctx.lang === "redis" ? "KEYS" : "SELECT",
      },
      error: null,
      notice: null,
      skipped: false,
    });
    return;
  }
  if (kind === "write") {
    const verb = ctx.lang === "sql" ? verbOf(cell.sql) : nosqlVerbOf(cell.sql);
    // F5: on a read-only workspace a write cannot run at all.
    if (ctx.readOnly) {
      store().patchCell(tabId, cellId, {
        confirm: { rows: null, readOnly: true, prod: ctx.prod, verb },
        error: null,
        notice: null,
        skipped: false,
      });
      return;
    }
    if (ctx.lang !== "sql") {
      // No dry run on these engines: the confirmation says it cannot count.
      store().patchCell(tabId, cellId, {
        confirm: { rows: null, prod: ctx.prod, verb },
        error: null,
        notice: null,
        skipped: false,
      });
      return;
    }
    const sql = cell.sql;
    store().patchCell(tabId, cellId, {
      confirm: { rows: null, counting: true, prod: ctx.prod, verb },
      error: null,
      notice: null,
      skipped: false,
    });
    const counted = await countWrite(sql, ctx);
    // Editing the SQL while counting dismissed the strip: leave it dismissed.
    const now = cellOf(tabId, cellId);
    if (!now?.confirm || now.sql !== sql) return;
    store().patchCell(tabId, cellId, {
      confirm: { rows: counted.rows, error: counted.error, prod: ctx.prod, verb },
    });
    return;
  }
  await execRead(tabId, cellId, ctx);
}

/** Run the write the confirmation was showing (Run {VERB}). */
export async function confirmWrite(tabId: string, cellId: string, ctx: RunContext): Promise<void> {
  const cell = cellOf(tabId, cellId);
  if (!cell?.confirm || cell.confirm.error || cell.confirm.readOnly) return;
  if (cell.confirm.scan) {
    // The user accepted the scan: it is a read.
    store().patchCell(tabId, cellId, { confirm: null });
    await execRead(tabId, cellId, ctx);
    return;
  }
  const { rows, verb } = cell.confirm;
  const runId = nextRunId();
  store().patchCell(tabId, cellId, {
    confirm: null,
    running: true,
    runId,
    error: null,
    notice: null,
  });
  try {
    // Change history (M48): a recorded write runs through the recorder, which
    // reads the rows it touches in the write's own transaction. (It has no
    // cancel token: Stop does not reach it.)
    if (ctx.lang === "sql" && (await recordingFor(ctx.connectionId))) {
      const rec = await historyRecord(
        ctx.handleId,
        ctx.connectionId ?? "",
        [cell.sql],
        ctx.schema,
        "statement",
        currentLimits(),
      );
      const out = rec.outcomes[0];
      if (out?.error) throw new Error(out.error);
      const n = out?.result?.rowCount;
      if (rec.entries.length) useHistoryStore.getState().bump();
      store().patchCell(tabId, cellId, {
        running: false,
        runId: undefined,
        result: null,
        ranSql: null,
        recorded: rec.entries.length > 0,
        notice:
          n == null && rows == null
            ? t("notebook.write.appliedNoCount", { verb })
            : t("notebook.write.applied", {
                verb,
                rows: t("notebook.rows", { count: n ?? rows ?? 0 }),
              }),
      });
      return;
    }
    const run = await runText(ctx, runId, cell.sql);
    // A PartiQL write is listed in the change history (it cannot be undone).
    if (ctx.lang === "partiql") void dynamoNoteIfOn(ctx.handleId, cell.sql);
    // Abandoned by Stop: the write may still have landed; Stop said so already.
    if (run.cancelled && cellOf(tabId, cellId)?.runId !== runId) return;
    store().patchCell(tabId, cellId, {
      recorded: false,
      running: false,
      runId: undefined,
      result: null,
      ranSql: null,
      notice: run.cancelled
        ? t("notebook.stopped")
        : rows == null
          ? t("notebook.write.appliedNoCount", { verb })
          : t("notebook.write.applied", { verb, rows: t("notebook.rows", { count: rows }) }),
    });
  } catch (err) {
    store().patchCell(tabId, cellId, {
      running: false,
      runId: undefined,
      error: appErrorMessage(err, t("notebook.queryFailed")),
    });
  }
}

/** Stop a cell's run in flight. */
export function stopCell(tabId: string, cellId: string): void {
  const cell = cellOf(tabId, cellId);
  const runId = cell?.runId;
  if (!cell || !runId) return;
  if (langOf(cell) === "sql") {
    void cancelCell(runId).catch(() => {});
    return;
  }
  // CQL / PartiQL cannot be cancelled: let go of it. The cell is free now and
  // whatever comes back later is dropped (see `runText`).
  abandoned.add(runId);
  store().patchCell(tabId, cellId, {
    running: false,
    runId: undefined,
    notice: t("notebook.abandoned"),
  });
}

export type RunAllOutcome =
  | { kind: "nothing" }
  | { kind: "done"; ran: number; skipped: number }
  | { kind: "failed"; ran: number; total: number }
  | { kind: "stopped"; ran: number; total: number };

/**
 * Run all (F6): reads only, top to bottom, one at a time. Every non-read cell
 * is marked skipped. Stops at the first failure, and on Stop.
 */
export async function runAll(tabId: string, ctx: RunContext): Promise<RunAllOutcome> {
  const doc = store().docs[tabId];
  if (!doc || doc.runAll) return { kind: "nothing" };
  const qs = doc.nb.cells.filter((c): c is QueryCell => c.type === "query" && !!c.sql.trim());
  // Only reads: a write, a DynamoDB scan, a refused or foreign cell is skipped.
  const kinds = (await kindsOf(qs, ctx)).map((v) => v.kind);
  const reads = qs.filter((_, i) => kinds[i] === "read");
  qs.forEach((c, i) => {
    const kind = kinds[i];
    if (kind === "read") return;
    const skipped = kind === "scan" ? "scan" : kind === "write" ? true : "other";
    store().patchCell(tabId, c.id, { skipped, confirm: null });
  });
  if (!reads.length) return { kind: "nothing" };
  store().patch(tabId, () => ({ runAll: { done: 0, total: reads.length, stopping: false } }));
  let ran = 0;
  try {
    for (const c of reads) {
      if (store().docs[tabId]?.runAll?.stopping)
        return { kind: "stopped", ran, total: reads.length };
      const ok = await execRead(tabId, c.id, ctx);
      if (store().docs[tabId]?.runAll?.stopping)
        return { kind: "stopped", ran, total: reads.length };
      if (!ok) return { kind: "failed", ran, total: reads.length };
      ran++;
      store().patch(tabId, (d) => ({ runAll: d.runAll && { ...d.runAll, done: ran } }));
    }
    return { kind: "done", ran, skipped: qs.length - reads.length };
  } finally {
    store().patch(tabId, () => ({ runAll: null }));
  }
}

/** Stop Run all: the cell in flight is cancelled and no further cell starts. */
export function stopRunAll(tabId: string): void {
  const doc = store().docs[tabId];
  if (!doc?.runAll) return;
  store().patch(tabId, (d) => ({ runAll: d.runAll && { ...d.runAll, stopping: true } }));
  for (const c of doc.nb.cells) if (c.type === "query" && c.runId) stopCell(tabId, c.id);
}
