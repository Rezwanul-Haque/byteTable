// Shared state between the `@tauri-apps/api/window` stub (what the renderer
// calls) and the desktop shell's AppWindow (what draws the window). A tiny
// external store so both React and plain module code can read and write it.

export type WindowMode = "open" | "minimized" | "closed";

export interface WindowState {
  mode: WindowMode;
  zoomed: boolean;
  /** True once the window has opened at least once: the app stays mounted
   *  from then on, so closing hides it like the desktop app's tray. */
  booted: boolean;
  /** A Show me is swapping what the app shows: its content fades out while
   *  the previous demo is undone and the next one opens (recipes.ts). */
  switching: boolean;
}

// The window opens zoomed: the app fills the desktop under the menu bar, as
// the real app does full screen. The green light restores it to a window.
let state: WindowState = { mode: "closed", zoomed: true, booted: false, switching: false };
const listeners = new Set<() => void>();

export function getWindowState(): WindowState {
  return state;
}

export function setWindowState(patch: Partial<WindowState>): void {
  state = { ...state, ...patch, booted: state.booted || patch.mode === "open" };
  for (const fn of listeners) fn();
}

export function subscribeWindowState(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
