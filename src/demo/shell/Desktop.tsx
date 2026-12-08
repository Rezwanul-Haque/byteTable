// The demo's fake macOS desktop: wallpaper, menu bar, dock, notifications and
// the one window that hosts the real ByteTable renderer.

import { useEffect, useState, useSyncExternalStore } from "react";

import { BOOTED_EVENT } from "../bridge";
import { takeQuitFlag } from "../reset";
import { getWindowState, setWindowState, subscribeWindowState } from "../windowState";
import { getFeaturesWindow, openFeatures, subscribeFeaturesWindow } from "../featuresWindow";
import { AppWindow } from "./AppWindow";
import { DesktopIcons } from "./DesktopIcons";
import { Dock } from "./Dock";
import { DownloadDialog } from "./DownloadDialog";
import { SponsorDialog } from "./SponsorDialog";
import { TourBar } from "./TourBar";
import { FeaturesWindow } from "./FeaturesWindow";
import { MenuBar } from "./MenuBar";
import { Notifications } from "./Notifications";
import "./base.css";
import "./Desktop.css";

/** After the startup screen fades: a beat of empty desktop, then the app opens. */
const LAUNCH_MS = 600;

export function Desktop() {
  const win = useSyncExternalStore(subscribeWindowState, getWindowState);
  const features = useSyncExternalStore(subscribeFeaturesWindow, getFeaturesWindow);
  const [quit] = useState(takeQuitFlag);
  // The left screen edge opens the Features drawer — but only while the
  // window leaves room beside it; maximized, the dock button is the way in.
  const edgeReveal = !win.zoomed && features.mode === "closed";

  // "Launch" the app once the startup screen has faded, like a login item —
  // unless the visitor just quit it, in which case the dock relaunches it.
  useEffect(() => {
    if (quit) return;
    let timer: number | undefined;
    const launch = () => {
      timer = window.setTimeout(() => {
        // The feature list stays shut so the app is the first impression; the
        // menu bar's Features button ripples until the visitor opens it.
        setWindowState({ mode: "open" });
      }, LAUNCH_MS);
    };
    if (window.__demoBooted) launch();
    else window.addEventListener(BOOTED_EVENT, launch, { once: true });
    return () => {
      window.removeEventListener(BOOTED_EVENT, launch);
      window.clearTimeout(timer);
    };
  }, [quit]);

  return (
    <div className="demo-desktop" data-window={win.mode}>
      <div className="demo-wallpaper" aria-hidden />
      <DesktopIcons />
      <MenuBar appActive={win.mode === "open"} appRunning={win.booted} />
      <AppWindow />
      {edgeReveal && (
        <div className="demo-fw-zone" aria-hidden onPointerEnter={() => openFeatures("peek")} />
      )}
      <FeaturesWindow />
      {win.mode !== "open" && (win.booted || quit) && (
        <DesktopHint mode={win.booted ? win.mode : "quit"} />
      )}
      <TourBar />
      <Notifications />
      <Dock />
      <DownloadDialog />
      <SponsorDialog />
    </div>
  );
}

const HINTS = {
  quit: ["ByteTable isn't running.", "Click its icon in the dock to open it."],
  closed: ["ByteTable is still running.", "Click its icon in the dock to bring the window back."],
  minimized: ["ByteTable is in the dock.", "Click its icon in the dock to bring the window back."],
} as const;

function DesktopHint({ mode }: { mode: keyof typeof HINTS }) {
  const [title, body] = HINTS[mode];
  return (
    <div className="demo-hint" aria-live="polite">
      <p className="demo-hint-title">{title}</p>
      <p className="demo-hint-body">{body}</p>
    </div>
  );
}
