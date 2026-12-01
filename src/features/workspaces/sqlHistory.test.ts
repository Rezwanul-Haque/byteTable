import { beforeEach, describe, expect, it } from "vitest";

import { DEFAULTS } from "../settings/api";
import { useSettingsStore } from "../settings/state";
import { HISTORY_PAYLOAD_MAX_CHARS, normalizeHistoryEntry } from "./history";
import { liftLegacyHistory, SQL_HISTORY_HARD_MAX, withHistoryEntry } from "./state";
import type { HistoryEntry, Tab } from "./types";

function entry(sql: string, ranAt = 0): HistoryEntry {
  return { text: sql, ok: true, ranAt };
}

function setCap(sqlHistoryMax: number): void {
  useSettingsStore.setState({ settings: { ...DEFAULTS, sqlHistoryMax } });
}

function sqlTab(id: string, history?: HistoryEntry[]): Tab {
  return {
    id,
    kind: "sql",
    title: id,
    text: "",
    runs: [],
    activeRunId: null,
    editorHeight: null,
    ...(history ? { history } : {}),
  };
}

beforeEach(() => {
  useSettingsStore.setState({ settings: { ...DEFAULTS } });
});

describe("withHistoryEntry", () => {
  it("keeps the newest first", () => {
    const after = withHistoryEntry([entry("one")], entry("two"));
    expect(after.map((h) => h.text)).toEqual(["two", "one"]);
  });

  it("drops the oldest once the cap is reached", () => {
    setCap(5);
    let history = [] as HistoryEntry[];
    for (const sql of ["1", "2", "3", "4", "5"]) history = withHistoryEntry(history, entry(sql));
    expect(history.map((h) => h.text)).toEqual(["5", "4", "3", "2", "1"]);
    // The sixth evicts "1" — the oldest — and everything else shifts down.
    history = withHistoryEntry(history, entry("6"));
    expect(history.map((h) => h.text)).toEqual(["6", "5", "4", "3", "2"]);
  });

  it("moves a re-run statement to the top instead of duplicating it", () => {
    setCap(5);
    const history = ["a", "b", "c"].reduce(
      (acc, sql) => withHistoryEntry(acc, entry(sql)),
      [] as HistoryEntry[],
    );
    const after = withHistoryEntry(history, entry("a", 99));
    expect(after.map((h) => h.text)).toEqual(["a", "c", "b"]);
    expect(after.filter((h) => h.text === "a")).toHaveLength(1);
    // …carrying the NEW run's outcome, not the old one's.
    expect(after[0]?.ranAt).toBe(99);
  });

  it("clamps the setting to the app's ceiling and to at least one", () => {
    setCap(5000);
    let history = [] as HistoryEntry[];
    for (let i = 0; i < SQL_HISTORY_HARD_MAX + 20; i++)
      history = withHistoryEntry(history, entry(`q${i}`));
    expect(history).toHaveLength(SQL_HISTORY_HARD_MAX);

    setCap(0);
    expect(withHistoryEntry(history, entry("only"))).toHaveLength(1);
  });

  it("defaults to 30 when the setting is missing (a session from an older build)", () => {
    useSettingsStore.setState({
      settings: { ...DEFAULTS, sqlHistoryMax: undefined as unknown as number },
    });
    let history = [] as HistoryEntry[];
    for (let i = 0; i < 40; i++) history = withHistoryEntry(history, entry(`q${i}`));
    expect(history).toHaveLength(30);
  });
});

describe("liftLegacyHistory", () => {
  it("folds per-tab histories into the workspace list, newest first", () => {
    const ui = liftLegacyHistory({
      tabs: [sqlTab("t1", [entry("older", 10)]), sqlTab("t2", [entry("newer", 20)])],
    });
    expect(ui.history?.map((h) => h.text)).toEqual(["newer", "older"]);
  });

  it("dedupes across tabs, keeping the most recent run of a statement", () => {
    const ui = liftLegacyHistory({
      tabs: [sqlTab("t1", [entry("same", 10)]), sqlTab("t2", [entry("same", 99)])],
    });
    expect(ui.history).toHaveLength(1);
    expect(ui.history?.[0]?.ranAt).toBe(99);
  });

  it("clears the tab copies so the migration runs once", () => {
    const ui = liftLegacyHistory({ tabs: [sqlTab("t1", [entry("x")])] });
    const tab = ui.tabs?.[0];
    expect(tab?.kind === "sql" && tab.history).toBeUndefined();
  });

  it("leaves a workspace with no legacy entries untouched", () => {
    const before = { tabs: [sqlTab("t1")], history: [entry("kept")] };
    expect(liftLegacyHistory(before)).toBe(before);
  });

  it("respects the cap while merging", () => {
    setCap(2);
    const ui = liftLegacyHistory({
      tabs: [sqlTab("t1", [entry("a", 1), entry("b", 2), entry("c", 3)])],
    });
    expect(ui.history?.map((h) => h.text)).toEqual(["c", "b"]);
  });
});

describe("withHistoryEntry across sources", () => {
  it("keeps the same text from two sources as two entries", () => {
    const shell: HistoryEntry = { text: "SELECT 1", source: "shell", ok: true, ranAt: 2 };
    const after = withHistoryEntry([entry("SELECT 1", 1)], shell);
    expect(after.map((h) => h.source ?? "sql")).toEqual(["shell", "sql"]);
  });

  it("treats an absent source as SQL when deduping", () => {
    const explicit: HistoryEntry = { text: "x", source: "sql", ok: true, ranAt: 2 };
    expect(withHistoryEntry([entry("x", 1)], explicit)).toEqual([explicit]);
  });

  it("drops a payload too big to persist and keeps the entry", () => {
    const big: HistoryEntry = {
      text: "db.c.aggregate([])",
      source: "mongo-pipeline",
      payload: { stages: "x".repeat(HISTORY_PAYLOAD_MAX_CHARS + 1) },
      ok: true,
      ranAt: 1,
    };
    const [kept] = withHistoryEntry([], big);
    expect(kept?.text).toBe("db.c.aggregate([])");
    expect(kept && "payload" in kept).toBe(false);
  });

  it("keeps a payload under the limit untouched", () => {
    const small: HistoryEntry = {
      text: "q",
      source: "ts-search",
      payload: { coll: "products", q: "shoe" },
      ok: true,
      ranAt: 1,
    };
    expect(withHistoryEntry([], small)[0]).toBe(small);
  });
});

describe("liftLegacyHistory upgrades pre-NoSQL entries", () => {
  // Sessions saved before NoSQL history named the statement `sql`.
  const old = (sql: string, ranAt = 0) => ({ sql, ok: true, ranAt }) as unknown as HistoryEntry;

  it("renames `sql` to `text` on the workspace list", () => {
    const ui = liftLegacyHistory({ history: [old("SELECT 1", 5)] });
    expect(ui.history).toEqual([{ text: "SELECT 1", ok: true, ranAt: 5 }]);
  });

  it("renames `sql` to `text` while folding legacy tab histories", () => {
    const ui = liftLegacyHistory({ tabs: [sqlTab("t1", [old("a", 1)])], history: [old("b", 2)] });
    expect(ui.history?.map((h) => h.text)).toEqual(["b", "a"]);
  });
});

describe("normalizeHistoryEntry", () => {
  it("returns a current entry as the same object", () => {
    const cur = entry("x");
    expect(normalizeHistoryEntry(cur)).toBe(cur);
  });
});
