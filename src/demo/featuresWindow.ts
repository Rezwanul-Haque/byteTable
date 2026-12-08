// State for the Features drawer, which slides in from the desktop's left edge
// over the app window. Same tiny external-store shape as windowState.ts.
//
// - "pinned": opened from the dock or the menu bar; stays until closed.
// - "peek": opened by moving the pointer to the left screen edge; closes again
//   when the pointer leaves the drawer.
// - "closed".

export type FeaturesMode = "closed" | "peek" | "pinned";

export interface FeaturesWindowState {
  mode: FeaturesMode;
  /** Whether the drawer has been opened at all this visit — the menu bar's
   *  Features button ripples until it has. */
  everOpened: boolean;
}

let state: FeaturesWindowState = { mode: "closed", everOpened: false };
const listeners = new Set<() => void>();

function set(mode: FeaturesMode): void {
  if (state.mode === mode) return;
  state = { mode, everOpened: state.everOpened || mode !== "closed" };
  for (const fn of listeners) fn();
}

export function getFeaturesWindow(): FeaturesWindowState {
  return state;
}

export function subscribeFeaturesWindow(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function openFeatures(mode: "peek" | "pinned"): void {
  // A peek never downgrades a drawer that's already pinned open.
  if (mode === "peek" && state.mode === "pinned") return;
  set(mode);
}

export function closeFeatures(): void {
  set("closed");
}

/** The dock button: pin it open, or close it if it's showing. */
export function toggleFeatures(): void {
  set(state.mode === "closed" ? "pinned" : "closed");
}

// The feature whose Show me ran last (its catalog text), so the drawer can
// mark it — and reopen on it — after it hid itself to show the result.
let lastShown: string | null = null;
const shownListeners = new Set<() => void>();

export const getLastShown = (): string | null => lastShown;

export function markShown(text: string): void {
  if (lastShown === text) return;
  lastShown = text;
  for (const fn of shownListeners) fn();
}

export function subscribeLastShown(fn: () => void): () => void {
  shownListeners.add(fn);
  return () => shownListeners.delete(fn);
}
