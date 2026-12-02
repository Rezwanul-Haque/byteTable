import { describe, expect, it } from "vitest";

import { checkFailure, nextRunAt, scheduleHandlers } from "./schedules";
import type { RunHistory, Schedule } from "../../features/schedules/api";
import { failingCount } from "../../features/schedules/check";

describe("demo schedules", () => {
  it("words check failures like the Rust CheckRule", () => {
    expect(checkFailure({ kind: "noRows" }, 7, false)).toBe("Returned 7 rows; expected none.");
    expect(checkFailure({ kind: "atMost", rows: 1 }, 2, false)).toBe(
      "Returned 2 rows; expected at most 1.",
    );
    expect(checkFailure({ kind: "atLeast", rows: 1 }, 0, false)).toBe(
      "Returned 0 rows; expected at least 1.",
    );
    expect(checkFailure({ kind: "noRows" }, 0, false)).toBeNull();
    expect(checkFailure(null, 5, false)).toBeNull();
  });

  it("seeds a report and checks, exactly one of them failing (the rail badge)", () => {
    const schedules = scheduleHandlers.schedule_list!({}) as Schedule[];
    const runs = scheduleHandlers.schedule_runs!({}) as RunHistory;
    expect(schedules.length).toBe(3);
    expect(failingCount(schedules, runs)).toBe(1);
    const overdue = runs["demo-sched-overdue"]!;
    expect(overdue.at(-1)?.sample?.rows.length).toBeGreaterThan(0);
  });

  it("computes the next run in the future", () => {
    const now = Date.UTC(2026, 11, 3, 12, 0);
    expect(nextRunAt({ kind: "every", minutes: 30 }, now)).toBe(now + 30 * 60_000);
    expect(nextRunAt({ kind: "daily", hour: 6, minute: 0 }, now)).toBeGreaterThan(now);
    expect(nextRunAt({ kind: "monthly", day: 31, hour: 0, minute: 0 }, now)).toBeGreaterThan(now);
  });

  it("pauses a schedule, which takes it off the badge", () => {
    scheduleHandlers.schedule_set_enabled!({ id: "demo-sched-overdue", enabled: false });
    const schedules = scheduleHandlers.schedule_list!({}) as Schedule[];
    const runs = scheduleHandlers.schedule_runs!({}) as RunHistory;
    expect(failingCount(schedules, runs)).toBe(0);
    scheduleHandlers.schedule_set_enabled!({ id: "demo-sched-overdue", enabled: true });
  });
});
