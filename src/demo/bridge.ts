// The two halves of the demo talk through this bridge.
//
// The desktop shell (menu bar, dock, windows) runs in the page; the real app
// runs in a same-origin <iframe> that *is* the ByteTable window, so its
// viewport — vh/vw, media queries, innerWidth, fixed positioning — is exactly
// the window, as in the desktop webview. Each side publishes one object on its
// own `window`:
// - `__demoShell` (page): what the Tauri stubs and backends inside the app
//   need from the "OS": window state, the tray, notices, quit.
// - `__demoApp` (iframe): what the shell needs from the app: its stores,
//   native events and key presses (for Features' "Show me" and menu items).
//
// Same origin, so the objects are used directly; no postMessage protocol.

import type { useAssistantStore } from "../features/assistant/state";
import type { useSettingsStore } from "../features/settings/state";
import type { useValueSearchStore } from "../features/value_search/state";
import type { useWorkspacesStore } from "../features/workspaces/state";
import type { BtCmdId } from "../shared/ui/btCmd";
import type { TrayState } from "./trayState";
import type { WindowState } from "./windowState";

/** Event the shell's notifications listen for (dispatched on the page window). */
export const UNAVAILABLE_EVENT = "demo:unavailable";

/** The startup screen has faded out (boot.ts); the desktop may launch the app. */
export const BOOTED_EVENT = "demo:booted";

export interface ShellBridge {
  getWindowState(): WindowState;
  setWindowState(patch: Partial<WindowState>): void;
  subscribeWindowState(fn: () => void): () => void;
  setTrayState(next: TrayState): void;
  /** A desktop-only feature was reached: show the shell's notice. */
  announce(cmd: string, message: string): void;
  /** The app asked to quit (⌘Q, File → Quit, tray). */
  quitApp(): void;
  /** Escape was pressed inside the app window (it also reaches the app). */
  appEscape(): void;
  /** The pointer went down inside the app window. */
  appPointerDown(): void;
}

export interface AppBridge {
  workspaces: typeof useWorkspacesStore;
  settings: typeof useSettingsStore;
  valueSearch: typeof useValueSearchStore;
  /** The assistant's store: its drawers' open flags and chat sessions. */
  assistant: typeof useAssistantStore;
  emitFromNative<T>(event: string, payload: T): void;
  hasListener(event: string): boolean;
  /** Fire an app command on its bus, as its menus and palette do (`emitCmd`). */
  command(id: BtCmdId): void;
  /** Ring the first visible match of a selector (Show me); false if absent. */
  spotlight(selector: string): Promise<boolean>;
  clearSpotlight(): void;
  /** Click the element a ring target names (`selector[|text]`); false if absent. */
  click(target: string): boolean;
  /** Scroll the first scrollable box inside `selector` to its end. */
  scrollToEnd(selector: string): void;
  /** Whether a visible element matches a ring target (`selector[|text]`). */
  has(target: string): boolean;
  /** Whether a palette, dialog or Settings is open in the app. */
  hasOverlay(): boolean;
  /** Close the palette, any dialog, and Settings (the previous Show me's). */
  dismissOverlays(): void;
  /** Drop a connection's remembered tabs (after closing a demo workspace). */
  forgetSession(connectionId: string): void;
  /**
   * Run `update` (a demo swap) as a crossfade: the app keeps showing a snapshot
   * of the current screen while `update` changes it, then dissolves into the
   * result. Falls back to a quick fade of the window content.
   */
  transition(update: () => Promise<void>): Promise<void>;
  /** Collapse or restore the left sidebar (what ⌘B toggles). */
  setSidebarCollapsed(collapsed: boolean): void;
  /**
   * Put the SQL editor's cursor just after the first `marker` and open its
   * autocomplete there (what typing would do); false if no editor is ready.
   */
  showCompletion(marker: string): boolean;
  /** Select every occurrence of `marker` in the SQL editor at once (one
   *  cursor each, what ⌥-click builds); false if no editor is ready. */
  selectAll(marker: string): boolean;
  /**
   * Type `text` into the field a ring target names (a React-controlled input
   * or textarea), caret at the end, as typing would; false if absent.
   */
  type(target: string, text: string): boolean;
  /** Press a plain key (Enter, Escape) in the field a ring target names. */
  key(target: string, key: string): boolean;
  /** Press a ⌘-shortcut inside the app, as the user would. */
  press(code: string, key: string, shift?: boolean): void;
  /**
   * Dispatch a mouse event (`dblclick`, `contextmenu`, or a ⌘-click with
   * `meta`) at the centre of the element a ring target names; false if absent.
   */
  mouse(target: string, type: "click" | "dblclick" | "contextmenu", meta?: boolean): boolean;
  /**
   * Press, move and release the primary pointer along `path` (window
   * coordinates; first point presses, last releases), one point every
   * `stepMs`, on the element a ring target names: a visible drag or, with a
   * single point, a click. Resolves false if the target is absent.
   */
  pointer(target: string, path: [number, number][], stepMs?: number): Promise<boolean>;
  /** The window rect of the element a ring target names, or null. */
  rect(target: string): { x: number; y: number; w: number; h: number } | null;
}

declare global {
  interface Window {
    /** Set once the startup screen is gone, for listeners that mount later. */
    __demoBooted?: boolean;
    __demoShell?: ShellBridge;
    __demoApp?: AppBridge;
  }
}

/** The shell, seen from inside the app iframe (or from the page itself). */
export function shell(): ShellBridge | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    return window.parent.__demoShell ?? window.__demoShell;
  } catch {
    return undefined;
  }
}

/** The app iframe's bridge, once it has mounted (seen from the shell). */
export function appBridge(): AppBridge | undefined {
  const frame = document.querySelector<HTMLIFrameElement>("iframe.demo-app-frame");
  try {
    return frame?.contentWindow?.__demoApp;
  } catch {
    return undefined;
  }
}

/** The app iframe element (for focusing it before replaying a shortcut). */
export function appFrame(): HTMLIFrameElement | null {
  return document.querySelector<HTMLIFrameElement>("iframe.demo-app-frame");
}
