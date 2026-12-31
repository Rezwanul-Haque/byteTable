// The New connection engine picker: two rows of five tiles, and further
// engines on further pages, so the form keeps its height however many engines
// there are. Pages are a horizontal scroller with one snap point each, so the
// arrows, the arrow keys, a swipe and a trackpad scroll all move it, and the
// dots and family label follow the scroll position.
//
// The picker is as tall as the page showing: two rows of tiles, or one on a
// last page with five or fewer.
//
// It always shows the chosen engine's page: on open, and whenever the engine
// changes from outside (editing a connection, Import URL). Moving between pages
// never changes the choice.

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";

import { useT } from "../../../shared/i18n/useT";
import { engineLabel } from "../../../shared/ui/engineMeta";
import { EngineMark } from "../../../shared/ui/EngineMark";
import { Icon } from "../../../shared/ui/Icon";
import type { BadgeEngine } from "../../../shared/types";
import { ENGINE_FAMILY, familiesOn, pageOf, pagesOf } from "../enginePages";
import "./EnginePager.css";

/** The app's own Reduce Motion setting, or the system's. */
const calm = () =>
  document.body.classList.contains("bt-reduce-motion") ||
  window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;

export function EnginePager({
  engines,
  engine,
  onPick,
}: {
  /** `csv` is not a connection but a file to open: its tile is an action. */
  engines: readonly { engine: BadgeEngine; label: string }[];
  engine: BadgeEngine;
  onPick: (engine: BadgeEngine) => void;
}) {
  const t = useT();
  const track = useRef<HTMLDivElement | null>(null);
  const label = useMemo(() => new Map(engines.map((e) => [e.engine, e.label])), [engines]);
  const nameOf = (e: BadgeEngine) =>
    e === "csv" ? "CSV · " + t("dfile.openDataFile") : engineLabel(e);
  // The form's own order, split into pages.
  const pages = useMemo(() => pagesOf(engines.map((e) => e.engine)), [engines]);
  const home = pageOf(pages, engine);
  const [page, setPage] = useState(home);
  const many = pages.length > 1;

  /** -1 in a right-to-left layout, where scrollLeft runs from 0 downwards. */
  const dir = () => (track.current && getComputedStyle(track.current).direction === "rtl" ? -1 : 1);

  /** One page's scroll distance: its width plus the gap between pages. */
  const step = (el: HTMLElement) =>
    el.clientWidth + (parseFloat(getComputedStyle(el).columnGap) || 0);

  const go = (n: number, jump = false) => {
    const el = track.current;
    if (!el) return;
    const to = Math.max(0, Math.min(pages.length - 1, n));
    el.scrollTo({
      left: dir() * to * step(el),
      behavior: jump || calm() ? "auto" : "smooth",
    });
  };

  // Open on the chosen engine's page, and follow the engine when it changes
  // from outside. A click on a tile changes the engine to one already on
  // screen, so this is then a no-op. The scroll event that follows sets `page`.
  useLayoutEffect(() => {
    go(pageOf(pages, engine), true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine, pages]);

  // The track is as tall as the page showing, so a last page with one row of
  // tiles doesn't hold the form down with an empty second row.
  useLayoutEffect(() => {
    const el = track.current;
    const shown = el?.children[page] as HTMLElement | undefined;
    if (el && shown) el.style.height = shown.offsetHeight + "px";
  }, [page, pages]);

  const onScroll = () => {
    const el = track.current;
    if (el?.clientWidth) setPage(Math.round(Math.abs(el.scrollLeft) / step(el)));
  };

  // When the picker's width changes after it has scrolled (the modal gains a
  // scrollbar, the window is resized), the old offset no longer starts a page:
  // put the page showing back in place, without animation.
  const pageNow = useRef(page);
  useLayoutEffect(() => {
    pageNow.current = page;
  }, [page]);
  useEffect(() => {
    const el = track.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let width = el.clientWidth;
    const ro = new ResizeObserver(() => {
      if (el.clientWidth === width) return; // a height change of our own
      width = el.clientWidth;
      el.scrollTo({ left: dir() * pageNow.current * step(el), behavior: "auto" });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Left and right arrows page while focus is in the picker; focus moves to
  // the new page's first tile, so it never sits on a tile that is off screen.
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!many || (e.key !== "ArrowRight" && e.key !== "ArrowLeft")) return;
    const step = (e.key === "ArrowRight" ? 1 : -1) * dir();
    const to = page + step;
    if (to < 0 || to >= pages.length) return;
    e.preventDefault();
    go(to);
    const first = track.current?.children[to]?.querySelector<HTMLButtonElement>("button");
    first?.focus({ preventScroll: true });
  };

  const families = familiesOn(pages[page] ?? [], ENGINE_FAMILY)
    .map((f) => t(`conn.engine.family.${f}`))
    .join(" · ");

  return (
    <>
      <div className="eng-pg-head">
        <span className="form-section-label">{t("conn.engine")}</span>
        {many ? (
          <>
            <span className="eng-pg-fams" title={families}>
              {families}
            </span>
            <button
              type="button"
              className="eng-pg-arrow"
              onClick={() => go(page - 1)}
              disabled={page === 0}
              aria-label={t("conn.engine.prev")}
              title={t("conn.engine.prev")}
            >
              <Icon name="chevron_left" size={16} />
            </button>
            <span className="eng-pg-dots" aria-hidden="true">
              {pages.map((_, i) => (
                <i key={i} className={i === page ? "on" : ""} />
              ))}
            </span>
            <button
              type="button"
              className="eng-pg-arrow"
              onClick={() => go(page + 1)}
              disabled={page === pages.length - 1}
              aria-label={t("conn.engine.next")}
              title={t("conn.engine.next")}
            >
              <Icon name="chevron_right" size={16} />
            </button>
          </>
        ) : null}
      </div>
      <div
        className="eng-pg-track"
        ref={track}
        onScroll={onScroll}
        onKeyDown={onKeyDown}
        role="group"
        aria-label={
          many
            ? t("conn.engine.pageAria", { page: page + 1, pages: pages.length })
            : t("conn.engineAria")
        }
      >
        {pages.map((keys, i) => (
          <div key={i} className="engine-picker eng-pg-page" aria-hidden={i !== page}>
            {keys.map((e) => (
              <button
                key={e}
                type="button"
                aria-pressed={e === "csv" ? undefined : engine === e}
                aria-haspopup={e === "csv" ? "dialog" : undefined}
                className={"engine-choice" + (engine === e ? " active" : "")}
                // Tiles on a page that isn't showing are skipped by Tab.
                tabIndex={i === page ? 0 : -1}
                // A tile has room for one short word; the full name is here.
                title={nameOf(e)}
                aria-label={nameOf(e)}
                onClick={() => onPick(e)}
              >
                {/* The largest the mark is used anywhere — this is where the
                    engine is being CHOSEN, so it is the one place the logo has
                    to carry on its own, with the label only confirming it. */}
                <EngineMark engine={e} size={34} />
                <span>{label.get(e) ?? e}</span>
              </button>
            ))}
          </div>
        ))}
      </div>
    </>
  );
}
