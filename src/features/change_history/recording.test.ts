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

  it("records Cassandra, Redis and Typesense workspaces too", () => {
    expect(recordsChanges(ws("kv", "redis"))).toBe(true);
    expect(recordsChanges(ws("cassandra", "cassandra"))).toBe(true);
    expect(recordsChanges(ws("typesense", "typesense"))).toBe(true);
  });

  it("does not record an engine it has no undo for", () => {
    expect(recordsChanges(ws("document", "elasticsearch"))).toBe(false);
  });
});
