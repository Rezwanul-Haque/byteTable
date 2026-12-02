// Caption bar for the auto-play tour: which feature is showing, how far along,
// and controls. Floats above the dock; only rendered while a tour is active.

import { useEffect, useSyncExternalStore } from "react";

import { featureHtml } from "../features/catalog";
import {
  DWELL_MS,
  getTour,
  pauseTour,
  resumeTour,
  stepTour,
  stopTour,
  subscribeTour,
} from "../tour";
import "./TourBar.css";

export function TourBar() {
  const tour = useSyncExternalStore(subscribeTour, getTour);
  const active = tour.status !== "idle";

  // Esc ends the tour (keys typed inside the app stay with the app).
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && stopTour();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active]);

  if (!active) return null;
  const step = tour.steps[tour.index]!;
  const total = tour.steps.length;
  const playing = tour.status === "playing";

  return (
    <div className="tour" role="region" aria-label="Feature tour" aria-live="polite">
      <div className="tour-text">
        <span className="tour-meta">
          {step.group} · {tour.index + 1} / {total}
        </span>
        <span
          className="tour-caption"
          title={step.text.replace(/`/g, "")}
          dangerouslySetInnerHTML={{ __html: featureHtml(step.text) }}
        />
      </div>
      <div className="tour-controls">
        <button
          type="button"
          aria-label="Previous feature"
          disabled={tour.index === 0}
          onClick={() => stepTour(-1)}
        >
          <span className="msym" aria-hidden>
            skip_previous
          </span>
        </button>
        <button
          type="button"
          className="tour-play"
          aria-label={playing ? "Pause tour" : "Resume tour"}
          onClick={playing ? pauseTour : resumeTour}
        >
          <span className="msym" aria-hidden>
            {playing ? "pause" : "play_arrow"}
          </span>
        </button>
        <button
          type="button"
          aria-label="Next feature"
          disabled={tour.index === total - 1}
          onClick={() => stepTour(1)}
        >
          <span className="msym" aria-hidden>
            skip_next
          </span>
        </button>
        <button type="button" aria-label="Stop tour" title="Stop (Esc)" onClick={stopTour}>
          <span className="msym" aria-hidden>
            close
          </span>
        </button>
      </div>
      {/* The bar fills over each feature's dwell while playing; restarts per step. */}
      <span
        key={`${tour.index}-${tour.status}-${tour.busy}`}
        className={"tour-progress" + (playing && !tour.busy ? " is-running" : "")}
        style={{ animationDuration: `${DWELL_MS}ms` }}
        aria-hidden
      />
    </div>
  );
}
