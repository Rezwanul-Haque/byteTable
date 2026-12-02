// Demo stand-in for `@tauri-apps/api/event`.
//
// On desktop, Rust emits a few events into the renderer (e.g. the tray's
// `tray://select-workspace`). Here the desktop shell plays Rust's part through
// `emitFromNative`. The renderer's own `emit` stays a no-op: there is only one
// window, so a broadcast from it has no one else to reach.

type Unlisten = () => void;
type Handler<T> = (event: { event: string; id: number; payload: T }) => void;

const listeners = new Map<string, Set<Handler<unknown>>>();
let nextId = 1;

export async function listen<T>(event: string, handler: Handler<T>): Promise<Unlisten> {
  const set = listeners.get(event) ?? new Set();
  set.add(handler as Handler<unknown>);
  listeners.set(event, set);
  return () => set.delete(handler as Handler<unknown>);
}

export async function once<T>(event: string, handler: Handler<T>): Promise<Unlisten> {
  const off = await listen<T>(event, (e) => {
    off();
    handler(e);
  });
  return off;
}

export async function emit(): Promise<void> {}

/** Deliver an event to the renderer as if the native side had emitted it. */
export function emitFromNative<T>(event: string, payload: T): void {
  for (const handler of listeners.get(event) ?? []) {
    handler({ event, id: nextId++, payload });
  }
}

/** Whether the renderer has subscribed to `event` yet (it does so on mount). */
export function hasListener(event: string): boolean {
  return (listeners.get(event)?.size ?? 0) > 0;
}
