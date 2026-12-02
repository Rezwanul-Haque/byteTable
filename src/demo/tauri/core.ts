// Demo stand-in for `@tauri-apps/api/core` (aliased in vite.demo.config.ts).
// `invoke` goes to the in-browser fake backend instead of the Rust core.

export type InvokeArgs = Record<string, unknown>;

// Loaded lazily: the backends import renderer modules (settings defaults,
// wire types) that themselves import this file, and a static import would make
// that a module cycle evaluated in the wrong order.
const router = import("../backend/router");

export async function invoke<T>(cmd: string, args?: InvokeArgs): Promise<T> {
  const { route } = await router;
  return route(cmd, args) as Promise<T>;
}

/** Streaming channel. The args object reaches the handler as is, so a backend
 *  that streams (the assistant's simulated model) calls `onmessage` itself. */
export class Channel<T = unknown> {
  id = 0;
  onmessage: (message: T) => void = () => {};
  toJSON(): string {
    return "__CHANNEL__:0";
  }
}

export function convertFileSrc(filePath: string): string {
  return filePath;
}

export function isTauri(): boolean {
  return false;
}
