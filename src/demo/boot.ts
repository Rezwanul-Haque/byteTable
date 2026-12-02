// Tiny first script on /v2: decide whether this screen gets the live desktop,
// and drive the startup screen (#demo-boot in demo.html) while it loads.
// Narrow screens keep the static page and never download the app bundle.

import { BOOTED_EVENT } from "./bridge";

const WIDE = "(min-width: 900px)";
/** The startup screen stays up at least this long, so it reads as a boot. */
const MIN_BOOT_MS = 1800;
const FADE_MS = 500;

const bootScreen = (): HTMLElement | null => document.getElementById("demo-boot");

function progress(fraction: number): void {
  bootScreen()?.style.setProperty("--boot-progress", `${Math.round(fraction * 100)}%`);
}

/** Fade the startup screen out and let the desktop "launch" ByteTable. */
function finish(): void {
  const screen = bootScreen();
  document.documentElement.classList.add("demo-booted");
  window.__demoBooted = true;
  window.dispatchEvent(new CustomEvent(BOOTED_EVENT));
  if (!screen) return;
  screen.classList.add("is-done");
  window.setTimeout(() => screen.remove(), FADE_MS + 50);
}

async function start(): Promise<void> {
  const started = performance.now();
  document.documentElement.classList.add("demo-loading");
  progress(0.15);
  try {
    const { mountDemo } = await import("./main");
    progress(0.6);
    mountDemo();
    progress(0.75);
    await document.fonts.ready;
    progress(0.9);
  } catch (err) {
    console.warn("[demo] failed to start", err);
    document.documentElement.classList.remove("demo-loading", "demo-live");
    finish(); // reveal the static page rather than a stuck boot screen
    return;
  }
  const wait = Math.max(0, MIN_BOOT_MS - (performance.now() - started));
  window.setTimeout(() => {
    progress(1);
    // Let the bar visibly reach the end before the screen fades.
    window.setTimeout(finish, 350);
  }, wait);
}

const query = window.matchMedia(WIDE);
if (query.matches) {
  void start();
} else {
  // Rotating a tablet or widening the window later still gets the demo.
  const onChange = (event: MediaQueryListEvent): void => {
    if (!event.matches) return;
    query.removeEventListener("change", onChange);
    void start();
  };
  query.addEventListener("change", onChange);
}
