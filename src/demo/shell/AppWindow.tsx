// The window the real renderer runs in: an iframe of demo-app.html, so the
// app's viewport is exactly this window (vh/vw, media queries, innerWidth and
// fixed popovers all measure the window, as in the desktop webview).
// ByteTable's own title bar reserves a gap for the macOS traffic lights (the
// OS draws them on desktop); the shell draws them into that gap.

import { useSyncExternalStore } from "react";

import { getWindowState, setWindowState, subscribeWindowState } from "../windowState";
import "./AppWindow.css";

export function AppWindow() {
  const win = useSyncExternalStore(subscribeWindowState, getWindowState);

  return (
    <section
      className={`demo-window is-${win.mode}` + (win.zoomed ? " is-zoomed" : "")}
      aria-label="ByteTable window"
      aria-hidden={win.mode !== "open"}
    >
      <div className="demo-lights">
        <button
          type="button"
          className="demo-light close"
          aria-label="Close window"
          onClick={() => setWindowState({ mode: "closed" })}
        />
        <button
          type="button"
          className="demo-light min"
          aria-label="Minimize window"
          onClick={() => setWindowState({ mode: "minimized" })}
        />
        <button
          type="button"
          className="demo-light zoom"
          aria-label={win.zoomed ? "Restore window" : "Zoom window"}
          onClick={() => setWindowState({ zoomed: !win.zoomed })}
        />
      </div>
      {/* Created on first open, then kept (closing hides it, like the desktop
          app's tray), so the app's state survives close/minimize. */}
      {win.booted && (
        <iframe
          className={"demo-window-content demo-app-frame" + (win.switching ? " is-switching" : "")}
          src="./demo-app.html"
          title="ByteTable"
        />
      )}
    </section>
  );
}
