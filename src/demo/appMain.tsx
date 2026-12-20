// The app window's document (demo-app.html, inside the shell's iframe).
// Mirrors `src/main.tsx` — fonts, global styles, settings bootstrap, <App/> —
// with the demo's Tauri stubs (aliased by vite.demo.config.ts) underneath, and
// publishes `__demoApp` so the shell can drive it.

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import "@fontsource/ibm-plex-sans/400.css";
import "@fontsource/ibm-plex-sans/500.css";
import "@fontsource/ibm-plex-sans/600.css";
import "@fontsource/jetbrains-mono/400.css";
import "@fontsource/jetbrains-mono/500.css";
import "@fontsource/jetbrains-mono/600.css";
import "@fontsource/kalam/400.css";
import "material-symbols/rounded.css";

import "../shared/styles/tokens.css";
import "../shared/styles/global.css";
import "../shared/styles/glass.css";
import "../shared/styles/liquid.css";

// Before any app module: fills in an API plain-http origins lack.
import "./randomUuid";
// Must come before the bootstrap: seeds the demo's default theme (Liquid Glass)
// on a first visit, and ES modules evaluate in import order.
import "./defaultTheme";
import "../features/settings/bootstrap";

import { App } from "../App";
import { useAssistantStore } from "../features/assistant/state";
import { useSettingsStore } from "../features/settings/state";
import { useValueSearchStore } from "../features/value_search/state";
import { useWorkspacesStore } from "../features/workspaces/state";
import { forgetSession } from "../features/workspaces/session";
import { startCompletion } from "@codemirror/autocomplete";
import { EditorSelection } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

import { emitCmd } from "../shared/ui/btCmd";
import { setSidebarCollapsed } from "../shared/ui/sidebarCollapse";
import { shell } from "./bridge";
import { installSqliteLoader } from "./sqliteLoader";
import { clearSpotlight, findTarget, spotlight } from "./spotlight";
import { crossfade } from "./crossfade";
import { emitFromNative, hasListener } from "./tauri/event";

installSqliteLoader();

window.__demoApp = {
  workspaces: useWorkspacesStore,
  settings: useSettingsStore,
  valueSearch: useValueSearchStore,
  assistant: useAssistantStore,
  emitFromNative,
  hasListener,
  command: emitCmd,
  selectAll(marker) {
    const el = document.querySelector<HTMLElement>(".sql-editor-wrap .cm-editor");
    const view = el ? EditorView.findFromDOM(el) : null;
    if (!view) return false;
    const text = view.state.doc.toString();
    const ranges = [];
    for (let at = text.indexOf(marker); at >= 0; at = text.indexOf(marker, at + 1)) {
      ranges.push(EditorSelection.range(at, at + marker.length));
    }
    if (ranges.length === 0) return false;
    view.focus();
    view.dispatch({ selection: EditorSelection.create(ranges) });
    return true;
  },
  showCompletion(marker) {
    const el = document.querySelector<HTMLElement>(".sql-editor-wrap .cm-editor");
    const view = el ? EditorView.findFromDOM(el) : null;
    if (!view) return false;
    const at = view.state.doc.toString().indexOf(marker);
    const pos = at < 0 ? view.state.doc.length : at + marker.length;
    view.focus();
    view.dispatch({ selection: { anchor: pos } });
    return startCompletion(view);
  },
  setSidebarCollapsed,
  transition: crossfade,
  forgetSession,
  spotlight,
  clearSpotlight,
  has: (target) => findTarget(target) !== null,
  scrollToEnd(selector) {
    const host = document.querySelector(selector);
    const box = host
      ? [host, ...host.querySelectorAll("*")].find(
          (e) =>
            e.scrollHeight > e.clientHeight + 20 && getComputedStyle(e).overflowY !== "visible",
        )
      : undefined;
    box?.scrollTo({ top: box.scrollHeight, behavior: "smooth" });
  },
  click(target) {
    const el = findTarget(target);
    if (el instanceof HTMLElement) el.click();
    return el !== null;
  },
  hasOverlay: () =>
    useSettingsStore.getState().settingsTab !== null ||
    document.querySelector(".palette, [aria-modal='true'], .modal") !== null,
  dismissOverlays() {
    useSettingsStore.getState().closeSettings();
    // The palette closes on Escape in its own input; dialogs on Escape at the
    // window (shared/ui/Modal).
    const escape = () =>
      new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true });
    const paletteInput = document.querySelector<HTMLInputElement>(".palette input");
    if (paletteInput) paletteInput.dispatchEvent(escape());
    else if (document.querySelector(".modal, [aria-modal='true']")) window.dispatchEvent(escape());
  },
  type(target, text) {
    const el = findTarget(target);
    if (!(el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement)) return false;
    // React tracks the value it last rendered: set it through the native
    // setter so the input event reads as a change.
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement;
    Object.getOwnPropertyDescriptor(proto.prototype, "value")?.set?.call(el, text);
    el.focus({ preventScroll: true });
    // Number inputs have no selection API (setSelectionRange throws).
    if (el.type !== "number") el.setSelectionRange(text.length, text.length);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  },
  key(target, key) {
    const el = findTarget(target);
    if (!(el instanceof HTMLElement)) return false;
    el.dispatchEvent(new KeyboardEvent("keydown", { key, code: key, bubbles: true }));
    return true;
  },
  mouse(target, type, meta = false) {
    const el = findTarget(target);
    if (!el) return false;
    const r = el.getBoundingClientRect();
    el.dispatchEvent(
      new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        clientX: r.left + r.width / 2,
        clientY: r.top + r.height / 2,
        button: type === "contextmenu" ? 2 : 0,
        metaKey: meta,
      }),
    );
    return true;
  },
  async pointer(target, path, stepMs = 16) {
    const el = findTarget(target);
    if (!el || path.length === 0) return false;
    // A synthetic pointer has no active pointer to capture: make capture a
    // no-op for the gesture rather than let it throw.
    const capture = el.setPointerCapture;
    el.setPointerCapture = () => undefined;
    const fire = (type: string, [x, y]: [number, number]) =>
      el.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          pointerId: 1,
          pointerType: "mouse",
          isPrimary: true,
          button: 0,
          buttons: type === "pointerup" ? 0 : 1,
          clientX: x,
          clientY: y,
        }),
      );
    try {
      fire("pointerdown", path[0]!);
      for (const p of path.slice(1)) {
        await new Promise((r) => setTimeout(r, stepMs));
        fire("pointermove", p);
      }
      fire("pointerup", path[path.length - 1]!);
    } finally {
      el.setPointerCapture = capture;
    }
    return true;
  },
  rect(target) {
    const r = findTarget(target)?.getBoundingClientRect();
    return r ? { x: r.left, y: r.top, w: r.width, h: r.height } : null;
  },
  press(code, key, shift = false) {
    window.focus();
    window.dispatchEvent(
      new KeyboardEvent("keydown", { code, key, metaKey: true, shiftKey: shift, bubbles: true }),
    );
  },
};

// Clicks inside the window never reach the page's listeners: tell the shell,
// so it can bring this window forward and close any open menu-bar menu.
window.addEventListener("pointerdown", () => shell()?.appPointerDown(), true);
// Same for Escape: the shell uses it to stop a running tour.
window.addEventListener(
  "keydown",
  (e) => {
    if (e.key === "Escape" && e.isTrusted) shell()?.appEscape();
  },
  true,
);

const root = document.getElementById("root");
if (!root) throw new Error("#root missing");
createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

// Dismiss the splash (injected from index.html by vite.demo.config.ts) once
// React has painted, as main.tsx does in the desktop app, minus its 1.4s
// minimum: a visitor opening the window shouldn't wait on a splash.
requestAnimationFrame(() =>
  requestAnimationFrame(() => {
    const splash = document.getElementById("bt-splash");
    if (!splash) return;
    splash.classList.add("hide");
    setTimeout(() => splash.remove(), 500);
  }),
);
