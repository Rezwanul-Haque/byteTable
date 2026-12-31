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
//
// The search button swaps the family label for a text field that filters the
// tiles as you type. Filtering never changes the choice either: a click or
// Enter (the first match) does, and closes the search.

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";

import { useT } from "../../../shared/i18n/useT";
import { engineLabel } from "../../../shared/ui/engineMeta";
import { EngineMark } from "../../../shared/ui/EngineMark";
import { Icon } from "../../../shared/ui/Icon";
import type { BadgeEngine } from "../../../shared/types";
import { ENGINE_FAMILY, familiesOn, pageOf, pagesOf, searchEngines } from "../enginePages";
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
  /** What the search field holds; null while the search is closed. */
  const [query, setQuery] = useState<string | null>(null);
  const searching = query !== null;
  const searchInput = useRef<HTMLInputElement | null>(null);
  const searchBtn = useRef<HTMLButtonElement | null>(null);
  // The form's own order, filtered by the search, split into pages.
  const pages = useMemo(
    () =>
      pagesOf(
        searchEngines(
          engines.map((e) => e.engine),
          query ?? "",
          (e) => [
            label.get(e) ?? e,
            e === "csv" ? t("dfile.openDataFile") : engineLabel(e),
            t(`conn.engine.family.${ENGINE_FAMILY[e]}`),
          ],
        ),
      ),
    [engines, label, query, t],
  );
  const home = pageOf(pages, engine);
  const [scrolledTo, setPage] = useState(home);
  // A search can leave fewer pages than the one last scrolled to.
  const page = Math.max(0, Math.min(scrolledTo, pages.length - 1));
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
  // Search results start at their first page, wherever the chosen engine is.
  useLayoutEffect(() => {
    go(query?.trim() ? 0 : pageOf(pages, engine), true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine, pages]);

  // The track is as tall as the page showing, so a last page with one row of
  // tiles doesn't hold the form down with an empty second row. During a search
  // it only grows: the dialog is centered, so shrinking with the results would
  // move the search field while it is being typed in.
  useLayoutEffect(() => {
    const el = track.current;
    const shown = el?.children[page] as HTMLElement | undefined;
    if (!el || !shown) return;
    const held = searching ? parseFloat(el.style.height) || 0 : 0;
    el.style.height = Math.max(held, shown.offsetHeight) + "px";
  }, [page, pages, searching]);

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

  // Opening the search focuses its field. Closing it removes the field, so
  // focus goes to the tile just picked, or back to the search button.
  const picked = useRef<BadgeEngine | null>(null);
  const wasSearching = useRef(false);
  useLayoutEffect(() => {
    if (searching === wasSearching.current) return;
    wasSearching.current = searching;
    if (searching) {
      searchInput.current?.focus();
      return;
    }
    const tile = picked.current
      ? track.current?.querySelector<HTMLElement>(`[data-engine="${picked.current}"]`)
      : null;
    picked.current = null;
    (tile ?? searchBtn.current)?.focus({ preventScroll: true });
  }, [searching]);

  const pick = (e: BadgeEngine) => {
    if (searching) {
      picked.current = e;
      setQuery(null);
    }
    onPick(e);
  };

  const onSearchKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    // Enter and Esc belong to the input method while it is composing.
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Enter") {
      e.preventDefault();
      const first = pages[0]?.[0];
      if (first && query?.trim()) pick(first);
    }
  };

  // Esc anywhere in the picker closes the search first. The Modal listens on
  // window, so stopping the event here keeps the dialog open.
  const onEscape = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!searching || e.key !== "Escape" || e.nativeEvent.isComposing) return;
    e.preventDefault();
    e.stopPropagation();
    setQuery(null);
  };

  const families = familiesOn(pages[page] ?? [], ENGINE_FAMILY)
    .map((f) => t(`conn.engine.family.${f}`))
    .join(" · ");

  return (
    <>
      <div className="eng-pg-head" onKeyDown={onEscape}>
        <span className="form-section-label">{t("conn.engine")}</span>
        {searching ? (
          <div className="eng-pg-search">
            <Icon name="search" size={14} />
            <input
              ref={searchInput}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={onSearchKeyDown}
              placeholder={t("conn.engine.searchPlaceholder")}
              aria-label={t("conn.engine.search")}
              spellCheck={false}
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
            />
            <button
              type="button"
              onClick={() => setQuery(null)}
              aria-label={t("conn.engine.searchClose")}
              title={t("conn.engine.searchClose")}
            >
              <Icon name="close" size={14} />
            </button>
          </div>
        ) : (
          <>
            <span className="eng-pg-fams" title={families}>
              {many ? families : null}
            </span>
            <button
              type="button"
              ref={searchBtn}
              className="eng-pg-arrow"
              onClick={() => setQuery("")}
              aria-label={t("conn.engine.search")}
              title={t("conn.engine.search")}
            >
              <Icon name="search" size={16} />
            </button>
          </>
        )}
        {many ? (
          <>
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
        onKeyDown={(e) => {
          onEscape(e);
          onKeyDown(e);
        }}
        role="group"
        aria-label={
          many
            ? t("conn.engine.pageAria", { page: page + 1, pages: pages.length })
            : t("conn.engineAria")
        }
      >
        {pages.length === 0 ? (
          <div className="eng-pg-page eng-pg-none" role="status">
            {t("conn.engine.searchNone", { query: query?.trim() ?? "" })}
          </div>
        ) : null}
        {pages.map((keys, i) => (
          <div key={i} className="engine-picker eng-pg-page" aria-hidden={i !== page}>
            {keys.map((e) => (
              <button
                key={e}
                type="button"
                data-engine={e}
                aria-pressed={e === "csv" ? undefined : engine === e}
                aria-haspopup={e === "csv" ? "dialog" : undefined}
                className={"engine-choice" + (engine === e ? " active" : "")}
                // Tiles on a page that isn't showing are skipped by Tab.
                tabIndex={i === page ? 0 : -1}
                // A tile has room for one short word; the full name is here.
                title={nameOf(e)}
                aria-label={nameOf(e)}
                onClick={() => pick(e)}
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
