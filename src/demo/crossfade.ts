// Crossfade for Show me swaps, inside the app's window (iframe).
//
// With View Transitions (Chrome/Edge 111+, Safari 18+), the browser keeps
// painting a snapshot of the current screen while `update` closes the previous
// demo and opens the next one underneath, then dissolves old into new: no
// half-built frames, no blank window. Elsewhere, the shell fades the window
// content out, runs `update`, and fades it back in.

import { shell } from "./bridge";

/** How long the old screen takes to dissolve into the new one. */
const CROSSFADE_MS = 320;
/** Fallback fade (AppWindow.css transitions the content over 0.16s). */
const FALLBACK_FADE_MS = 160;
const STYLE_ID = "demo-crossfade-style";

const CSS = `
::view-transition-old(root),
::view-transition-new(root) {
  animation-duration: ${CROSSFADE_MS}ms;
  animation-timing-function: ease;
}
@media (prefers-reduced-motion: reduce) {
  ::view-transition-group(*),
  ::view-transition-old(*),
  ::view-transition-new(*) {
    animation: none;
  }
}`;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function crossfade(update: () => Promise<void>): Promise<void> {
  if (typeof document.startViewTransition === "function") {
    if (!document.getElementById(STYLE_ID)) {
      const style = document.createElement("style");
      style.id = STYLE_ID;
      style.textContent = CSS;
      document.head.appendChild(style);
    }
    const transition = document.startViewTransition(update);
    // The swap itself must finish (and surface its errors); the dissolve can
    // be skipped (e.g. it ran past the browser's time limit) without harm.
    await transition.updateCallbackDone;
    await transition.finished.catch(() => undefined);
    return;
  }
  const s = shell();
  s?.setWindowState({ switching: true });
  await sleep(FALLBACK_FADE_MS);
  try {
    await update();
  } finally {
    s?.setWindowState({ switching: false });
  }
}
