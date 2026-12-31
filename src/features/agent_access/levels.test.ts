import { describe, expect, it } from "vitest";

import type { ActivityEntry } from "./api";
import {
  canChange,
  cellText,
  clientSnippet,
  effectiveLevel,
  entriesFor,
  isNewValueColumn,
  matches,
  supported,
  tableIn,
  titleOf,
  writeBlocked,
} from "./levels";

const on = { mcpOn: true, mcpWrites: false };
const writesOn = { mcpOn: true, mcpWrites: true };

const entry = (over: Partial<ActivityEntry>): ActivityEntry => ({
  id: "1",
  at: 0,
  agent: "claude-code",
  tool: "run_query",
  outcome: "ok",
  elapsedMs: 1,
  ...over,
});

describe("effectiveLevel", () => {
  it("is off for everything while agent access is off", () => {
    const off = { mcpOn: false, mcpWrites: true };
    expect(effectiveLevel("read", "dev", "postgres", off)).toBe("off");
    expect(effectiveLevel("write", "dev", "postgres", off)).toBe("off");
  });

  it("is off for a connection with no stored level", () => {
    expect(effectiveLevel(undefined, "dev", "postgres", on)).toBe("off");
  });

  it("is off for an engine agents cannot use", () => {
    expect(effectiveLevel("read", "dev", "consul", on)).toBe("off");
    expect(effectiveLevel("read", "dev", "s3", on)).toBe("off");
  });

  it("keeps schema and read as stored", () => {
    expect(effectiveLevel("schema", "production", "mysql", on)).toBe("schema");
    expect(effectiveLevel("read", "production", "mysql", on)).toBe("read");
  });

  it("reports write only off production, with writes on, on a writable connection", () => {
    expect(effectiveLevel("write", "production", "postgres", writesOn)).toBe("read");
    expect(effectiveLevel("write", "dev", "postgres", on)).toBe("read");
    expect(effectiveLevel("write", "dev", "postgres", writesOn, true)).toBe("read");
    expect(effectiveLevel("write", "dev", "postgres", writesOn)).toBe("write");
    expect(effectiveLevel("write", "staging", "postgres", writesOn)).toBe("write");
  });
});

describe("supported", () => {
  it("covers every engine agents can read", () => {
    const sql = ["sqlite", "mysql", "postgres", "mssql", "clickhouse"] as const;
    const readable = [
      "cassandra",
      "dynamodb",
      "mongodb",
      "elasticsearch",
      "typesense",
      "redis",
    ] as const;
    for (const e of [...sql, ...readable]) expect(supported(e)).toBe(true);
    for (const e of ["consul", "minio", "s3", "r2"] as const) expect(supported(e)).toBe(false);
    for (const e of sql) expect(canChange(e)).toBe(true);
    for (const e of readable) {
      expect(canChange(e)).toBe(false);
      expect(effectiveLevel("write", "dev", e, writesOn)).toBe("read");
      expect(writeBlocked("dev", e, writesOn)).toBe("agents.level.write.engine");
    }
  });
});

describe("writeBlocked", () => {
  it("gives the most permanent reason first", () => {
    expect(writeBlocked("production", "postgres", writesOn)).toBe("agents.level.write.notProd");
    expect(writeBlocked("production", "postgres", on, true)).toBe("agents.level.write.notProd");
    expect(writeBlocked("dev", "postgres", writesOn, true)).toBe("agents.level.write.readOnly");
    expect(writeBlocked("dev", "postgres", on)).toBe("agents.level.write.off");
  });

  it("is null when the level can be chosen", () => {
    expect(writeBlocked("dev", "postgres", writesOn)).toBeNull();
    expect(writeBlocked("staging", "postgres", writesOn)).toBeNull();
  });
});

describe("tableIn", () => {
  it("finds the first table a statement names", () => {
    expect(tableIn("SELECT * FROM users WHERE id = 1")).toBe("users");
    expect(tableIn('select 1 from "public"."Orders" o')).toBe("Orders");
    expect(tableIn("UPDATE `shop`.`items` SET a = 1")).toBe("items");
    expect(tableIn("INSERT INTO [dbo].[logs] VALUES (1)")).toBe("logs");
  });

  it("is null when there is none", () => {
    expect(tableIn("SELECT 1")).toBeNull();
    expect(tableIn(undefined)).toBeNull();
  });
});

describe("cellText / isNewValueColumn", () => {
  it("writes a cell as text", () => {
    expect(cellText(null)).toBe("NULL");
    expect(cellText(3)).toBe("3");
    expect(cellText({ a: 1 })).toBe('{"a":1}');
  });

  it("recognises the dry run's new-value columns", () => {
    expect(isNewValueColumn("→ note")).toBe(true);
    expect(isNewValueColumn("note")).toBe(false);
  });
});

describe("titleOf", () => {
  it("names the collection or key a read was for", () => {
    const sent = { columns: [], rowCount: 2, truncated: false, maskedColumns: [], sample: [] };
    expect(
      titleOf(entry({ tool: "find_documents", request: '{"collection":"orders"}', sent })),
    ).toEqual({ key: "agents.title.found", vars: { count: 2, from: "orders" } });
    expect(
      titleOf(entry({ tool: "find_documents", request: "not json", outcome: "refused" })),
    ).toEqual({ key: "agents.title.queryStoppedBare", vars: {} });
    expect(titleOf(entry({ tool: "read_key", request: "cart:1", sent }))).toEqual({
      key: "agents.title.readKey",
      vars: { key: "cart:1" },
    });
  });

  it("describes a read with its row count and table", () => {
    const t = titleOf(
      entry({
        request: "SELECT * FROM users",
        sent: { columns: [], rowCount: 32, truncated: false, maskedColumns: [], sample: [] },
      }),
    );
    expect(t).toEqual({ key: "agents.title.read", vars: { count: 32, table: "users" } });
  });

  it("describes a plan-only call as a plan, not a read", () => {
    expect(titleOf(entry({ request: "SELECT * FROM users", planOnly: true })).key).toBe(
      "agents.title.plan",
    );
  });

  it("describes a refused or failed query as stopped", () => {
    expect(titleOf(entry({ request: "DELETE FROM users", outcome: "refused" }))).toEqual({
      key: "agents.title.queryStopped",
      vars: { table: "users" },
    });
    expect(titleOf(entry({ request: "SELECT 1", outcome: "failed" })).key).toBe(
      "agents.title.queryStoppedBare",
    );
  });

  it("describes the schema calls", () => {
    expect(titleOf(entry({ tool: "list_connections", names: ["a", "b"] }))).toEqual({
      key: "agents.title.listed",
      vars: { count: 2 },
    });
    expect(titleOf(entry({ tool: "search", request: "user", names: ["users"] }))).toEqual({
      key: "agents.title.searched",
      vars: { q: "user", count: 1 },
    });
    expect(titleOf(entry({ tool: "search", names: ["users", "orders"] })).key).toBe(
      "agents.title.listedTables",
    );
    expect(titleOf(entry({ tool: "search", outcome: "refused" })).key).toBe(
      "agents.title.searchRefused",
    );
  });

  it("describes a proposed change by how it ended", () => {
    const change = (over: Partial<ActivityEntry>) =>
      titleOf(entry({ tool: "propose_change", request: "DELETE FROM orders", ...over }));
    expect(change({ outcome: "refused" })).toEqual({
      key: "agents.title.changeRefused",
      vars: { table: "orders" },
    });
    expect(change({ outcome: "approved", rows: 4 })).toEqual({
      key: "agents.title.changed",
      vars: { count: 4, table: "orders" },
    });
    expect(change({ outcome: "denied" }).key).toBe("agents.title.changeDenied");
    expect(change({ outcome: "failed" }).key).toBe("agents.title.changeFailed");
    expect(change({ outcome: "approved", rows: 1, request: "nonsense" }).key).toBe(
      "agents.title.changedBare",
    );
  });
});

describe("clientSnippet", () => {
  it("writes a Claude Code command, quoting a path with a space", () => {
    expect(clientSnippet("claude-code", "/usr/bin/bytetable")).toBe(
      "claude mcp add bytetable -- /usr/bin/bytetable mcp",
    );
    expect(
      clientSnippet("claude-code", "/Applications/Byte Table.app/Contents/MacOS/bytetable"),
    ).toBe(
      "claude mcp add bytetable -- '/Applications/Byte Table.app/Contents/MacOS/bytetable' mcp",
    );
  });

  it("writes JSON config for Cursor and Claude Desktop", () => {
    const parsed = JSON.parse(
      clientSnippet("cursor", "C:\\Program Files\\ByteTable\\bytetable.exe"),
    );
    expect(parsed).toEqual({
      mcpServers: {
        bytetable: { command: "C:\\Program Files\\ByteTable\\bytetable.exe", args: ["mcp"] },
      },
    });
    expect(clientSnippet("claude-desktop", "/x")).toBe(clientSnippet("cursor", "/x"));
  });

  it("writes the bare command for any other client", () => {
    expect(clientSnippet("other", "/usr/bin/bytetable")).toBe("/usr/bin/bytetable mcp");
  });
});

describe("entriesFor / matches", () => {
  const list = [
    entry({ id: "a", connectionId: "c1", request: "SELECT * FROM users" }),
    entry({ id: "b", connectionId: "c2", request: "SELECT * FROM orders" }),
    entry({ id: "c", tool: "list_connections", names: ["Shop"] }),
  ];

  it("keeps a connection's own calls only", () => {
    expect(entriesFor(list, "c1").map((e) => e.id)).toEqual(["a"]);
    // Never used: the connection list an agent asked for is not its activity.
    expect(entriesFor(list, "c3")).toEqual([]);
  });

  it("keeps every call for the full list", () => {
    expect(entriesFor(list, null).map((e) => e.id)).toEqual(["a", "b", "c"]);
  });

  it("searches the tool, agent, request, reason and names", () => {
    expect(matches(list[0]!, "USERS")).toBe(true);
    expect(matches(list[0]!, "claude")).toBe(true);
    expect(matches(list[2]!, "shop")).toBe(true);
    expect(matches(list[0]!, "orders")).toBe(false);
    expect(matches(list[0]!, "  ")).toBe(true);
  });
});
