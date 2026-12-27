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

/** A stand-in picture for an object in the demo's MinIO (its `btobject` scheme
 *  has no server here): two colours that differ from file to file. */
function picture(path: string): string {
  let h = 7;
  for (const c of path) h = (h * 31 + c.charCodeAt(0)) % 360;
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 200"><defs><linearGradient id="g" x2="1" y2="1">' +
    `<stop stop-color="hsl(${h} 60% 62%)"/><stop offset="1" stop-color="hsl(${(h + 60) % 360} 55% 38%)"/>` +
    '</linearGradient></defs><rect width="320" height="200" fill="url(#g)"/>' +
    '<circle cx="236" cy="58" r="22" fill="#fff" opacity=".7"/><path d="M0 200l96-104 62 66 44-42 118 80z" fill="#000" opacity=".28"/></svg>';
  return "data:image/svg+xml," + encodeURIComponent(svg);
}

export function convertFileSrc(filePath: string, protocol?: string): string {
  return protocol === "btobject" ? picture(filePath) : filePath;
}

export function isTauri(): boolean {
  return false;
}
