// Auto-play tour: runs every Show me in the Features drawer's order, one at a
// time, with a pause on each so the visitor can read the caption and see the
// ring. State is a tiny external store; the caption bar (shell/TourBar.tsx)
// renders it and the drawer's play button starts it.

import { windowGroups } from "./features/catalog";
import { runShowMe } from "./features/recipes";
import { closeFeatures, markShown } from "./featuresWindow";

export interface TourStep {
  group: string;
  text: string;
  demo: string;
}

export type TourStatus = "idle" | "playing" | "paused";

export interface TourState {
  status: TourStatus;
  index: number;
  steps: TourStep[];
  /** True while the current step's Show me is still opening. */
  busy: boolean;
}

/** How long each feature stays on screen once it has opened. */
export const DWELL_MS = 3500;

const STEPS: TourStep[] = windowGroups().flatMap((g) =>
  g.items.filter((i) => i.demo).map((i) => ({ group: g.title, text: i.text, demo: i.demo! })),
);

let state: TourState = { status: "idle", index: 0, steps: STEPS, busy: false };
const listeners = new Set<() => void>();
/** Bumped to cancel whatever step/timer is in flight. */
let run = 0;
let timer: number | undefined;

function set(patch: Partial<TourState>): void {
  state = { ...state, ...patch };
  for (const fn of listeners) fn();
}

export const getTour = (): TourState => state;

export function subscribeTour(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function cancel(): number {
  window.clearTimeout(timer);
  return ++run;
}

/** Show step `index`, then (if still playing) wait and move on. */
async function show(index: number): Promise<void> {
  const token = cancel();
  set({ index, busy: true });
  markShown(STEPS[index]!.text);
  try {
    await runShowMe(STEPS[index]!.demo);
  } catch {
    /* a step that can't open is skipped, not fatal */
  }
  if (token !== run) return;
  set({ busy: false });
  if (state.status !== "playing") return;
  timer = window.setTimeout(() => {
    if (token !== run || state.status !== "playing") return;
    if (index + 1 < STEPS.length) void show(index + 1);
    else set({ status: "idle" });
  }, DWELL_MS);
}

/** Start from the beginning (or from `index`). */
export function startTour(index = 0): void {
  closeFeatures();
  set({ status: "playing" });
  void show(Math.max(0, Math.min(index, STEPS.length - 1)));
}

export function pauseTour(): void {
  if (state.status !== "playing") return;
  cancel();
  set({ status: "paused", busy: false });
}

/** Carry on with the next feature. */
export function resumeTour(): void {
  if (state.status !== "paused") return;
  set({ status: "playing" });
  if (state.index + 1 < STEPS.length) void show(state.index + 1);
  else set({ status: "idle" });
}

export function stepTour(delta: 1 | -1): void {
  if (state.status === "idle") return;
  const next = state.index + delta;
  if (next < 0 || next >= STEPS.length) return;
  void show(next);
}

/** Stop; whatever the last feature opened stays on screen. */
export function stopTour(): void {
  cancel();
  set({ status: "idle", busy: false });
}
