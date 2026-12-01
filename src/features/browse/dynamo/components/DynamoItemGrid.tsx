// The schemaless DynamoDB item grid (M17 §17.2): attribute-union columns with
// keys first, nested maps/lists shown compactly (click any row to open the item
// editor). Ported from the prototype's `DynamoItemGrid` in `dynamo.jsx`.
//
// PERFORMANCE: a Dynamo partition can return 100+ items each with ~100
// attributes, i.e. ~10k cells. A plain <table> rendering every cell froze the
// UI (huge DOM, blank paint regions, and a full re-reconcile on every parent
// state change). So this is a div-based CSS-grid with ROW VIRTUALISATION
// (TanStack) — only the visible rows mount — mirroring the SQL DataGrid. That
// also keeps re-renders cheap (only ~20 rows reconcile), so button clicks stay
// responsive while a large result is on screen.

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { observeElementRect, useVirtualizer, type Virtualizer } from "@tanstack/react-virtual";

import { useT } from "../../../../shared/i18n/useT";
import { Icon } from "../../../../shared/ui/Icon";
import { useToast } from "../../../../shared/ui/toastContext";
import type { DynamoItem, KeySchema } from "../api";
import { attributeUnion, dynamoFmt, orderAttributes } from "../helpers";
import type { CellValue } from "../../../../shared/api/engine";
import { MaskedText } from "../../../masking/components/MaskedText";
import { MaskHeadBtn } from "../../../masking/components/MaskHeadBtn";
import { maskDoc, useMask } from "../../../masking/state";
// The shared column-resize handle styling (.dg-col-resize / body.dg-col-resizing).
import "../../shared/styles/DataGrid.css";

/**
 * Rect observer that ignores a 0×0 measurement and keeps the last real one.
 *
 * THE FLICKER THIS FIXES: the DynamoDB workspace keeps every tab mounted and
 * hides the inactive ones with `display: none`, so a hidden grid's scroll
 * element measures 0×0. The virtualizer then believes it has no viewport and
 * drops every row. Switching back re-lays-out the element, but the
 * ResizeObserver only reports the real size AFTER the next paint — so there is
 * one frame showing an empty grid before the rows return. That frame is the
 * flicker.
 *
 * Suppressing the zero keeps the last honest viewport while hidden, so the
 * window of rows is already correct when the tab comes back and nothing has to
 * be recomputed. A genuinely 0×0 grid (collapsed pane) just keeps a stale size
 * until a real one arrives, which costs nothing since it is not being painted.
 */
function observeRectIgnoringHidden<T extends Element>(
  instance: Virtualizer<T, Element>,
  cb: (rect: { width: number; height: number }) => void,
) {
  return observeElementRect(instance, (rect) => {
    if (rect.width === 0 && rect.height === 0) return;
    cb(rect);
  });
}

/** The raw, copyable text of a cell value (objects → JSON, null → empty). */
function copyText(v: unknown): string {
  if (v === null || v === undefined) return "";
  return typeof v === "object" ? JSON.stringify(v) : String(v);
}

/** Fixed row height (px) handed to the virtualizer — single-line ellipsised
 *  cells, matching the prototype's row metrics. */
const ROW_H = 30;
/** DOM rows kept beyond the viewport (smooth fast-scroll). */
const ROW_OVERSCAN = 12;

// Column-width estimate (no per-cell measuring: sample a few rows and clamp).
const CHAR_PX = 7;
const PAD_PX = 26;
const COL_MIN_PX = 90;
const COL_MAX_PX = 360;
/** Max width for a MANUALLY resized column (drag) — higher than the auto cap. */
const COL_MANUAL_MAX_PX = 1200;
/** Column overscan for the horizontal virtualizer; above the threshold the
 *  column axis is windowed too (a wide item no longer renders every attribute). */
const COL_OVERSCAN = 3;
const COL_VIRT_THRESHOLD = 30;
/** Minimum row-number gutter width (px). Grows with the digit count below so a
 *  large row number isn't clipped. */
const ROWNUM_PX = 40;
/** Per-digit width of the row number + gutter padding — used to size the gutter. */
const ROWNUM_DIGIT_PX = 7.5;
const ROWNUM_PAD_PX = 14;
const CHECK_PX = 34;
const WIDTH_SAMPLE_ROWS = 40;

interface DynamoItemGridProps {
  items: DynamoItem[];
  keySchema: KeySchema;
  /** `attr` is the clicked column, so the drawer can land on that field. */
  onOpenItem?: (item: DynamoItem, index: number, attr?: string) => void;
  /** Row index whose inspector is open — marked in the gutter and highlighted. */
  inspectingRow?: number | null;
  /** Row indices currently selected. Presence of `onToggleRow` enables the
   *  checkbox column. */
  selected?: Set<number>;
  onToggleRow?: (index: number) => void;
  onToggleAll?: () => void;
  /** Row indices holding un-committed edits — tinted until the save bar commits. */
  staged?: Set<number>;
  /** Of those, the ones that do not exist in the table yet. */
  stagedNew?: Set<number>;
}

function DynamoItemGridInner({
  items,
  keySchema,
  onOpenItem,
  selected,
  onToggleRow,
  onToggleAll,
  staged,
  stagedNew,
  inspectingRow,
}: DynamoItemGridProps) {
  const toast = useToast();
  const t = useT();
  useMask(); // re-draw when masking is switched or a column shown
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const copy = (v: unknown) =>
    void navigator.clipboard.writeText(copyText(v)).then(
      () => toast(t("dyn.grid.copied"), "ok"),
      () => toast(t("uix.copy.fail"), "err"),
    );

  // Keys first, then the remaining attributes in first-seen order. Keys are only
  // shown when actually present in the returned items — a projection that omits
  // PK/SK must not render empty key columns.
  const ordered = useMemo(
    () => orderAttributes(attributeUnion(items), keySchema),
    [items, keySchema],
  );

  const selectable = !!onToggleRow;

  // Manual column-width overrides (px) by attribute name. Session-only; a value
  // wins over the auto estimate. Cleared per column by double-clicking its
  // resize handle. `draggingCol` drives the live `--ddb-vg-col-w` CSS-var resize
  // (pure repaint, no re-render — see startColResize).
  const [colWidthOverrides, setColWidthOverrides] = useState<Record<string, number>>({});
  const [draggingCol, setDraggingCol] = useState<string | null>(null);

  // Per-column fixed px width — a manual override, else estimated from the
  // header + a sample of cell lengths. Shared by the grid tracks + the virtualizer.
  const colWidths = useMemo(
    () =>
      ordered.map((c) => {
        const override = colWidthOverrides[c];
        if (override != null) {
          return Math.round(Math.min(COL_MANUAL_MAX_PX, Math.max(COL_MIN_PX, override)));
        }
        let maxLen = c.length;
        for (let i = 0; i < items.length && i < WIDTH_SAMPLE_ROWS; i++) {
          const len = copyText(items[i]?.[c]).length;
          if (len > maxLen) maxLen = len;
        }
        return Math.round(Math.min(COL_MAX_PX, Math.max(COL_MIN_PX, maxLen * CHAR_PX + PAD_PX)));
      }),
    [ordered, items, colWidthOverrides],
  );

  // Drag a header's right-edge handle to set a manual width. While dragging, the
  // width is written to the `--ddb-vg-col-w` CSS var on the scroll container (a
  // pure repaint — no re-render / virtualizer re-measure per frame); committed to
  // state on release. Mirrors the SQL DataGrid.
  const startColResize = useCallback((e: React.MouseEvent, colName: string, startWidth: number) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const wrap = scrollRef.current;
    const startX = e.clientX;
    let finalW = startWidth;
    setDraggingCol(colName);
    wrap?.style.setProperty("--ddb-vg-col-w", startWidth + "px");
    document.body.classList.add("dg-col-resizing");
    const onMove = (me: MouseEvent) => {
      finalW = Math.min(
        COL_MANUAL_MAX_PX,
        Math.max(COL_MIN_PX, startWidth + (me.clientX - startX)),
      );
      wrap?.style.setProperty("--ddb-vg-col-w", finalW + "px");
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      document.body.classList.remove("dg-col-resizing");
      setColWidthOverrides((prev) => ({ ...prev, [colName]: finalW }));
      setDraggingCol(null);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }, []);

  // Double-click the handle → drop the override, back to the auto estimate.
  const autofitCol = useCallback((colName: string) => {
    setColWidthOverrides((prev) => {
      if (!(colName in prev)) return prev;
      const next = { ...prev };
      delete next[colName];
      return next;
    });
  }, []);

  // Row-number gutter sized to the largest row number (see the browse DataGrid).
  const rownumPx = useMemo(() => {
    const digits = Math.max(2, String(Math.max(1, items.length)).length);
    return Math.max(ROWNUM_PX, Math.ceil(digits * ROWNUM_DIGIT_PX + ROWNUM_PAD_PX));
  }, [items.length]);

  // Column (horizontal) virtualization: a wide item (100+ attributes) renders
  // only the columns in view, bracketed by pad tracks summing the off-screen
  // columns' widths so the canvas width and row tracks stay identical. Below the
  // threshold every column renders (windowing gains nothing).
  const virtualizeCols = ordered.length > COL_VIRT_THRESHOLD;
  const colVirtualizer = useVirtualizer({
    horizontal: true,
    count: ordered.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (i) => colWidths[i] ?? COL_MIN_PX,
    overscan: COL_OVERSCAN,
    observeElementRect: observeRectIgnoringHidden,
  });
  const colWidthSig = colWidths.join(",");
  useEffect(() => {
    colVirtualizer.measure();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [colWidthSig]);

  const colItems = colVirtualizer.getVirtualItems();
  let padL = 0;
  let padR = 0;
  let winIdx = ordered.map((_, i) => i);
  if (virtualizeCols && colItems.length > 0) {
    const last = colItems[colItems.length - 1]!;
    padL = colItems[0]!.start;
    padR = colVirtualizer.getTotalSize() - (last.start + last.size);
    winIdx = colItems.map((vi) => vi.index);
  }

  // Grid track template: [checkbox] + row-number gutter + [pad] + visible tracks
  // + [pad].
  const gridCols = useMemo(() => {
    const lead = (selectable ? CHECK_PX + "px " : "") + rownumPx + "px";
    // The actively-resized column reads the live `--ddb-vg-col-w` var so the drag
    // repaints via CSS alone (header + rows in lockstep).
    const tracks = winIdx
      .map((i) =>
        ordered[i] === draggingCol ? `var(--ddb-vg-col-w, ${colWidths[i]}px)` : colWidths[i] + "px",
      )
      .join(" ");
    if (!virtualizeCols) return lead + " " + tracks;
    return lead + " " + padL + "px " + tracks + " " + padR + "px";
  }, [selectable, rownumPx, colWidths, winIdx, virtualizeCols, padL, padR, ordered, draggingCol]);

  // The virtualizer's results are consumed inline in render only (never passed
  // to a memoized child), so the compiler's "cannot memoize" caution is moot.
  const rowVirtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_H,
    overscan: ROW_OVERSCAN,
    observeElementRect: observeRectIgnoringHidden,
  });

  if (!items.length) return <div className="ddb-grid-empty">{t("dyn.grid.noItems")}</div>;

  const sel = selected ?? new Set<number>();
  const allSelected = selectable && items.length > 0 && sel.size === items.length;
  const someSelected = selectable && sel.size > 0 && !allSelected;
  const totalHeight = rowVirtualizer.getTotalSize();

  return (
    <div className="ddb-vg-wrap" ref={scrollRef}>
      <div className="ddb-vg-canvas" style={{ "--ddb-vg-cols": gridCols } as React.CSSProperties}>
        {/* Sticky header row. */}
        <div className="ddb-vg-row ddb-vg-header">
          {selectable ? (
            <div className="ddb-vg-check-c">
              <input
                type="checkbox"
                className="ddb-dg-check"
                checked={allSelected}
                ref={(el) => {
                  if (el) el.indeterminate = someSelected;
                }}
                onChange={onToggleAll}
                aria-label={t("dyn.grid.selectAllAria")}
              />
            </div>
          ) : null}
          <div className="ddb-vg-rownum ddb-vg-rownum-h">#</div>
          {virtualizeCols ? <div className="ddb-vg-pad" aria-hidden /> : null}
          {winIdx.map((ci) => {
            const c = ordered[ci]!;
            return (
              <div key={c} className="ddb-vg-th" title={c}>
                {c === keySchema.pk ? (
                  <span className="ddb-key-badge pk">PK</span>
                ) : c === keySchema.sk ? (
                  <span className="ddb-key-badge sk">SK</span>
                ) : null}
                <span className="ddb-vg-colname">{c}</span>
                {/* Masking: this attribute is hidden — click to show it. */}
                <MaskHeadBtn col={c} sample={items.slice(0, 40).map((it) => it[c] as CellValue)} />
                {/* Right-edge resize handle (shared .dg-col-resize styling): drag
                    to set a manual width, double-click to auto-fit. */}
                <span
                  className={"dg-col-resize" + (draggingCol === c ? " active" : "")}
                  title={t("dyn.grid.resizeTitle")}
                  onMouseDown={(e) => startColResize(e, c, colWidths[ci]!)}
                  onDoubleClick={(e) => {
                    e.stopPropagation();
                    autofitCol(c);
                  }}
                  onClick={(e) => e.stopPropagation()}
                />
              </div>
            );
          })}
          {virtualizeCols ? <div className="ddb-vg-pad" aria-hidden /> : null}
        </div>

        {/* Virtualised body: only visible rows mount. */}
        <div style={{ height: totalHeight, position: "relative" }}>
          {rowVirtualizer.getVirtualItems().map((vr) => {
            const ri = vr.index;
            const it = items[ri];
            if (!it) return null;
            return (
              <div
                key={ri}
                className={
                  "ddb-vg-row ddb-vg-body-row" +
                  (sel.has(ri) ? " selected" : "") +
                  (inspectingRow === ri ? " inspecting" : "") +
                  (stagedNew?.has(ri) ? " staged-new" : staged?.has(ri) ? " staged" : "")
                }
                style={{
                  position: "absolute",
                  top: 0,
                  left: 0,
                  height: vr.size,
                  transform: `translateY(${vr.start}px)`,
                }}
                onClick={() => onOpenItem?.(it, ri)}
                role={onOpenItem ? "button" : undefined}
              >
                {selectable ? (
                  <div className="ddb-vg-check-c" onClick={(e) => e.stopPropagation()}>
                    <input
                      type="checkbox"
                      className="ddb-dg-check"
                      checked={sel.has(ri)}
                      onChange={() => onToggleRow?.(ri)}
                      aria-label={t("dyn.grid.selectRowAria", { n: ri + 1 })}
                    />
                  </div>
                ) : null}
                {/* Two layers, like the SQL grid's gutter: the row number, which
                    the CSS swaps on row-hover for the accent reader pill, and the
                    pill itself. A staged row shows ✱ in place of its number. */}
                <div
                  className={"ddb-vg-rownum" + (inspectingRow === ri ? " inspecting" : "")}
                  title={onOpenItem ? t("dyn.grid.inspectTitle") : undefined}
                >
                  {onOpenItem ? (
                    <>
                      <span className="ddb-vg-rownum-n">
                        {staged?.has(ri) || stagedNew?.has(ri) ? "✱" : ri + 1}
                      </span>
                      <span className="ddb-vg-rownum-eye">
                        <Icon name="chrome_reader_mode" size={13} />
                      </span>
                    </>
                  ) : (
                    ri + 1
                  )}
                </div>
                {virtualizeCols ? <div className="ddb-vg-pad" aria-hidden /> : null}
                {winIdx.map((ci) => {
                  const c = ordered[ci]!;
                  const real = it[c];
                  // Masking: draw the display copy (a sensitive attribute, or
                  // the sensitive parts of a map); copy still takes the real one.
                  const m = maskDoc(real, c);
                  if (m.masked && typeof m.value === "string") {
                    return (
                      <div
                        key={c}
                        className="ddb-vg-cell"
                        onClick={(e) => {
                          if (!onOpenItem) return;
                          e.stopPropagation();
                          onOpenItem(it, ri, c);
                        }}
                      >
                        <MaskedText text={m.value} />
                      </div>
                    );
                  }
                  const v = m.value;
                  const disp = dynamoFmt(v);
                  const isObj = typeof v === "object" && v !== null;
                  return (
                    <div
                      key={c}
                      className="ddb-vg-cell"
                      title={isObj ? JSON.stringify(v) : ""}
                      // Clicking a cell opens the drawer ON THAT ATTRIBUTE. The
                      // row's own handler stays as the fallback for the gutter
                      // and any dead space, so this one stops propagating rather
                      // than letting both run.
                      onClick={(e) => {
                        if (!onOpenItem) return;
                        e.stopPropagation();
                        onOpenItem(it, ri, c);
                      }}
                    >
                      {disp === null ? (
                        <span className="ddb-cell-null">—</span>
                      ) : isObj ? (
                        <span className="ddb-json-chip">
                          <Icon name="data_object" size={10} /> {disp}
                        </span>
                      ) : typeof v === "number" ? (
                        <span className="ddb-cell-num">{disp}</span>
                      ) : typeof v === "boolean" ? (
                        <span className={v ? "ddb-cell-true" : "ddb-cell-false"}>{disp}</span>
                      ) : (
                        <span className="ddb-cell-text">{disp}</span>
                      )}
                      {/* Hover copy — copies the raw value (off the row-open click). */}
                      <button
                        type="button"
                        className="ddb-cell-copy"
                        title={t("dyn.copyValue")}
                        aria-label={t("dyn.copyValueAria", { name: c })}
                        onClick={(e) => {
                          e.stopPropagation();
                          copy(real);
                        }}
                      >
                        <Icon name="content_copy" size={12} />
                      </button>
                    </div>
                  );
                })}
                {virtualizeCols ? <div className="ddb-vg-pad" aria-hidden /> : null}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

/**
 * Memoised, and the reason matters: this workspace keeps EVERY tab mounted (only
 * hidden with `display: none`) so switching tabs preserves their state. Without
 * memo, one tab switch re-rendered every mounted grid — each up to ~100 items ×
 * ~100 attributes — including the ones nobody can see. With two tabs on the same
 * table that was double the reconciliation per switch, which is what showed as
 * flicker.
 *
 * The SQL shell solves the same class of problem differently (mount only the
 * active tab, keyed by id — `WorkspaceContent`), which cannot be copied here: a
 * remount would re-run the scan on every tab switch, and a DynamoDB scan is
 * billed. Memoising keeps the tabs mounted and their pages paid for once.
 *
 * Every prop the table tab passes is already a stable identity (`items` /
 * `staged` / `stagedNew` come from one `useMemo`, the callbacks from
 * `useCallback`), so the default shallow compare is enough.
 */
export const DynamoItemGrid = memo(DynamoItemGridInner);
