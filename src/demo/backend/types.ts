// Contract between the demo's `invoke` stub and the in-browser fake backends.
//
// Each backend exports a `HandlerTable`: Tauri command name → handler. The
// handler receives the exact args object the renderer passed to `invoke()` and
// returns (or resolves) the value the Rust command would have serialized.
// Throwing an `AppErrorPayload` rejects the invoke with that payload; anything
// else thrown is normalised by the router to `{ kind: "database" }`.

import type { AppErrorKind, AppErrorPayload } from "../../shared/api/error";

// Handlers read loosely-typed invoke args; each one narrows what it needs.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type InvokeArgs = Record<string, any>;

export type Handler = (args: InvokeArgs) => unknown;

export type HandlerTable = Record<string, Handler>;

/** Fixed handle ids for the demo connections. */
export const HANDLE = {
  sqlite: "demo-sqlite",
  mysql: "demo-mysql",
  redis: "demo-redis",
  mongo: "demo-mongo",
  consul: "demo-consul",
  minio: "demo-minio",
  s3: "demo-s3",
  r2: "demo-r2",
  elasticsearch: "demo-elasticsearch",
} as const;

/** Saved-connection ids (what `connection_open({ id })` receives). */
export const CONN_ID = {
  sqlite: "demo-byteshop",
  mysql: "demo-billing",
  redis: "demo-cache",
  mongo: "demo-catalog",
  consul: "demo-mesh",
  minio: "demo-files",
  s3: "demo-assets",
  r2: "demo-cdn",
  elasticsearch: "demo-search",
} as const;

export class DemoError extends Error implements AppErrorPayload {
  constructor(
    public kind: AppErrorKind,
    message: string,
  ) {
    super(message);
  }
  /** What actually crosses the invoke boundary: a plain payload object. */
  toPayload(): AppErrorPayload {
    return { kind: this.kind, message: this.message };
  }
}

export function fail(kind: AppErrorKind, message: string): never {
  throw new DemoError(kind, message);
}

/** The message every command outside the demo's scope rejects with. */
export function desktopOnly(feature: string): never {
  fail("unsupported", `${feature} needs the desktop app. Download ByteTable to use it.`);
}
