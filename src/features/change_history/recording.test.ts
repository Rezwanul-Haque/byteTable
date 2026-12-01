import { describe, expect, it } from "vitest";

import type { Workspace } from "../workspaces/types";
import { recordsChanges } from "./recording";

const ws = (kind: string, engine: string, extra: object = {}) =>
  ({ kind, info: { engine }, saved: { params: {} }, ...extra }) as unknown as Workspace;

describe("recordsChanges", () => {
  it("records SQL, DynamoDB and MongoDB workspaces", () => {
    expect(recordsChanges(ws("sql", "postgres"))).toBe(true);
    expect(recordsChanges(ws("document", "dynamodb"))).toBe(true);
    expect(recordsChanges(ws("mongo", "mongodb"))).toBe(true);
  });

  it("does not record the engines with no undo yet", () => {
    expect(recordsChanges(ws("kv", "redis"))).toBe(false);
    expect(recordsChanges(ws("widecolumn", "cassandra"))).toBe(false);
    expect(recordsChanges(ws("search", "typesense"))).toBe(false);
  });
});
