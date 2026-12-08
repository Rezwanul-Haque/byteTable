// The desktop dock: ByteTable (restores the window) plus outbound links.

import { useSyncExternalStore } from "react";

import { getFeaturesWindow, subscribeFeaturesWindow, toggleFeatures } from "../featuresWindow";
import { getWindowState, setWindowState, subscribeWindowState } from "../windowState";
import { LINKS } from "../links";
import { openDownload } from "../downloadDialog";
import { openSponsor } from "../sponsorDialog";
import { getTour, subscribeTour } from "../tour";
import { CoffeeIcon } from "./CoffeeIcon";
import "./Dock.css";

export function Dock() {
  const win = useSyncExternalStore(subscribeWindowState, getWindowState);
  const running = win.booted;
  // A zoomed window fills the desktop, so the dock auto-hides like macOS and
  // returns when the pointer reaches the bottom edge (Dock.css).
  const autoHide = win.mode === "open" && win.zoomed;
  // A running tour takes the dock's place for its caption bar (TourBar).
  const touring = useSyncExternalStore(subscribeTour, getTour).status !== "idle";
  const features = useSyncExternalStore(subscribeFeaturesWindow, getFeaturesWindow);

  return (
    <>
      {autoHide && !touring && <div className="demo-dock-zone" aria-hidden />}
      <nav
        className={"demo-dock" + (touring ? " is-tour-hidden" : autoHide ? " is-autohide" : "")}
        aria-label="Dock"
        inert={touring}
      >
        <button
          type="button"
          className="demo-dock-item"
          aria-label="ByteTable"
          data-label="ByteTable"
          onClick={() => setWindowState({ mode: "open" })}
        >
          <img src={LINKS.icon} alt="" />
          {running && <span className="demo-dock-dot" aria-hidden />}
        </button>
        <button
          type="button"
          className="demo-dock-item tone-violet"
          aria-label="Features"
          data-label="Features"
          aria-expanded={features.mode !== "closed"}
          onClick={toggleFeatures}
        >
          {/* Same cue as the menu bar's Features button: ripples until the
              drawer has been opened once, by any route. */}
          {!features.everOpened && <span className="demo-dock-ripple" aria-hidden />}
          <span className="msym" aria-hidden>
            checklist
          </span>
          {features.mode !== "closed" && <span className="demo-dock-dot" aria-hidden />}
        </button>
        <span className="demo-dock-sep" aria-hidden />
        <button
          type="button"
          className="demo-dock-item tone-blue"
          aria-label="Download ByteTable"
          data-label="Download ByteTable"
          onClick={() => openDownload()}
        >
          <span className="msym" aria-hidden>
            download
          </span>
        </button>
        <DockLink href={LINKS.repo} label="GitHub" glyph="code" tone="dark" />
        <button
          type="button"
          className="demo-dock-item tone-coffee demo-coffee-host"
          aria-label="Support ByteTable"
          data-label="Support ByteTable"
          onClick={openSponsor}
        >
          <CoffeeIcon size={28} />
        </button>
      </nav>
    </>
  );
}

function DockLink(props: { href: string; label: string; glyph: string; tone: string }) {
  return (
    <a
      className={`demo-dock-item tone-${props.tone}`}
      href={props.href}
      target="_blank"
      rel="noopener"
      aria-label={props.label}
      data-label={props.label}
    >
      <span className="msym" aria-hidden>
        {props.glyph}
      </span>
    </a>
  );
}
