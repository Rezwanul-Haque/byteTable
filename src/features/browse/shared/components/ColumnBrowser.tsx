// Folders side by side, one column per level, with a panel after the last one.
// Used where names form a tree by their slashes: MinIO objects, Consul keys.
// The caller brings the rows; this file has the scrolling and the arrow keys.

import { useVirtualizer } from "@tanstack/react-virtual";
import { useEffect, useRef, type KeyboardEvent, type ReactNode } from "react";

import { Icon } from "../../../../shared/ui/Icon";
import "./ColumnBrowser.css";

const ITEM = 31;

export interface ColumnRow {
  icon: ReactNode;
  name: string;
  /** Small text at the end of the row. */
  meta?: ReactNode;
  title: string;
  /** Opens another column, so it ends in an arrow. */
  folder?: boolean;
  /** Its folder is the next column, or it is the open item. */
  on?: boolean;
  gone?: boolean;
  open: () => void;
}

/** One folder's rows. Only those in view are drawn. */
export function ColumnList({
  label,
  title,
  total,
  count,
  row,
  current,
  onLast,
  children,
}: {
  label: string;
  title: string;
  /** How many there are, as shown in the heading. */
  total: string;
  count: number;
  row: (index: number) => ColumnRow;
  /** The row to keep in view when it changes. */
  current?: number;
  /** The last row in view, for a list that is read in pages. */
  onLast?: (index: number) => void;
  /** Shown under the rows: empty, or an error. */
  children?: ReactNode;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  // The compiler leaves this component unmemoized, which is what the virtualizer
  // needs. What it returns is used in this render only, never by a memoized child.
  // eslint-disable-next-line react-hooks/incompatible-library
  const virtual = useVirtualizer({
    count,
    getScrollElement: () => scroller.current,
    estimateSize: () => ITEM,
    overscan: 10,
    // The heading stays on top of the rows.
    scrollPaddingStart: 36,
  });
  const items = virtual.getVirtualItems();
  const last = items[items.length - 1]?.index ?? 0;
  useEffect(() => onLast?.(last), [onLast, last]);
  useEffect(() => {
    if (current !== undefined && current >= 0) virtual.scrollToIndex(current);
  }, [virtual, current]);

  // Rows outside the view are not in the page, so moving to one scrolls first.
  const onKey = (e: KeyboardEvent) => {
    const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
    const at = Number((e.target as HTMLElement).dataset.at ?? NaN);
    if (!step || Number.isNaN(at)) return;
    e.preventDefault();
    const to = Math.min(count - 1, Math.max(0, at + step));
    virtual.scrollToIndex(to);
    requestAnimationFrame(() =>
      scroller.current?.querySelector<HTMLElement>('[data-at="' + to + '"]')?.focus(),
    );
  };
  return (
    <div className="colb-col" role="group" aria-label={label} ref={scroller} onKeyDown={onKey}>
      <div className="colb-h">
        <span>{title}</span>
        <em>{total}</em>
      </div>
      <div className="colb-rows" style={{ height: virtual.getTotalSize() }}>
        {items.map((v) => {
          const r = row(v.index);
          return (
            <button
              key={v.key}
              type="button"
              data-at={v.index}
              style={{ transform: "translateY(" + v.start + "px)" }}
              className={
                "colb-i" +
                (r.on ? " on" : "") +
                (r.on && !r.folder ? " sel" : "") +
                (r.gone ? " gone" : "")
              }
              aria-current={r.on ? "true" : undefined}
              onClick={r.open}
              title={r.title}
            >
              {r.icon}
              <span>{r.name}</span>
              {r.meta === undefined ? null : <em>{r.meta}</em>}
              {r.folder ? <Icon name="chevron_right" size={14} /> : null}
            </button>
          );
        })}
      </div>
      {children ? <div className="colb-none">{children}</div> : null}
    </div>
  );
}

/** Move focus to a column's current item, or its first. */
function focusColumn(column: HTMLElement | undefined) {
  (
    column?.querySelector<HTMLElement>(".colb-i.on") ??
    column?.querySelector<HTMLElement>(".colb-i")
  )?.focus();
}

/** The row of columns, then the panel. With no columns the panel has it all. */
export function ColumnBrowser({
  at,
  columns,
  side,
}: {
  /** What is open. A new value brings the newest column into view. */
  at: string;
  columns: ReactNode;
  side: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.scrollLeft = ref.current.scrollWidth;
  }, [at]);
  // And through a resize, unless the user has scrolled back to an earlier one.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let atEnd = true;
    const onScroll = () => {
      atEnd = el.scrollLeft + el.clientWidth >= el.scrollWidth - 8;
    };
    const ro = new ResizeObserver(() => {
      if (atEnd) el.scrollLeft = el.scrollWidth;
    });
    ro.observe(el);
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      ro.disconnect();
      el.removeEventListener("scroll", onScroll);
    };
  }, []);

  const onKey = (e: KeyboardEvent) => {
    const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    const all = Array.from(ref.current?.querySelectorAll<HTMLElement>(".colb-col") ?? []);
    const from = all.findIndex((c) => c.contains(e.target as Node));
    if (from < 0) return;
    e.preventDefault();
    focusColumn(all[from + step]);
  };
  return (
    <div className="colb" ref={ref} onKeyDown={onKey}>
      {columns}
      <div className="colb-side">{side}</div>
    </div>
  );
}
