// The desktop's menu bar: app menus on the left, a live clock on the right.

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { siGithub } from "simple-icons";

import { LINKS } from "../links";
import { openDownload } from "../downloadDialog";
import { resetDemo } from "../reset";
import { formatStars, initialStars, refreshStars } from "../stars";
import { getFeaturesWindow, subscribeFeaturesWindow, toggleFeatures } from "../featuresWindow";
import { EnginesMenu } from "./EnginesMenu";
import { TrayMenu } from "./TrayMenu";
import "./MenuBar.css";

interface Item {
  label: string;
  hint?: string;
  run: () => void;
}

type Menu = { title: string; items: (Item | "sep")[] };

const open = (url: string) => () => window.open(url, "_blank", "noopener");

// Only the demo's own menu: the app inside the window already has its full
// File / Edit / View / Query / Help bar, so repeating those here would be noise.
const MENUS: Menu[] = [
  {
    title: "ByteTable",
    items: [
      { label: "About this demo", run: open(LINKS.repo) },
      "sep",
      { label: "Download ByteTable", run: () => openDownload() },
      { label: "Reset demo", run: resetDemo },
      "sep",
      // The classic, scrolling landing page (which keeps itself for the visit
      // instead of forwarding a wide screen back here). On a phone the demo
      // runs in a frame (#demo-stage in demo.html), so leave from the top page.
      { label: "Classic page", run: () => (window.top ?? window).location.assign("../?classic") },
    ],
  },
];

function useClock(): string {
  const format = () =>
    new Date().toLocaleString(undefined, {
      weekday: "short",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
  const [now, setNow] = useState(format);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(format()), 15_000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

const TRAY = "tray";
const ENGINES = "engines";

/** Toggles the Features drawer, like the dock icon (works maximized too). */
function FeaturesButton() {
  const { mode, everOpened } = useSyncExternalStore(subscribeFeaturesWindow, getFeaturesWindow);
  const open = mode !== "closed";
  // Ripples to draw the first click, and stops for good once the drawer has
  // been opened any way at all (this button, the dock, the screen edge).
  const beckon = !everOpened;
  return (
    <button
      type="button"
      className={
        "demo-menu-title demo-menubar-features" +
        (open ? " is-open" : "") +
        (beckon ? " is-beckoning" : "")
      }
      aria-expanded={open}
      onClick={toggleFeatures}
    >
      <span className="msym" aria-hidden>
        checklist
      </span>
      Features
    </button>
  );
}

/** GitHub mark + star count, linking to the repo. Hidden until a count is known. */
function GithubStars() {
  const [count, setCount] = useState(initialStars);
  useEffect(() => {
    let alive = true;
    void refreshStars().then((next) => alive && next !== null && setCount(next));
    return () => {
      alive = false;
    };
  }, []);
  if (count === null) return null;
  return (
    <a
      className="demo-menubar-stars"
      href={LINKS.repo}
      target="_blank"
      rel="noopener"
      aria-label={`ByteTable on GitHub: ${count.toLocaleString("en")} stars`}
      title={`${count.toLocaleString("en")} stars on GitHub. Star it if it helps you!`}
    >
      <svg viewBox="0 0 24 24" aria-hidden>
        <path d={siGithub.path} />
      </svg>
      <span className="demo-menubar-star" aria-hidden>
        ★
      </span>
      {formatStars(count)}
    </a>
  );
}

export function MenuBar({ appActive, appRunning }: { appActive: boolean; appRunning: boolean }) {
  const [openMenu, setOpenMenu] = useState<string | null>(null);
  const ref = useRef<HTMLElement>(null);
  const clock = useClock();

  useEffect(() => {
    if (!openMenu) return;
    const close = (event: PointerEvent) => {
      // A click in the app window arrives as a synthetic event on `window`
      // (not a Node): that's "outside" too.
      const target = event.target;
      if (!(target instanceof Node) || !ref.current?.contains(target)) setOpenMenu(null);
    };
    const esc = (event: KeyboardEvent) => event.key === "Escape" && setOpenMenu(null);
    window.addEventListener("pointerdown", close);
    window.addEventListener("keydown", esc);
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("keydown", esc);
    };
  }, [openMenu]);

  return (
    <nav className="demo-menubar" ref={ref} aria-label="Menu bar">
      {/* The camera housing of a notched MacBook display — decoration only. */}
      <div className="demo-notch" aria-hidden />
      <svg className="demo-menubar-logo" viewBox="0 0 24 24" aria-hidden>
        <rect x="3" y="4" width="8.5" height="4" rx="1.6" fill="#2dd4a7" />
        <rect x="13.5" y="4" width="7.5" height="4" rx="1.6" fill="#2dd4a7" opacity="0.5" />
        <rect x="3" y="10" width="18" height="4" rx="1.6" fill="#f2f4f7" opacity="0.8" />
        <rect x="3" y="16" width="11" height="4" rx="1.6" fill="#f2f4f7" opacity="0.55" />
        <rect x="16.5" y="16" width="4.5" height="4" rx="1.2" fill="#2dd4a7" />
      </svg>
      {MENUS.map((menu, i) => (
        <div key={menu.title} className="demo-menu">
          <button
            type="button"
            className={
              "demo-menu-title" +
              (i === 0 && appActive ? " is-app" : "") +
              (openMenu === menu.title ? " is-open" : "")
            }
            aria-expanded={openMenu === menu.title}
            onClick={() => setOpenMenu(openMenu === menu.title ? null : menu.title)}
            onPointerEnter={() => openMenu && setOpenMenu(menu.title)}
          >
            {menu.title}
          </button>
          {openMenu === menu.title && (
            <ul className="demo-menu-list" role="menu">
              {menu.items.map((item, j) =>
                item === "sep" ? (
                  <li key={`sep-${j}`} className="demo-menu-sep" role="separator" />
                ) : (
                  <li key={item.label} role="none">
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setOpenMenu(null);
                        item.run();
                      }}
                    >
                      <span>{item.label}</span>
                      {item.hint && <kbd>{item.hint}</kbd>}
                    </button>
                  </li>
                ),
              )}
            </ul>
          )}
        </div>
      ))}
      <FeaturesButton />
      <span className="demo-menubar-spacer" />
      <EnginesMenu
        open={openMenu === ENGINES}
        onToggle={() => setOpenMenu(openMenu === ENGINES ? null : ENGINES)}
        onHover={() => openMenu && setOpenMenu(ENGINES)}
        onClose={() => setOpenMenu(null)}
      />
      <GithubStars />
      <button type="button" className="demo-menubar-cta" onClick={() => openDownload()}>
        Download
      </button>
      {appRunning && (
        <TrayMenu
          open={openMenu === TRAY}
          onToggle={() => setOpenMenu(openMenu === TRAY ? null : TRAY)}
          onHover={() => openMenu && setOpenMenu(TRAY)}
          onClose={() => setOpenMenu(null)}
        />
      )}
      <time className="demo-menubar-clock">{clock}</time>
    </nav>
  );
}
