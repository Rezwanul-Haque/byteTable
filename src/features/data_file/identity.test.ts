import { beforeEach, describe, expect, it } from "vitest";

// Vitest runs in node: give the modules a minimal localStorage before they load.
class MemoryStorage {
  getItem(k: string): string | null {
    return Object.prototype.hasOwnProperty.call(this, k)
      ? (this as unknown as Record<string, string>)[k]!
      : null;
  }
  setItem(k: string, v: string): void {
    (this as unknown as Record<string, string>)[k] = v;
  }
  removeItem(k: string): void {
    delete (this as unknown as Record<string, string>)[k];
  }
}
globalThis.localStorage = new MemoryStorage() as unknown as Storage;

const { boardKey } = await import("../brainstorm_board/persist");
const { useSettingsStore } = await import("../settings/state");
const { useWorkspacesStore } = await import("../workspaces/state");
const { durableId, UNSAVED_FILE_ID } = await import("../workspaces/types");
const { BOARD_SCOPE, carryIdentity, idAt, sweepUnsavedFiles } = await import("./identity");
type Workspace = import("../workspaces/types").Workspace;

const ws = (id: string, path: string | null) =>
  ({ id, saved: { id: "" }, file: { name: "a.csv", path } }) as unknown as Workspace;
const board = (id: string) => boardKey(id, BOARD_SCOPE);
const enabled = () => useSettingsStore.getState().settings.aiEnabledFor;

// The real one also repaints the theme and saves to the backend.
useSettingsStore.setState({
  setSetting: (key, value) =>
    useSettingsStore.setState((s) => ({ settings: { ...s.settings, [key]: value } })),
});

beforeEach(() => {
  for (const k of Object.keys(localStorage)) localStorage.removeItem(k);
  useSettingsStore.getState().setSetting("aiEnabledFor", {});
  useWorkspacesStore.setState({ workspaces: [], activeWorkspaceId: null });
});

describe("durableId", () => {
  it("tells files apart by path, and unsaved ones by workspace", () => {
    expect(durableId(ws("w1", "/d/a.csv"))).toBe(durableId(ws("w2", "/d/a.csv")));
    expect(durableId(ws("w1", "/d/a.csv"))).not.toBe(durableId(ws("w1", "/d/b.csv")));
    expect(durableId(ws("w1", null))).not.toBe(durableId(ws("w2", null)));
  });

  it("is the saved id for a connection", () => {
    expect(durableId({ id: "w", saved: { id: "c1" } } as unknown as Workspace)).toBe("c1");
  });
});

describe("sweepUnsavedFiles", () => {
  it("drops what closed unsaved files left, and nothing else", () => {
    const open = ws("w1", null);
    const gone = UNSAVED_FILE_ID + "w0";
    const onDisk = durableId(ws("w9", "/d/a.csv"));
    useWorkspacesStore.setState({ workspaces: [open] });
    const all = [durableId(open), gone, onDisk, "c1"];
    useSettingsStore
      .getState()
      .setSetting("aiEnabledFor", Object.fromEntries(all.map((id) => [id, true])));
    for (const id of all) localStorage.setItem(board(id), "{}");

    sweepUnsavedFiles();

    expect(Object.keys(enabled()).sort()).toEqual([durableId(open), onDisk, "c1"].sort());
    expect(localStorage.getItem(board(gone))).toBeNull();
    for (const id of [durableId(open), onDisk, "c1"])
      expect(localStorage.getItem(board(id))).toBe("{}");
  });
});

describe("carryIdentity", () => {
  it("moves the switch and the board to the copy's path", () => {
    const from = ws("w1", null);
    const to = idAt(from, "/d/copy.csv");
    useSettingsStore.getState().setSetting("aiEnabledFor", { [durableId(from)]: true });
    localStorage.setItem(board(durableId(from)), "mine");
    carryIdentity(durableId(from), to);
    expect(to).toBe("file:/d/copy.csv");
    expect(enabled()[to]).toBe(true);
    expect(localStorage.getItem(board(to))).toBe("mine");
  });

  it("does not turn the assistant on, or overwrite a board the target has", () => {
    localStorage.setItem(board("file:/a"), "mine");
    localStorage.setItem(board("file:/b"), "theirs");
    carryIdentity("file:/a", "file:/b");
    expect(enabled()["file:/b"]).toBeUndefined();
    expect(localStorage.getItem(board("file:/b"))).toBe("theirs");
  });
});
