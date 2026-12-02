import { beforeAll, describe, expect, it } from "vitest";

import { HANDLERS, route, setLatency } from "./router";

beforeAll(() => setLatency(() => 0));

describe("demo router", () => {
  it("rejects an unknown command with an unsupported AppErrorPayload", async () => {
    await expect(route("export_table", {})).rejects.toEqual({
      kind: "unsupported",
      message: expect.stringMatching(/desktop app/),
    });
  });

  it("passes handler errors through as plain payloads", async () => {
    await expect(route("connection_save", {})).rejects.toEqual({
      kind: "unsupported",
      message: expect.stringMatching(/desktop app/),
    });
  });

  it("refuses writes on a read-only session", async () => {
    await route("connection_open", { id: "demo-cache", readOnly: true });
    await expect(route("kv_delete_key", { handleId: "demo-redis", key: "x" })).rejects.toEqual(
      expect.objectContaining({ kind: "readOnly" }),
    );
    await route("connection_set_read_only", { handleId: "demo-redis", readOnly: false });
  });
});

// Every renderer source file (the demo's own excluded), read as text through
// Vite so the test needs no Node file APIs.
const SOURCES = import.meta.glob<string>(
  ["../../features/**/*.{ts,tsx}", "../../shared/**/*.{ts,tsx}", "!**/*.test.ts"],
  { query: "?raw", import: "default", eager: true },
);

/** Every `invoke("<name>"` in the renderer, so the demo can't drift onto names that no longer exist. */
function rendererCommands(): Set<string> {
  const names = new Set<string>();
  for (const text of Object.values(SOURCES)) {
    for (const m of text.matchAll(/invoke(?:<[^(]*>)?\(\s*"([a-z_]+)"/g)) names.add(m[1]!);
  }
  return names;
}

describe("demo command coverage", () => {
  it("only handles commands the renderer actually invokes", () => {
    const known = rendererCommands();
    expect(known.size).toBeGreaterThan(100);
    const stale = Object.keys(HANDLERS).filter((cmd) => !known.has(cmd));
    expect(stale).toEqual([]);
  });
});
