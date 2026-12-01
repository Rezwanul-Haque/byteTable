import { beforeEach, describe, expect, it } from "vitest";

import { useHistoryStore } from "./state";

beforeEach(() => {
  useHistoryStore.setState({ applied: null, version: 0 });
});

describe("noteApplied", () => {
  it("names the connection and moves the nonce on every apply, even the same one", () => {
    const { noteApplied } = useHistoryStore.getState();
    noteApplied("conn-a");
    const first = useHistoryStore.getState().applied;
    noteApplied("conn-a");
    const second = useHistoryStore.getState().applied;
    expect(first?.connectionId).toBe("conn-a");
    expect(second?.nonce).toBe((first?.nonce ?? 0) + 1);
  });

  it("is separate from the log's version, which every recorded write moves", () => {
    useHistoryStore.getState().noteApplied("conn-a");
    expect(useHistoryStore.getState().version).toBe(0);
  });
});
