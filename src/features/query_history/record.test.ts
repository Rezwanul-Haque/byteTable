import { beforeEach, describe, expect, it } from "vitest";

import { useWorkspacesStore } from "../workspaces/state";
import type { Workspace } from "../workspaces/types";
import { recordRun } from "./record";

const WS = "ws-1";

function historyOf(id = WS) {
  return useWorkspacesStore.getState().workspaces.find((w) => w.id === id)?.ui.history ?? [];
}

beforeEach(() => {
  useWorkspacesStore.setState({
    workspaces: [{ id: WS, ui: {} } as unknown as Workspace],
  });
});

describe("recordRun", () => {
  it("records a success with its count, source and context", () => {
    recordRun(WS, {
      text: "  db.c.find({})  ",
      source: "shell",
      target: "shop",
      payload: { db: "shop" },
      rowCount: 3,
    });
    const [h] = historyOf();
    expect(h).toMatchObject({
      text: "db.c.find({})",
      source: "shell",
      target: "shop",
      payload: { db: "shop" },
      ok: true,
      rowCount: 3,
    });
    expect(h && "error" in h).toBe(false);
  });

  it("records a failure with its message and no count", () => {
    recordRun(WS, { text: "GET", source: "shell", error: "ERR wrong args", rowCount: 0 });
    const [h] = historyOf();
    expect(h).toMatchObject({ ok: false, error: "ERR wrong args" });
    expect(h && "rowCount" in h).toBe(false);
  });

  it("ignores blank text", () => {
    recordRun(WS, { text: "   ", source: "shell" });
    expect(historyOf()).toEqual([]);
  });

  it("does not touch other workspaces", () => {
    useWorkspacesStore.setState({
      workspaces: [
        { id: WS, ui: {} } as unknown as Workspace,
        { id: "other", ui: {} } as unknown as Workspace,
      ],
    });
    recordRun(WS, { text: "PING", source: "shell" });
    expect(historyOf("other")).toEqual([]);
    expect(historyOf()).toHaveLength(1);
  });
});
