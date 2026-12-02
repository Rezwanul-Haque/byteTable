// Scheduled queries and checks (`schedule_*`) for the demo: an in-memory store
// seeded with a report and two checks, one of them currently FAILING, so the
// manager, its run history, the failing-rows sample and the rail's failing
// badge all have something to show. Save / pause / delete work for the visit;
// running a schedule and revealing its output folder need the desktop app.

import type {
  CheckRule,
  Recurrence,
  ResultSample,
  RunHistory,
  RunRecord,
  Schedule,
} from "../../features/schedules/api";
import { CONN_ID, desktopOnly, fail, type HandlerTable } from "./types";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** The demo's notion of "now" for the seeded history: a fixed, recent moment. */
const SEEDED_AT = Date.UTC(2026, 11, 3, 6, 0);

// ---------------------------------------------------------------------------
// Recurrence → next run (local time, like the desktop scheduler).
// ---------------------------------------------------------------------------

export function nextRunAt(r: Recurrence, from: number = Date.now()): number {
  if (r.kind === "every") return from + Math.max(5, r.minutes) * MINUTE;
  const d = new Date(from);
  const at = (y: number, m: number, day: number) => new Date(y, m, day, r.hour, r.minute).getTime();
  if (r.kind === "daily") {
    let t = at(d.getFullYear(), d.getMonth(), d.getDate());
    if (t <= from) t += DAY;
    return t;
  }
  if (r.kind === "weekly") {
    const ahead = (r.weekday - d.getDay() + 7) % 7;
    let t = at(d.getFullYear(), d.getMonth(), d.getDate() + ahead);
    if (t <= from) t += 7 * DAY;
    return t;
  }
  // monthly: a day past the end of a short month clamps to its last day
  const clamp = (y: number, m: number) => Math.min(r.day, new Date(y, m + 1, 0).getDate());
  let t = at(d.getFullYear(), d.getMonth(), clamp(d.getFullYear(), d.getMonth()));
  if (t <= from) {
    const nm = new Date(d.getFullYear(), d.getMonth() + 1, 1);
    t = at(nm.getFullYear(), nm.getMonth(), clamp(nm.getFullYear(), nm.getMonth()));
  }
  return t;
}

// ---------------------------------------------------------------------------
// Check evaluation (Rust `CheckRule::failure` wording).
// ---------------------------------------------------------------------------

function rowsText(count: number, truncated: boolean): string {
  const noun = count === 1 ? "row" : "rows";
  return truncated ? `at least ${count} ${noun}` : `${count} ${noun}`;
}

export function checkFailure(
  check: CheckRule | null | undefined,
  count: number,
  truncated: boolean,
): string | null {
  if (!check) return null;
  const got = rowsText(count, truncated);
  if (check.kind === "noRows" && count > 0) return `Returned ${got}; expected none.`;
  if (check.kind === "atMost" && count > check.rows) {
    return `Returned ${got}; expected at most ${check.rows}.`;
  }
  if (check.kind === "atLeast" && count < check.rows && !truncated) {
    return `Returned ${got}; expected at least ${check.rows}.`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// The seeded store.
// ---------------------------------------------------------------------------

const DIR = "/Users/demo/ByteTable/reports";

function seed(): { schedules: Schedule[]; runs: RunHistory } {
  const base = {
    enabled: true,
    savedQueryId: null,
    notify: true,
    keep: 30,
    rowLimit: 100_000,
    directory: DIR,
    filename: "{{name}}_{{date}}",
    createdAt: Date.UTC(2026, 9, 14),
  };
  const schedules: Schedule[] = [
    {
      ...base,
      id: "demo-sched-revenue",
      name: "Revenue by country",
      connectionId: CONN_ID.sqlite,
      schema: "main",
      sql: "SELECT u.country, ROUND(SUM(o.total), 2) AS revenue\nFROM orders o\nJOIN users u ON u.id = o.user_id\nGROUP BY u.country\nORDER BY revenue DESC;",
      recurrence: { kind: "daily", hour: 6, minute: 0 },
      format: "csv",
      check: null,
      writeFile: true,
      nextRunAt: 0,
    },
    {
      ...base,
      id: "demo-sched-overdue",
      name: "No overdue open invoices",
      connectionId: CONN_ID.mysql,
      schema: "billing",
      sql: "SELECT number, amount, due_at\nFROM invoices\nWHERE status = 'open'\n  AND due_at < NOW()\nORDER BY due_at;",
      recurrence: { kind: "every", minutes: 30 },
      format: "csv",
      check: { kind: "noRows" },
      writeFile: false,
      nextRunAt: 0,
    },
    {
      ...base,
      id: "demo-sched-weekly",
      name: "Weekly MRR snapshot",
      connectionId: CONN_ID.mysql,
      schema: "billing",
      sql: "SELECT plan, subscriptions, mrr FROM mrr_by_plan;",
      recurrence: { kind: "weekly", weekday: 1, hour: 9, minute: 0 },
      format: "json",
      check: { kind: "atLeast", rows: 1 },
      writeFile: true,
      nextRunAt: 0,
    },
  ];
  for (const s of schedules) s.nextRunAt = nextRunAt(s.recurrence);

  const day = (n: number) => SEEDED_AT - n * DAY;
  const fileFor = (s: Schedule, at: number, ext: string) =>
    `${DIR}/${s.name.replace(/\s+/g, "-").toLowerCase()}_${new Date(at).toISOString().slice(0, 10)}.${ext}`;
  const [revenue, overdue, weekly] = schedules as [Schedule, Schedule, Schedule];

  const overdueSample: ResultSample = {
    columns: ["number", "amount", "due_at"],
    rows: [
      ["INV-1187", 145, "2026-11-08 10:12:44"],
      ["INV-1324", 580, "2026-11-14 15:41:02"],
      ["INV-1470", 203, "2026-11-19 09:27:51"],
      ["INV-1588", 29, "2026-11-22 13:05:18"],
      ["INV-1693", 3267, "2026-11-27 11:48:30"],
    ],
  };
  const runs: RunHistory = {
    [revenue.id]: [3, 2, 1, 0].map(
      (n): RunRecord => ({
        scheduleId: revenue.id,
        startedAt: day(n),
        durationMs: 18 + n,
        trigger: "scheduled",
        path: fileFor(revenue, day(n), "csv"),
        rowCount: 12,
        truncated: false,
      }),
    ),
    [overdue.id]: [
      // Passing, then it started failing: the alert fires on the change only.
      { at: day(1) - 60 * MINUTE, count: 0 },
      { at: day(1) - 30 * MINUTE, count: 0 },
      { at: day(1), count: 4 },
      { at: SEEDED_AT - 30 * MINUTE, count: 7 },
      { at: SEEDED_AT, count: 7 },
    ].map(
      ({ at, count }): RunRecord => ({
        scheduleId: overdue.id,
        startedAt: at,
        durationMs: 9,
        trigger: "scheduled",
        path: null,
        rowCount: count,
        truncated: false,
        checkFailure: checkFailure(overdue.check, count, false),
        sample: count > 0 ? overdueSample : null,
      }),
    ),
    [weekly.id]: [14, 7].map(
      (n): RunRecord => ({
        scheduleId: weekly.id,
        startedAt: day(n),
        durationMs: 6,
        trigger: "scheduled",
        path: fileFor(weekly, day(n), "json"),
        rowCount: 4,
        truncated: false,
      }),
    ),
  };
  return { schedules, runs };
}

let store = seed();

export function resetSchedules(): void {
  store = seed();
}

// ---------------------------------------------------------------------------
// Commands.
// ---------------------------------------------------------------------------

export const scheduleHandlers: HandlerTable = {
  schedule_list: () => store.schedules,
  schedule_runs: () => store.runs,
  schedule_save: (a) => {
    const s = a.schedule as Schedule;
    const saved: Schedule = {
      ...s,
      id: s.id || `demo-sched-${Date.now()}`,
      createdAt: s.createdAt || Date.now(),
      nextRunAt: nextRunAt(s.recurrence),
    };
    const at = store.schedules.findIndex((x) => x.id === saved.id);
    store.schedules =
      at >= 0
        ? store.schedules.map((x) => (x.id === saved.id ? saved : x))
        : [...store.schedules, saved];
    return saved;
  },
  schedule_set_enabled: (a) => {
    const s = store.schedules.find((x) => x.id === a.id);
    if (!s) fail("notFound", "That schedule no longer exists.");
    const next: Schedule = { ...s, enabled: !!a.enabled, nextRunAt: nextRunAt(s.recurrence) };
    store.schedules = store.schedules.map((x) => (x.id === next.id ? next : x));
    return next;
  },
  schedule_delete: (a) => {
    store.schedules = store.schedules.filter((x) => x.id !== a.id);
    const runs = { ...store.runs };
    delete runs[String(a.id)];
    store.runs = runs;
  },
  schedule_run_now: () => desktopOnly("Running a schedule"),
  schedule_reveal: () => desktopOnly("Opening the output folder"),
};
