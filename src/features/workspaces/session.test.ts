import { beforeEach, describe, expect, it } from "vitest";

import { forgetSession, readSession, writeSession } from "./session";
import type { WorkspaceUiState } from "./types";

// Vitest runs in node: give the module a minimal localStorage.
const store = new Map<string, string>();
globalThis.localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
  clear: () => store.clear(),
  key: () => null,
  length: 0,
} as Storage;

const ui = {
  tabs: [{ id: "t1", kind: "map", schema: "main" }],
  activeTabId: "t1",
} as unknown as WorkspaceUiState;

describe("forgetSession", () => {
  beforeEach(() => store.clear());

  it("drops one connection's tabs and keeps the others", () => {
    writeSession("a", ui);
    writeSession("b", ui);
    forgetSession("a");
    expect(readSession("a")).toBeNull();
    expect(readSession("b")?.tabs).toHaveLength(1);
  });

  it("is a no-op for an unknown connection", () => {
    writeSession("a", ui);
    forgetSession("zzz");
    expect(readSession("a")?.tabs).toHaveLength(1);
  });
});
