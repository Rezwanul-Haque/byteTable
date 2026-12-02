// The live demo page's shell: the fake desktop (menu bar, dock, windows). The
// real app is not loaded here — it runs in the ByteTable window's iframe
// (demo-app.html → appMain.tsx) and reaches this page through `__demoShell`.

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import "@fontsource/ibm-plex-sans/400.css";
import "@fontsource/ibm-plex-sans/500.css";
import "@fontsource/ibm-plex-sans/600.css";
import "@fontsource/jetbrains-mono/400.css";
import "material-symbols/rounded.css";

import { UNAVAILABLE_EVENT } from "./bridge";
import { closeFeatures } from "./featuresWindow";
import { pauseTour, stopTour } from "./tour";
import { quitApp } from "./reset";
import { Desktop } from "./shell/Desktop";
import { setTrayState } from "./trayState";
import { getWindowState, setWindowState, subscribeWindowState } from "./windowState";

export function mountDemo(): void {
  window.__demoShell = {
    getWindowState,
    setWindowState,
    subscribeWindowState,
    setTrayState,
    quitApp,
    announce: (cmd, message) =>
      window.dispatchEvent(new CustomEvent(UNAVAILABLE_EVENT, { detail: { cmd, message } })),
    appEscape: () => stopTour(),
    appPointerDown: () => {
      // Working in the app puts the Features drawer away, and the visitor
      // taking over pauses a running tour.
      closeFeatures();
      pauseTour();
      // Lets open menu-bar menus close, as a click anywhere else would.
      window.dispatchEvent(new PointerEvent("pointerdown"));
    },
  };

  const host = document.getElementById("demo-root");
  if (!host) throw new Error("#demo-root missing");
  document.documentElement.classList.add("demo-live");
  document.documentElement.classList.remove("demo-loading");
  createRoot(host).render(
    <StrictMode>
      <Desktop />
    </StrictMode>,
  );
}
