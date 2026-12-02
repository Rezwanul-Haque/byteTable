// "Show me" ring light: after a recipe runs, a glowing ring pulses around the
// part of the app it is about, then fades. Runs inside the app's iframe (the
// ByteTable window), so the ring is positioned in the app's own coordinates.
// It tracks the element while it shows, so a panel still animating into place
// keeps its ring on it.

const RING_ID = "demo-spotlight";
const STYLE_ID = "demo-spotlight-style";
const SHOW_MS = 2600;
const WAIT_MS = 2500;
const PAD = 6;

const CSS = `
#${RING_ID} {
  position: fixed;
  z-index: 2147483000;
  pointer-events: none;
  border-radius: 12px;
  box-shadow:
    0 0 0 2px rgb(45 212 167 / 0.95),
    0 0 18px 4px rgb(45 212 167 / 0.55),
    inset 0 0 14px rgb(45 212 167 / 0.25);
  animation:
    demo-spot-pulse 0.9s ease-in-out 3,
    demo-spot-out 0.45s ease ${SHOW_MS - 450}ms forwards;
}
@keyframes demo-spot-pulse {
  0%, 100% { box-shadow: 0 0 0 2px rgb(45 212 167 / 0.95), 0 0 18px 4px rgb(45 212 167 / 0.55), inset 0 0 14px rgb(45 212 167 / 0.25); }
  50% { box-shadow: 0 0 0 3px rgb(94 234 212 / 1), 0 0 30px 10px rgb(45 212 167 / 0.7), inset 0 0 20px rgb(45 212 167 / 0.35); }
}
@keyframes demo-spot-out { to { opacity: 0; } }
/* A ringed control that only shows on hover (the editor's Beautify button)
   stays visible while the ring is on it. */
.demo-spotlit { opacity: 1 !important; visibility: visible !important; }
@media (prefers-reduced-motion: reduce) {
  #${RING_ID} { animation: demo-spot-out 0.3s ease ${SHOW_MS - 300}ms forwards; }
}`;

let cleanup: (() => void) | null = null;

function visible(el: Element): boolean {
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
}

/**
 * `selector`, or `selector|text` to pick the match whose text contains `text`
 * (for controls with no distinguishing class, e.g. one tab of several).
 */
export function findTarget(target: string): Element | null {
  return findAll(target)[0] ?? null;
}

/**
 * Every visible match. A trailing `*` on the selector (`.cm-line*`) asks the
 * ring to span all of them, e.g. just the lines of code in a tall editor.
 */
function findAll(target: string): Element[] {
  const [raw, text] = target.split("|") as [string, string | undefined];
  const selector = raw.endsWith("*") ? raw.slice(0, -1) : raw;
  const matches = [...document.querySelectorAll(selector)].filter(
    (el) => visible(el) && (!text || (el.textContent ?? "").includes(text)),
  );
  return raw.endsWith("*") ? matches : matches.slice(0, 1);
}

/** The box around every element in `els`. */
function unionRect(els: Element[]): DOMRect {
  const rects = els.map((e) => e.getBoundingClientRect());
  const top = Math.min(...rects.map((r) => r.top));
  const left = Math.min(...rects.map((r) => r.left));
  const bottom = Math.max(...rects.map((r) => r.bottom));
  const right = Math.max(...rects.map((r) => r.right));
  return new DOMRect(left, top, right - left, bottom - top);
}

/** The part of the window `el` can be seen in, after its clipping ancestors. */
interface Box {
  top: number;
  left: number;
  bottom: number;
  right: number;
}

function visibleBox(el: Element): Box {
  const box: Box = { top: 0, left: 0, bottom: window.innerHeight, right: window.innerWidth };
  // A fixed-position box (a popover rendered inside the rail, say) isn't
  // clipped by its ancestors' overflow, so stop at the first one.
  if (getComputedStyle(el).position === "fixed") return box;
  for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
    const cs = getComputedStyle(p);
    if (cs.position === "fixed") {
      clip(box, p, cs);
      break;
    }
    clip(box, p, cs);
  }
  return box;
}

/** Shrink `box` to `p`'s rect if `p` clips its overflow. */
function clip(box: Box, p: Element, cs: CSSStyleDeclaration): void {
  if (!/(auto|scroll|hidden|clip)/.test(cs.overflow + cs.overflowX + cs.overflowY)) return;
  const r = p.getBoundingClientRect();
  box.top = Math.max(box.top, r.top);
  box.left = Math.max(box.left, r.left);
  box.bottom = Math.min(box.bottom, r.bottom);
  box.right = Math.min(box.right, r.right);
}

/** Ring the first visible match of `selector` (see `findTarget`); false if it never shows up. */
export async function spotlight(selector: string): Promise<boolean> {
  cleanup?.();
  const started = performance.now();
  let el = findTarget(selector);
  while (!el && performance.now() - started < WAIT_MS) {
    await new Promise((r) => setTimeout(r, 80));
    el = findTarget(selector);
  }
  if (!el) return false;
  let target = el;
  target.classList.add("demo-spotlit");
  const span = selector.split("|")[0]!.endsWith("*");
  // Bring it into view inside its own scroll container (a tall dialog, a long
  // list) before ringing it; "nearest" leaves an already-visible one alone.
  target.scrollIntoView({ block: "nearest", inline: "nearest" });

  if (!document.getElementById(STYLE_ID)) {
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = CSS;
    document.head.appendChild(style);
  }
  const ring = document.createElement("div");
  ring.id = RING_ID;
  ring.setAttribute("aria-hidden", "true");
  document.body.appendChild(ring);

  // Clamp to the window so a tall element's ring stays on screen.
  let frame = 0;
  const place = () => {
    // A re-render (a sorted header, a refreshed list) can swap the element
    // out from under the ring: follow its replacement.
    if (!target.isConnected) {
      const next = findTarget(selector);
      if (next) {
        target = next;
        target.classList.add("demo-spotlit");
      }
    }
    const r = span ? unionRect(findAll(selector)) : target.getBoundingClientRect();
    // Nothing to outline while the target is gone or has no size (a grid
    // between pages): hide rather than shrink to a dot in the corner.
    ring.style.visibility = r.width === 0 && r.height === 0 ? "hidden" : "";
    // Visible part only: clip to the window and to every clipping ancestor (a
    // dialog's scrolling body), so the ring never outlines content that is
    // scrolled out of sight below a dialog's edge.
    const view = visibleBox(target);
    const top = Math.max(view.top + 2, r.top - PAD);
    const left = Math.max(view.left + 2, r.left - PAD);
    const bottom = Math.min(view.bottom - 2, r.bottom + PAD);
    const right = Math.min(view.right - 2, r.right + PAD);
    Object.assign(ring.style, {
      top: `${top}px`,
      left: `${left}px`,
      width: `${Math.max(0, right - left)}px`,
      height: `${Math.max(0, bottom - top)}px`,
    });
    frame = requestAnimationFrame(place);
  };
  place();

  const timer = window.setTimeout(() => cleanup?.(), SHOW_MS);
  cleanup = () => {
    target.classList.remove("demo-spotlit");
    cancelAnimationFrame(frame);
    window.clearTimeout(timer);
    ring.remove();
    cleanup = null;
  };
  return true;
}

/** Remove a ring that's still showing (a new Show me is starting). */
export function clearSpotlight(): void {
  cleanup?.();
}
