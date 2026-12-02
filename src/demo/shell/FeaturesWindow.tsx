// The desktop's Features drawer: every ByteTable feature, grouped like a
// compact System Settings, with search. It slides in from the left edge over
// the app window (dock button, or the left screen edge when not maximized). Items the demo can run carry a
// "Show me" button that drives the real app next door (recipes.ts); the rest
// are tagged as desktop features so the list stays complete and honest.

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import { featureHtml, windowGroups, type FeatureItem } from "../features/catalog";
import { RECIPES, runShowMe } from "../features/recipes";
import {
  closeFeatures,
  getFeaturesWindow,
  getLastShown,
  markShown,
  subscribeFeaturesWindow,
  subscribeLastShown,
} from "../featuresWindow";
import { LINKS } from "../links";
import { startTour } from "../tour";
import { openDownload } from "../downloadDialog";
import "./FeaturesWindow.css";

// v1's group order (Connect first), runnable items first within each group.
const GROUPS = windowGroups();
const TOTAL = GROUPS.reduce((n, g) => n + g.items.length, 0);
/** How long a peeked drawer waits after the pointer leaves before closing. */
const PEEK_LINGER_MS = 300;

export function FeaturesWindow() {
  const win = useSyncExternalStore(subscribeFeaturesWindow, getFeaturesWindow);
  const open = win.mode !== "closed";
  const leaveTimer = useRef<number | undefined>(undefined);

  // Esc puts the drawer away (keys typed inside the app iframe stay there).
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => event.key === "Escape" && closeFeatures();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  // A peek closes when the pointer leaves; coming back in time keeps it open.
  const onLeave = () => {
    if (getFeaturesWindow().mode !== "peek") return;
    leaveTimer.current = window.setTimeout(() => {
      if (getFeaturesWindow().mode === "peek") closeFeatures();
    }, PEEK_LINGER_MS);
  };
  const onEnter = () => window.clearTimeout(leaveTimer.current);
  const [groupId, setGroupId] = useState(GROUPS[0]!.id);
  const [query, setQuery] = useState("");
  const [running, setRunning] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const lastShown = useSyncExternalStore(subscribeLastShown, getLastShown);
  const listRef = useRef<HTMLDivElement | null>(null);

  // Reopening after a Show me: go back to that feature's group and bring its
  // (marked) row into view, so the visitor picks up where they left off.
  const [seenOpen, setSeenOpen] = useState(open);
  if (seenOpen !== open) {
    setSeenOpen(open);
    const g =
      open && lastShown ? GROUPS.find((x) => x.items.some((i) => i.text === lastShown)) : null;
    if (g) {
      setGroupId(g.id);
      setQuery("");
    }
  }
  useEffect(() => {
    if (!open) return;
    const id = requestAnimationFrame(() =>
      listRef.current?.querySelector(".fw-item.is-last")?.scrollIntoView({ block: "nearest" }),
    );
    return () => cancelAnimationFrame(id);
  }, [open, groupId]);

  const group = GROUPS.find((g) => g.id === groupId) ?? GROUPS[0]!;
  const q = query.trim().toLowerCase();
  const matches = useMemo(
    () =>
      q
        ? GROUPS.flatMap((g) =>
            g.items.filter((i) => i.text.toLowerCase().includes(q)).map((item) => ({ g, item })),
          )
        : [],
    [q],
  );

  const show = async (item: FeatureItem, key: string) => {
    const id = item.demo;
    if (!id || !RECIPES[id]) return;
    setRunning(key);
    setFailed(null);
    markShown(item.text);
    try {
      await runShowMe(id);
      // Done: get out of the way so the result in the app is visible.
      closeFeatures();
    } catch {
      setFailed(key);
    } finally {
      setRunning(null);
    }
  };

  const row = (item: FeatureItem, key: string, label?: string) => (
    <li
      key={key}
      className={"fw-item" + (item.text === lastShown ? " is-last" : "")}
      data-demo={item.demo}
    >
      <div className="fw-item-text">
        {label && <span className="fw-item-group">{label}</span>}
        <span dangerouslySetInnerHTML={{ __html: featureHtml(item.text) }} />
        {item.text === lastShown && running !== key ? (
          <span className="fw-item-last">
            <span className="msym" aria-hidden>
              history
            </span>
            Last shown
          </span>
        ) : null}
        {failed === key && <span className="fw-item-error">Couldn't open that, try again.</span>}
      </div>
      {item.demo && RECIPES[item.demo] ? (
        <button
          type="button"
          className={"fw-show" + (running === key ? " is-opening" : "")}
          disabled={running !== null}
          onClick={() => void show(item, key)}
        >
          <span className="msym" aria-hidden>
            {running === key ? "progress_activity" : "play_arrow"}
          </span>
          {running === key ? "Opening" : "Show me"}
        </button>
      ) : (
        <span className="fw-tag" title="Try it in the desktop app">
          Desktop
        </span>
      )}
    </li>
  );

  return (
    <section
      className={"fw" + (open ? " is-open" : "")}
      aria-label="ByteTable features"
      aria-hidden={!open}
      inert={!open}
      onPointerEnter={onEnter}
      onPointerLeave={onLeave}
    >
      <header className="fw-titlebar">
        <h2 className="fw-title">Features</h2>
        <button
          type="button"
          className="fw-play"
          title="Play all: each feature in turn"
          onClick={() => startTour()}
        >
          <span className="msym" aria-hidden>
            play_circle
          </span>
          Play all
        </button>
        <button
          type="button"
          className="fw-close"
          aria-label="Close Features"
          title="Close (Esc)"
          onClick={closeFeatures}
        >
          <span className="msym" aria-hidden>
            close
          </span>
        </button>
      </header>

      <div className="fw-search">
        <span className="msym" aria-hidden>
          search
        </span>
        <input
          type="search"
          value={query}
          placeholder={`Search ${TOTAL} features`}
          aria-label="Search features"
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>

      <div className="fw-body">
        <nav className="fw-rail" aria-label="Feature groups">
          {GROUPS.map((g) => (
            <button
              type="button"
              key={g.id}
              className={"fw-rail-item" + (!q && g.id === group.id ? " is-active" : "")}
              aria-current={!q && g.id === group.id}
              onClick={() => {
                setQuery("");
                setGroupId(g.id);
              }}
            >
              <span className="fw-rail-icon" style={{ background: g.tint }}>
                <span className="msym" aria-hidden>
                  {g.icon}
                </span>
              </span>
              <span className="fw-rail-label">{g.title}</span>
            </button>
          ))}
        </nav>

        <div className="fw-pane" ref={listRef}>
          {q ? (
            <>
              <h3 className="fw-pane-title">
                {matches.length} {matches.length === 1 ? "match" : "matches"}
              </h3>
              {matches.length > 0 ? (
                <ul className="fw-list">
                  {matches.map(({ g, item }, i) => row(item, `${g.id}-${i}-${item.text}`, g.title))}
                </ul>
              ) : (
                <p className="fw-empty">
                  Not there yet?{" "}
                  <a href={`${LINKS.repo}/issues`} target="_blank" rel="noopener">
                    Ask for it
                  </a>
                  : the roadmap is public.
                </p>
              )}
            </>
          ) : (
            <>
              <h3 className="fw-pane-title">{group.title}</h3>
              <ul className="fw-list">
                {group.items.map((item, i) => row(item, `${group.id}-${i}`))}
              </ul>
            </>
          )}
        </div>
      </div>

      <footer className="fw-foot">
        <span>
          {TOTAL} features, all free in every build.{" "}
          <span className="fw-foot-hint">▶ runs it in the app.</span>
        </span>
        <button type="button" onClick={() => openDownload()}>
          Download
        </button>
      </footer>
    </section>
  );
}
