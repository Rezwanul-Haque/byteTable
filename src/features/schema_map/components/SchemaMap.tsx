// SchemaMap — the interactive ER schema-map diagram (M9 §3.8). Renders the
// `map` tab body: a toolbar + a pan/zoomable SVG canvas of table cards joined
// by FK edges, with draggable cards (live edge re-route), auto-layout, and
// position/zoom persistence per (connectionId, schema).
//
// ============================ ARCHITECTURE ============================
// SVG-NATIVE RENDERING (deliberate divergence from the prototype).
// --------------------------------------------------------------------
// The prototype (schemamap.jsx) draws cards as absolutely-positioned HTML
// <div>s over an SVG edge layer. We instead render the ENTIRE diagram as one
// <svg>: cards are <g> groups of <rect> + <text> rows, edges are <path>s, all
// inside a single pan/zoom transform group `<g transform="translate scale">`.
//
// WHY: Task 3 must export the diagram to PNG/SVG. A pure-SVG tree serialises
// to a standalone .svg and rasterises to PNG cleanly. HTML-in-SVG via
// <foreignObject> taints the canvas (cross-origin/security) and breaks
// canvas.toDataURL PNG export in most engines. Building SVG-native now means
// Task 3's export is "serialise this <svg>" rather than a rewrite. We match
// the prototype's VISUAL (geometry/colours/fonts from §3.8 + ByteTable.html)
// using the same tokens, only the rendering substrate differs.
//
// STRUCTURE:
//   - pan/zoom: a `<g transform="translate(panX,panY) scale(zoom)">` wraps all
//     content inside a fixed, viewport-sized SVG — the brainstorm board's model
//     (shared/ui/canvasView + useWheelNavigation): wheel/two-finger scroll and
//     dragging empty canvas pan, ⌘/Ctrl-wheel or pinch zooms around the cursor.
//     Zooming changes one transform; the SVG never resizes or scrolls. The dot-grid is a CSS background on the
//     wrapper behind the <svg> (cheap, and excluded from export by design —
//     Task 3 paints its own grid into the export if wanted).
//   - cards: pure geometry from diagram.ts; positions live in `positions`
//     state. Dragging a card header mutates only that card's position (a
//     transform-level update, no re-layout) → edges re-route live because
//     they are recomputed from `positions` on each render (memoised).
//   - edges: built from FK metadata in diagram.ts with a STABLE id scheme
//     (`child.cols->refTable`) that Task 3's EdgeWaypoint keys on.
//
// TASK 3 SEAMS (do not build here — leave clean):
//   - Export button: marked spot in the toolbar (commented).
//   - Movable edge waypoints: edges carry a stable id; edgeGeometry() in
//     diagram.ts documents where a {dx,dy} midpoint control point slots in.
//     `layout.edges` is round-tripped untouched on save so Task 3's waypoints
//     survive this task's position saves.
//
// PERSISTENCE: on mount, `useSchemaMapStore.load(connectionId, schema)`. If
// saved positions exist, use them (restores drags across restarts); else
// auto-layout. Saves are debounced and fire on drag END, never per mousemove,
// to avoid IPC spam. Zoom is persisted too. connectionId = workspace.saved.id.

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import type { TableMeta } from "../../../shared/api/engine";
import { appErrorMessage } from "../../../shared/api/error";
import { useT } from "../../../shared/i18n/useT";
import { highlightSql } from "../../browse/shared/highlightSql";
import { Btn } from "../../../shared/ui/Btn";
import { BTLogo } from "../../../shared/ui/BTLogo";
import { Icon } from "../../../shared/ui/Icon";
import { IconBtn } from "../../../shared/ui/IconBtn";
import { Minimap, type MinimapItem } from "../../../shared/ui/Minimap";
import { useWheelNavigation } from "../../../shared/hooks/useWheelNavigation";
import {
  centreOn,
  clampZoom,
  fitView,
  visibleWorld,
  zoomAt,
  zoomKeyStep,
  type CanvasView,
} from "../../../shared/ui/canvasView";
import { ENV_COLOR } from "../../../shared/ui/envColors";
import { useToast } from "../../../shared/ui/toastContext";
import { useIntrospectionStore } from "../../introspection/state";
import { useWorkspacesStore } from "../../workspaces/state";
import type { Workspace } from "../../workspaces/types";
import {
  diagramExport,
  type CardinalityKind,
  type EdgeCardinality,
  type EdgeWaypoint,
  type GroupLink,
  type NodePosition,
  type TableGroup,
} from "../api";
import { useSchemaMapStore } from "../state";
import {
  autoLayout,
  buildEdges,
  cardHeight,
  cardModel,
  CARD_PAD_T,
  CARD_W,
  contentBounds,
  placeNewCards,
  crowFoot,
  HEAD_H,
  ROW_H,
  type CardModel,
  type EdgeModel,
  type Occupied,
  type Waypoint,
} from "../diagram";
import {
  createGroup,
  groupBoxes,
  GROUP_COLORS,
  rectAroundCards,
  resizeRect,
  relayoutWithGroups,
  scopeToGroup,
  GROUP_HEAD_H,
  GROUP_PAD_TOP,
  type GroupBox,
  type GroupRect,
  type ResizeHandle,
} from "../groups";
import {
  bendGroupLink,
  buildGroupLinks,
  createGroupLink,
  flipGroupLink,
  hasBentGroupLinks,
  labelGroupLink,
  linkGeometry,
  pruneGroupLinks,
  removeGroupLink,
  sameEnd,
  straightenGroupLink,
  straightenGroupLinks,
  type GroupLinkModel,
  type LinkEnd,
} from "../groupLinks";
import { ICON_KEY, ICON_LINK, ICON_OPEN, ICON_TABLE, type IconPath } from "../icons";
import { buildExportSvg, embeddedFontFaceCss, exportTimestamp, readExportColors } from "../export";
import { isDestructive } from "../editModel";
import { useSchemaEditor } from "../hooks/useSchemaEditor";
import { SchemaCommitModal } from "./SchemaCommitModal";
import { SchemaEditCanvas } from "./SchemaEditCanvas";
import "./SchemaMap.css";

/** Engines whose schema map is editable (staged DDL). Mongo/Dynamo/Redis ship
 *  read-only maps; the edit toggle is gated to relational engines only. */
const EDITABLE_ENGINES = new Set(["sqlite", "mysql", "postgres"]);

// Lazily import the dialog plugin so plain-browser dev (no Tauri) doesn't crash
// at module load; the dynamic import rejects there and we show an info toast.
async function saveDialog(defaultName: string, ext: string, label: string) {
  const { save } = await import("@tauri-apps/plugin-dialog");
  return save({ defaultPath: defaultName, filters: [{ name: label, extensions: [ext] }] });
}

// Zoom matches the brainstorm board's: same range, same button factor, same
// wheel rate, same fit ceiling.
const ZOOM_MIN = 0.25;
const ZOOM_MAX = 2.5;
/** One toolbar click or ⌘± press. */
const ZOOM_FACTOR = 1.2;
const ZOOM_LIMITS = { min: ZOOM_MIN, max: ZOOM_MAX };
/** How long the view must be still before card shadows come back. */
const VIEW_SETTLE_MS = 150;
/** Fit never zooms IN past this — a three-table schema filling the window at
 *  250% reads as a mistake, not a fit. */
const FIT_ZOOM_MAX = 1.4;
/** Breathing room left around the diagram when fitting it to the window. */
const FIT_PAD = 28;
/** Debounce (ms) for persisting positions after a drag settles. */
const SAVE_DEBOUNCE = 400;

// Read-mode card resize bounds (widen-only): the default CARD_W is the floor,
// so resizing only grows a card to fit long names, never shrinks it below the
// default. MAX caps how wide a single card can get.
const MIN_CARD_W = CARD_W;
const MAX_CARD_W = 720;
const clampCardW = (w: number): number => Math.min(MAX_CARD_W, Math.max(MIN_CARD_W, w));

type Positions = Record<string, { x: number; y: number }>;
/** User-resized card widths by table (read-mode). Absent = default CARD_W. */
type Widths = Record<string, number>;

/** Spread a read-mode layout apart for edit mode, where cards are 340px wide
 *  (vs 224px) and show every column, so the read spacing would overlap. */
const SPREAD_X = 1.5;
const SPREAD_Y = 1.4;
function spreadPositions(p: Positions): Positions {
  const np: Positions = {};
  for (const [k, v] of Object.entries(p)) np[k] = { x: v.x * SPREAD_X, y: v.y * SPREAD_Y };
  return np;
}

/** Re-anchor a layout's bounding box to `margin` from the origin. Read-mode
 *  positions can sit anywhere (panned/dragged/saved), and edit mode opens on a
 *  view at 0,0 — so without this, spread cards land off-screen and the user has
 *  to hit Reset View. Keeps the arrangement, just shifts it into view. */
const EDIT_MARGIN = 48;
function anchorToOrigin(p: Positions): Positions {
  const vals = Object.values(p);
  if (vals.length === 0) return p;
  const minX = Math.min(...vals.map((v) => v.x));
  const minY = Math.min(...vals.map((v) => v.y));
  const np: Positions = {};
  for (const [k, v] of Object.entries(p))
    np[k] = { x: v.x - minX + EDIT_MARGIN, y: v.y - minY + EDIT_MARGIN };
  return np;
}

/** A drag in progress — a card/selection/group move, an edge bend, a marquee
 *  select, or a canvas pan. */
type Drag =
  | {
      /** Moves one card or a whole multi-selection — the same operation over a
       *  set of tables. */
      kind: "move";
      tables: string[];
      startX: number;
      startY: number;
      /** Pre-drag positions of the moving tables (the delta applies to these). */
      orig: Positions;
      /** Top-left-most of `orig`, so the delta can be clamped once for the whole
       *  set instead of per card (which would distort their arrangement). */
      minX: number;
      minY: number;
    }
  | {
      /** Move a group's frame, carrying the cards that were inside it. */
      kind: "group-move";
      id: string;
      startX: number;
      startY: number;
      origRect: GroupRect;
      /** The frame's members at grab time, with their pre-drag positions. */
      orig: Positions;
    }
  | {
      /** Drag one of a frame's corners/edges. */
      kind: "group-resize";
      id: string;
      handle: ResizeHandle;
      startX: number;
      startY: number;
      origRect: GroupRect;
    }
  | { kind: "resize"; table: string; startX: number; origW: number }
  | {
      kind: "marquee";
      /** Anchor corner in world coords. */
      wx: number;
      wy: number;
      /** Add to the existing selection rather than replacing it. */
      additive: boolean;
    }
  | {
      kind: "edge";
      id: string;
      startX: number;
      startY: number;
      origDx: number;
      origDy: number;
      moved: boolean;
    }
  | {
      /** Bend a group-to-group arrow (same relative-offset drag as an FK edge). */
      kind: "glink";
      id: string;
      startX: number;
      startY: number;
      origDx: number;
      origDy: number;
      moved: boolean;
    }
  | {
      /** Canvas drag = move the view's translation (the SVG fills the viewport,
       *  so nothing can slide outside it). */
      kind: "pan";
      startX: number;
      startY: number;
      origX: number;
      origY: number;
    };

/** Width of a frame's grab band — the strip along each edge (and the square at
 *  each corner) that starts a resize instead of falling through to the canvas.
 *  In screen pixels: the component divides by the zoom so the band stays as easy
 *  to hit when the diagram is zoomed out as when it is zoomed in. */
const HANDLE = 12;

export function SchemaMap({ workspace, schema }: { workspace: Workspace; schema: string }) {
  const { handleId } = workspace;
  const connectionId = workspace.saved.id;

  const toast = useToast();
  const t = useT();
  const loadTables = useIntrospectionStore((s) => s.loadTables);
  const loadTableMeta = useIntrospectionStore((s) => s.loadTableMeta);
  const openTableTab = useWorkspacesStore((s) => s.openTableTab);
  const loadLayout = useSchemaMapStore((s) => s.load);
  const saveLayout = useSchemaMapStore((s) => s.save);

  // --- table metas for the whole schema -------------------------------
  // The map needs every table's columns + FKs. There is no bulk meta command,
  // so we load per table in parallel (the map opens once per schema and the
  // introspection cache de-dupes / warms the sidebar+grid too).
  const [metas, setMetas] = useState<Record<string, TableMeta> | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      setLoading(true);
      setLoadError(null);
      setMetas(null);
      const list = await loadTables(handleId, schema);
      if (cancelled) return;
      if (!list) {
        const key = `${handleId}\u0000${schema}`;
        const err = useIntrospectionStore.getState().errors[key];
        setLoadError(err ?? t("smap.err.tables"));
        setLoading(false);
        return;
      }
      const results = await Promise.all(
        list.map(async (t) => [t.name, await loadTableMeta(handleId, schema, t.name)] as const),
      );
      if (cancelled) return;
      const map: Record<string, TableMeta> = {};
      let firstError: string | null = null;
      for (const [name, meta] of results) {
        if (meta) map[name] = meta;
        else if (!firstError) firstError = t("smap.err.meta", { name });
      }
      // A table with no resolvable meta is dropped from the map rather than
      // failing the whole diagram; only a total wipe-out surfaces an error.
      if (Object.keys(map).length === 0 && list.length > 0) {
        setLoadError(firstError ?? t("smap.err.metadata"));
        setLoading(false);
        return;
      }
      setMetas(map);
      setLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [handleId, schema, loadTables, loadTableMeta, reloadKey, t]);

  const tables = useMemo(() => (metas ? Object.keys(metas) : []), [metas]);

  // --- positions + zoom (with saved-layout restore) -------------------
  const [positions, setPositions] = useState<Positions | null>(null);
  // User-resized read-mode card widths by table (empty = all default width).
  const [widths, setWidths] = useState<Widths>({});
  // The view, as on the brainstorm board: world point (wx, wy) is drawn at
  // viewport pixel (x + wx·k, y + wy·k). Not part of the saved layout except
  // `k`, which persists as the layout's zoom.
  const [view, setView] = useState<CanvasView>({ x: 0, y: 0, k: 1 });
  const zoom = view.k;
  const pan = { x: view.x, y: view.y };
  // Movable-edge waypoints: a {dx,dy} offset per edge id, applied to the live
  // midpoint so a bend follows the connected cards. Empty = all edges straight.
  const [waypoints, setWaypoints] = useState<Record<string, Waypoint>>({});
  // Manual cardinality overrides per edge id (empty = all auto-derived). Wins
  // over the schema-derived crow's-foot ends. Persisted with the layout.
  const [overrides, setOverrides] = useState<Record<string, CardinalityKind>>({});
  // The currently selected edge id (highlighted + shows its bend handle), or
  // null. Clicking empty canvas deselects.
  const [selectedEdge, setSelectedEdge] = useState<string | null>(null);
  // The edge the pointer is currently over. Drives the hover glow AND raises
  // that edge to the top of the paint order, so an overlapping neighbour can't
  // occlude the highlighted portion of the curve.
  const [hoveredEdge, setHoveredEdge] = useState<string | null>(null);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [exporting, setExporting] = useState(false);

  // --- table groups (named frames) -------------------------------------
  // A group IS its rectangle: it stores a frame, and whichever cards sit inside
  // that frame are its members (see groups.ts). Move or resize the frame, or
  // drag a card in or out, and membership follows with nothing to keep in sync.
  const [groups, setGroups] = useState<TableGroup[]>([]);
  /** Tables picked for grouping (shift/⌘-click a card, or shift-drag a marquee). */
  const [selected, setSelected] = useState<string[]>([]);
  /** The group whose title is being edited inline, or null. */
  const [renamingGroup, setRenamingGroup] = useState<string | null>(null);
  /** Live marquee rectangle in world coords while shift-dragging the canvas. */
  const [marquee, setMarquee] = useState<{ x: number; y: number; w: number; h: number } | null>(
    null,
  );
  /** Export scope: a group id, or null for the whole diagram. */
  const [exportScope, setExportScope] = useState<string | null>(null);
  /** The clicked frame, if any: shows its handles and takes the Delete key. */
  const [selectedGroup, setSelectedGroup] = useState<string | null>(null);
  /** Latched picking mode (the toolbar's select button): clicking or sweeping
   *  picks tables without holding shift. */
  const [selectMode, setSelectMode] = useState(false);

  // --- map arrows (annotations between frames and cards) ----------------
  // Drawn between two things on the canvas — a group frame or a single table
  // card — and keyed by identity, so they re-route as either end moves (see
  // groupLinks.ts). Nothing in the schema implies them: they are the user's own
  // notes about how the pieces relate.
  const [groupLinks, setGroupLinks] = useState<GroupLink[]>([]);
  /** Arrow-drawing mode (the toolbar's connect button). */
  const [linkMode, setLinkMode] = useState(false);
  /** The frame or card the pending arrow starts from, once picked. */
  const [linkFrom, setLinkFrom] = useState<LinkEnd | null>(null);
  /** Pointer position in world coords while the pending arrow follows it. */
  const [linkCursor, setLinkCursor] = useState<{ x: number; y: number } | null>(null);
  /** The clicked arrow: shows its bend handle and takes the Delete key. */
  const [selectedLink, setSelectedLink] = useState<string | null>(null);

  // --- edit mode (visual schema designer) -----------------------------
  const [editing, setEditing] = useState(false);
  const [reviewOpen, setReviewOpen] = useState(false);
  // Drag-to-reorder state for the pending-migration list (index being dragged /
  // index currently hovered as the drop target).
  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const [dragOverIdx, setDragOverIdx] = useState<number | null>(null);
  const [commitOpen, setCommitOpen] = useState(false);
  // The visual designer stages DDL and commits it as a migration, so a
  // read-only workspace never enters edit mode — the map stays a map. Same
  // gate as an engine that has no designer support at all.
  const editable = EDITABLE_ENGINES.has(workspace.saved.engine) && !workspace.readOnly;
  // Edit mode keeps its OWN positions, seeded (spread apart so the wider 340px
  // cards don't overlap) from the read-mode layout when editing starts and
  // discarded on exit. The read-mode `positions` are never touched, so leaving
  // edit mode restores the exact arrangement with no un-spread arithmetic.
  const [editPositions, setEditPositions] = useState<Positions | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  // World-space top-left for a newly added table — just inside the visible
  // area's top-left, so the card lands in view.
  const newTablePos = useCallback(() => {
    const r = visibleWorld(view, 0, 0);
    return { x: r.x + 40 / view.k, y: r.y + 40 / view.k };
  }, [view]);

  const onCommitted = useCallback(() => {
    // Drop back to read mode and re-introspect: the map then reflects the
    // committed schema as live truth (read-mode positions were never touched).
    setCommitOpen(false);
    setReviewOpen(false);
    setEditing(false);
    setEditPositions(null);
    setReloadKey((k) => k + 1);
  }, []);

  const editor = useSchemaEditor({
    workspace,
    schemaName: schema,
    metas,
    // Table add/rename/drop mutate the edit-mode positions, never the read ones.
    setPositions: setEditPositions,
    newTablePos,
    onCommitted,
    toast,
  });

  const toggleEditing = () => {
    if (editing) {
      if (editor.pending.length) {
        toast(t("smap.err.pending"), "err");
        return;
      }
      setEditing(false);
      setEditPositions(null);
    } else {
      // Seed edit positions from the read-mode layout, spread apart for the
      // wider cards and re-anchored to the origin so they land in view. Reset
      // the view so entering edit mode starts there without a Reset View.
      setEditPositions(positions ? anchorToOrigin(spreadPositions(positions)) : {});
      setView({ x: 0, y: 0, k: 1 });
      setEditing(true);
    }
  };

  // Reorder the pending list by pointer drag from a row's grip. Native HTML5
  // drag/drop is unreliable in Tauri's webview, so this mirrors the card-drag
  // approach (window mousemove/mouseup), hit-testing rows by their `data-idx`.
  const startPendingDrag = (e: React.MouseEvent, from: number) => {
    if (e.button !== 0) return;
    e.preventDefault();
    setDragIdx(from);
    setDragOverIdx(from);
    let over = from;
    const onMove = (me: MouseEvent) => {
      const el = document.elementFromPoint(me.clientX, me.clientY);
      const row = el && "closest" in el ? (el as Element).closest(".pending-sql-row") : null;
      const idx = row?.getAttribute("data-idx");
      if (idx != null) {
        over = Number(idx);
        setDragOverIdx(over);
      }
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      if (over !== from) editor.reorder(from, over);
      setDragIdx(null);
      setDragOverIdx(null);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  // Resolve positions once metas are in: saved layout wins, else auto-layout.
  useEffect(() => {
    if (!metas) return;
    let cancelled = false;
    void (async () => {
      const layout = await loadLayout(connectionId, schema);
      if (cancelled) return;
      if (layout && layout.positions.length > 0) {
        const saved: Positions = {};
        const savedWidths: Widths = {};
        for (const p of layout.positions) {
          saved[p.table] = { x: p.x, y: p.y };
          // A saved width only applies to tables still present; clamp defends
          // against a stale/out-of-range value in the JSON.
          if (typeof p.w === "number" && metas[p.table]) savedWidths[p.table] = clampCardW(p.w);
        }
        // Merge: saved positions win. Tables the layout has never seen (the
        // schema gained some since the last save) are packed into free space
        // below the whole arrangement — NOT at their auto-layout coordinates,
        // which are computed for the schema from scratch and would drop the new
        // cards on top of wherever the user dragged the existing ones.
        const live = Object.keys(metas);
        const merged: Positions = {};
        for (const t of live) if (saved[t]) merged[t] = saved[t];
        const fresh = live.filter((t) => !merged[t]);
        if (fresh.length > 0) {
          const occupied: Occupied[] = live
            .filter((t) => merged[t])
            .map((t) => {
              const p = merged[t] as { x: number; y: number };
              const meta = metas[t] as TableMeta;
              return {
                x: p.x,
                y: p.y,
                w: savedWidths[t] ?? CARD_W,
                h: cardHeight(meta),
              };
            });
          // Group frames count as occupied too, so new tables land clear of
          // them rather than silently joining a group they were never in.
          for (const g of layout.groups ?? []) if (g.rect) occupied.push(g.rect);
          Object.assign(merged, placeNewCards(fresh, metas, occupied, savedWidths));
        }
        setPositions(merged);
        setWidths(savedWidths);
        const wp: Record<string, Waypoint> = {};
        for (const e of layout.edges ?? []) wp[e.id] = { dx: e.dx, dy: e.dy };
        setWaypoints(wp);
        const ov: Record<string, CardinalityKind> = {};
        for (const c of layout.cardinalities ?? []) ov[c.id] = c.kind;
        setOverrides(ov);
        const savedGroups = layout.groups ?? [];
        setGroups(savedGroups);
        // An arrow whose group is gone has nothing to point at — drop it here
        // rather than carrying a dangling endpoint around all session.
        setGroupLinks(
          pruneGroupLinks(
            layout.groupLinks ?? [],
            savedGroups.map((g) => g.id),
          ),
        );
        if (typeof layout.zoom === "number") {
          const k = clampZoom(layout.zoom, ZOOM_LIMITS);
          setView((v) => ({ ...v, k }));
        }
      } else {
        setPositions(autoLayout(Object.keys(metas), metas));
        setWidths({});
        setWaypoints({});
        setOverrides({});
        setGroups([]);
        setGroupLinks([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [metas, connectionId, schema, loadLayout]);

  // --- persistence (debounced, on drag END) ---------------------------
  // A ref mirrors the live waypoints so any debounced save (whether triggered
  // by a card/zoom change or a waypoint drag) writes the current bends — one
  // mapLayoutSave carries positions + edges + zoom together.
  const waypointsRef = useRef(waypoints);
  waypointsRef.current = waypoints;
  const overridesRef = useRef(overrides);
  overridesRef.current = overrides;
  // Mirror the live widths so any debounced save writes the current sizes,
  // whichever drag (card move / resize / edge bend / zoom) triggered it.
  const widthsRef = useRef(widths);
  widthsRef.current = widths;
  // Same for groups: a card drag inside a group must save the group list too.
  const groupsRef = useRef(groups);
  groupsRef.current = groups;
  // …and for the arrows between them, so any debounced save writes the current
  // set whichever gesture triggered it.
  const groupLinksRef = useRef(groupLinks);
  groupLinksRef.current = groupLinks;
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const persist = useCallback(
    (pos: Positions, z: number) => {
      if (saveTimer.current) clearTimeout(saveTimer.current);
      saveTimer.current = setTimeout(() => {
        const positionsArr: NodePosition[] = Object.entries(pos).map(([table, p]) => ({
          table,
          x: p.x,
          y: p.y,
          // Only widened cards carry `w`; a default-width card omits it (undefined
          // is dropped by JSON.stringify), keeping the saved layout lean.
          w: widthsRef.current[table],
        }));
        const edgesArr: EdgeWaypoint[] = Object.entries(waypointsRef.current).map(([id, w]) => ({
          id,
          dx: w.dx,
          dy: w.dy,
        }));
        const cardinalitiesArr: EdgeCardinality[] = Object.entries(overridesRef.current).map(
          ([id, kind]) => ({ id, kind }),
        );
        void saveLayout(connectionId, schema, {
          positions: positionsArr,
          edges: edgesArr,
          cardinalities: cardinalitiesArr,
          groups: groupsRef.current,
          groupLinks: groupLinksRef.current,
          zoom: z,
        });
      }, SAVE_DEBOUNCE);
    },
    [saveLayout, connectionId, schema],
  );
  useEffect(
    () => () => {
      if (saveTimer.current) clearTimeout(saveTimer.current);
    },
    [],
  );

  // --- card models + edges (recomputed from positions; memoised) ------
  const cards = useMemo<CardModel[]>(() => {
    if (!metas || !positions) return [];
    const out: CardModel[] = [];
    for (const t of tables) {
      const meta = metas[t];
      if (!meta) continue;
      out.push(cardModel(t, meta, positions[t] ?? { x: 0, y: 0 }, widths[t]));
    }
    return out;
  }, [metas, positions, widths, tables]);

  const cardsById = useMemo<Record<string, CardModel>>(() => {
    const m: Record<string, CardModel> = {};
    for (const c of cards) m[c.table] = c;
    return m;
  }, [cards]);

  const edges = useMemo(
    () => (metas ? buildEdges(tables, metas, cardsById, waypoints, overrides) : []),
    [metas, tables, cardsById, waypoints, overrides],
  );

  // The selected edge's live model — resolved here so its cardinality popover
  // can render in a top layer (above the cards), not inside the edge layer.
  const selectedEdgeModel = useMemo(
    () => (selectedEdge ? (edges.find((e) => e.id === selectedEdge) ?? null) : null),
    [edges, selectedEdge],
  );

  // Paint order with the highlighted edges lifted to the end (SVG has no
  // z-index — last painted wins). Selected rises above the rest; the hovered
  // edge rises above everything, so the curve under the cursor is never
  // occluded by an overlapping neighbour and glows along its whole length.
  const orderedEdges = useMemo(() => {
    if (!hoveredEdge && !selectedEdge) return edges;
    const raised = [selectedEdge, hoveredEdge].filter(
      (id, i, a): id is string => Boolean(id) && a.indexOf(id) === i,
    );
    const base = edges.filter((e) => !raised.includes(e.id));
    const top = raised
      .map((id) => edges.find((e) => e.id === id))
      .filter((e): e is EdgeModel => Boolean(e));
    return [...base, ...top];
  }, [edges, hoveredEdge, selectedEdge]);

  // Set (or clear, with null) an edge's manual cardinality override, then persist.
  const setCardinality = useCallback(
    (id: string, kind: CardinalityKind | null) => {
      setOverrides((prev) => {
        const next = { ...prev };
        if (kind === null) delete next[id];
        else next[id] = kind;
        overridesRef.current = next;
        return next;
      });
      if (positions) persist(positions, zoom);
    },
    [positions, zoom, persist],
  );

  // Colour choices offered for a frame: the app's accent first (so a group can
  // wear the product colour), then the group palette. Read once per theme —
  // --accent is a token, but a group stores a literal colour.
  const swatches = useMemo(() => {
    const accent = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim();
    return [accent || "#2dd4a7", ...GROUP_COLORS];
  }, []);

  // --- groups: derived frames + mutations -------------------------------
  const boxes = useMemo<GroupBox[]>(() => groupBoxes(groups, cardsById), [groups, cardsById]);

  // Arrows resolved against the frames and cards as they are RIGHT NOW: moving
  // or resizing either end re-routes every arrow touching it for free. A table
  // endpoint with no frame around it wears the app accent.
  const accentColor = swatches[0] ?? GROUP_COLORS[0];
  const linkModels = useMemo<GroupLinkModel[]>(
    () => buildGroupLinks(groupLinks, boxes, cardsById, accentColor),
    [groupLinks, boxes, cardsById, accentColor],
  );
  const hasBentLinks = hasBentGroupLinks(groupLinks);
  const selectedLinkModel = useMemo(
    () => (selectedLink ? (linkModels.find((l) => l.id === selectedLink) ?? null) : null),
    [linkModels, selectedLink],
  );
  /** The frame or card a pending arrow starts from, as a box + colour. */
  const linkFromTarget = useMemo(() => {
    if (!linkFrom) return null;
    if (linkFrom.kind === "group") {
      const box = boxes.find((b) => b.id === linkFrom.id);
      return box ? { rect: box as GroupRect, color: box.color } : null;
    }
    const card = cardsById[linkFrom.id];
    if (!card) return null;
    const frame = boxes.find((b) => b.tables.includes(card.table));
    return {
      rect: { x: card.x, y: card.y, w: card.w, h: card.h },
      color: frame?.color ?? accentColor,
    };
  }, [linkFrom, boxes, cardsById, accentColor]);
  /** The arrow that would be drawn right now, aimed at the pointer. */
  const linkPreview = useMemo(
    () =>
      linkFromTarget && linkCursor
        ? linkGeometry(linkFromTarget.rect, { x: linkCursor.x, y: linkCursor.y, w: 0, h: 0 })
        : null,
    [linkFromTarget, linkCursor],
  );
  // The tight box around everything drawn — cards, frames and bent arrows.
  // Fit-to-window frames this, and the minimap draws within it.
  const contentBox = useMemo(() => {
    const b = contentBounds(cards, FIT_PAD);
    let left = b.x;
    let top = b.y;
    let right = b.x + b.width;
    let bottom = b.y + b.height;
    for (const g of boxes) {
      left = Math.min(left, g.x - FIT_PAD);
      top = Math.min(top, g.y - FIT_PAD);
      right = Math.max(right, g.x + g.w + FIT_PAD);
      bottom = Math.max(bottom, g.y + g.h + FIT_PAD);
    }
    // A bent arrow can swing clear of every frame; its handle is the furthest
    // point the curve reaches, so a fit that covers it covers the arrow.
    for (const l of linkModels) {
      left = Math.min(left, l.mx - FIT_PAD);
      top = Math.min(top, l.my - FIT_PAD);
      right = Math.max(right, l.mx + FIT_PAD);
      bottom = Math.max(bottom, l.my + FIT_PAD);
    }
    // Deliberately NOT clamped to the origin: a frame parked at x=0 has its
    // padding at a negative coordinate, and the view can show that freely.
    return { x: left, y: top, width: right - left, height: bottom - top };
  }, [cards, boxes, linkModels]);

  // The chosen export scope, resolved to a live frame (null = whole diagram).
  // A scope whose group was ungrouped silently falls back to the whole diagram.
  const scopeBox = useMemo(
    () => (exportScope ? (boxes.find((b) => b.id === exportScope) ?? null) : null),
    [boxes, exportScope],
  );

  /** Commit a new group list: mirror it to the save ref and persist. */
  const applyGroups = useCallback(
    (next: TableGroup[]) => {
      groupsRef.current = next;
      setGroups(next);
      if (positions) persist(positions, zoom);
    },
    [positions, zoom, persist],
  );

  /** Draw a frame around the picked tables, then open its title for renaming so
   *  naming it is one keystroke away rather than a second gesture. */
  const groupSelection = useCallback(() => {
    const rect = rectAroundCards(cardsById, selected);
    if (!rect) return;
    const { groups: next, group } = createGroup(groups, rect);
    applyGroups(next);
    setSelected([]);
    setSelectMode(false);
    setSelectedGroup(group.id);
    setRenamingGroup(group.id);
  }, [groups, selected, cardsById, applyGroups]);

  /** Commit a new arrow list: mirror it to the save ref and persist. */
  const applyGroupLinks = useCallback(
    (next: GroupLink[]) => {
      groupLinksRef.current = next;
      setGroupLinks(next);
      if (positions) persist(positions, zoom);
    },
    [positions, zoom, persist],
  );

  /** Remove a frame. The tables it framed stay exactly where they are; its
   *  arrows go with it, since an endpoint that no longer exists cannot be
   *  drawn or repaired. */
  const deleteGroup = useCallback(
    (id: string) => {
      const nextGroups = groups.filter((g) => g.id !== id);
      const nextLinks = pruneGroupLinks(
        groupLinksRef.current,
        nextGroups.map((g) => g.id),
      );
      groupLinksRef.current = nextLinks;
      setGroupLinks(nextLinks);
      setSelectedLink((cur) => (nextLinks.some((l) => l.id === cur) ? cur : null));
      // Last, so the save it schedules carries both lists.
      applyGroups(nextGroups);
      setSelectedGroup((cur) => (cur === id ? null : cur));
      setRenamingGroup((cur) => (cur === id ? null : cur));
      setExportScope((cur) => (cur === id ? null : cur));
    },
    [groups, applyGroups],
  );

  /** Rename a group; an all-blank name is rejected (the frame keeps its old one). */
  const renameGroup = useCallback(
    (id: string, name: string) => {
      setRenamingGroup(null);
      const trimmed = name.trim();
      if (!trimmed) return;
      const target = groups.find((g) => g.id === id);
      if (!target || target.name === trimmed) return;
      applyGroups(groups.map((g) => (g.id === id ? { ...g, name: trimmed } : g)));
    },
    [groups, applyGroups],
  );

  /** The selected frame, resolved (null when nothing is selected). */
  const selectedBox = useMemo(
    () => (selectedGroup ? (boxes.find((b) => b.id === selectedGroup) ?? null) : null),
    [boxes, selectedGroup],
  );

  /** Recolour a frame. The colour is stored literally (not as a token) so an
   *  exported diagram matches the canvas without re-resolving anything. */
  const setGroupColor = useCallback(
    (id: string, color: string) => {
      applyGroups(groups.map((g) => (g.id === id ? { ...g, color } : g)));
    },
    [groups, applyGroups],
  );

  /** Write a frame's new rectangle (mid-drag: state only, no save yet). */
  const setGroupRect = useCallback((id: string, rect: GroupRect) => {
    setGroups((prev) => {
      const next = prev.map((g) => (g.id === id ? { ...g, rect, tables: undefined } : g));
      groupsRef.current = next;
      return next;
    });
  }, []);

  // --- group arrows: arm, draw, edit -----------------------------------
  /** Arm (or cancel) arrow-drawing. Picking tables and drawing arrows are
   *  different jobs, so arming one drops the other. */
  const toggleLinkMode = useCallback(() => {
    setLinkMode((on) => !on);
    setLinkFrom(null);
    setLinkCursor(null);
    setSelectedLink(null);
    setSelected([]);
    setSelectMode(false);
  }, []);

  /** A frame or card clicked while arrow-drawing is armed: the first click
   *  picks the source, the second draws the arrow. Clicking the source again
   *  starts over. The tool STAYS armed afterwards, so several arrows can fan
   *  out of one group without re-arming between each. */
  const pickLinkEnd = useCallback(
    (end: LinkEnd) => {
      if (!linkFrom) {
        setLinkFrom(end);
        return;
      }
      if (sameEnd(linkFrom, end)) {
        setLinkFrom(null);
        setLinkCursor(null);
        return;
      }
      const made = createGroupLink(groupLinksRef.current, linkFrom, end);
      setLinkFrom(null);
      setLinkCursor(null);
      if (!made) {
        // One arrow per pair — the second would hide under the first. Flipping
        // the existing one is how its direction changes.
        const name = (e: LinkEnd) =>
          e.kind === "table" ? e.id : (boxes.find((b) => b.id === e.id)?.name ?? "that group");
        toast(`${name(linkFrom)} and ${name(end)} are already connected.`, "info");
        return;
      }
      applyGroupLinks(made.links);
      setSelectedLink(made.link.id);
    },
    [linkFrom, boxes, applyGroupLinks, toast],
  );

  /** Reverse an arrow's direction. */
  const flipLink = useCallback(
    (id: string) => applyGroupLinks(flipGroupLink(groupLinksRef.current, id)),
    [applyGroupLinks],
  );

  /** Caption an arrow (a blank label clears it). */
  const labelLink = useCallback(
    (id: string, label: string) =>
      applyGroupLinks(labelGroupLink(groupLinksRef.current, id, label)),
    [applyGroupLinks],
  );

  /** Delete an arrow. The groups it joined are untouched. */
  const deleteLink = useCallback(
    (id: string) => {
      applyGroupLinks(removeGroupLink(groupLinksRef.current, id));
      setSelectedLink((cur) => (cur === id ? null : cur));
    },
    [applyGroupLinks],
  );

  /** Straighten one arrow — double-click its bend handle. */
  const straightenLink = useCallback(
    (id: string) => applyGroupLinks(straightenGroupLink(groupLinksRef.current, id)),
    [applyGroupLinks],
  );

  /** Straighten every arrow (the rail's counterpart to "reset curves"). */
  const straightenLinks = useCallback(
    () => applyGroupLinks(straightenGroupLinks(groupLinksRef.current)),
    [applyGroupLinks],
  );

  // --- drag (card move + canvas pan) ----------------------------------
  const svgRef = useRef<SVGSVGElement | null>(null);
  const dragRef = useRef<Drag | null>(null);

  /** Client → world coords (undo the pan/zoom transform on the SVG). */
  const toWorld = useCallback(
    (cx: number, cy: number) => {
      const r = svgRef.current?.getBoundingClientRect();
      return {
        x: (cx - (r?.left ?? 0) - pan.x) / zoom,
        y: (cy - (r?.top ?? 0) - pan.y) / zoom,
      };
    },
    [pan.x, pan.y, zoom],
  );

  /** Begin moving a set of tables together (one card or a whole selection). */
  const startMove = (e: React.PointerEvent, moving: string[]) => {
    if (!positions || moving.length === 0) return;
    // Capture on the <svg> (not the card glyph) so its onPointerMove/Up keep
    // firing for the whole drag even if the pointer leaves the card.
    svgRef.current?.setPointerCapture?.(e.pointerId);
    const orig: Positions = {};
    let minX = Infinity;
    let minY = Infinity;
    for (const t of moving) {
      const p = positions[t] ?? { x: 0, y: 0 };
      orig[t] = p;
      minX = Math.min(minX, p.x);
      minY = Math.min(minY, p.y);
    }
    dragRef.current = {
      kind: "move",
      tables: moving,
      startX: e.clientX,
      startY: e.clientY,
      orig,
      minX,
      minY,
    };
  };

  const onCardPointerDown = (e: React.PointerEvent, table: string) => {
    if (e.button !== 0 || !positions) return;
    e.stopPropagation();
    // Shift-click is a pick here, not a text-range extension: stop the browser
    // acting on its own meaning for the gesture.
    e.preventDefault();
    // Picking mode (or a modifier) selects tables instead of dragging them.
    if (selectMode || e.metaKey || e.ctrlKey || e.shiftKey) {
      setSelected((prev) =>
        prev.includes(table) ? prev.filter((t) => t !== table) : [...prev, table],
      );
      return;
    }
    // Dragging a card that is part of the selection moves the whole selection;
    // dragging any other card is a plain single-card move and drops the
    // selection (the user has moved on to arranging).
    if (selected.includes(table)) {
      startMove(e, selected);
      return;
    }
    setSelected([]);
    startMove(e, [table]);
  };

  /** Grab a frame's title bar → select it, and drag to move frame + contents. */
  const onGroupPointerDown = (e: React.PointerEvent, box: GroupBox) => {
    if (e.button !== 0 || !positions) return;
    e.stopPropagation();
    setSelectedGroup(box.id);
    setSelected([]);
    setSelectedLink(null);
    svgRef.current?.setPointerCapture?.(e.pointerId);
    const orig: Positions = {};
    for (const t of box.tables) orig[t] = positions[t] ?? { x: 0, y: 0 };
    dragRef.current = {
      kind: "group-move",
      id: box.id,
      startX: e.clientX,
      startY: e.clientY,
      origRect: { x: box.x, y: box.y, w: box.w, h: box.h },
      orig,
    };
  };

  /** Grab one of a frame's corners/edges → select it, and drag to resize. */
  const onGroupResizePointerDown = (e: React.PointerEvent, box: GroupBox, handle: ResizeHandle) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    setSelectedGroup(box.id);
    svgRef.current?.setPointerCapture?.(e.pointerId);
    dragRef.current = {
      kind: "group-resize",
      id: box.id,
      handle,
      startX: e.clientX,
      startY: e.clientY,
      origRect: { x: box.x, y: box.y, w: box.w, h: box.h },
    };
  };

  // Grab a card's right-edge handle → drag to resize its width (widen-only).
  const onCardResizePointerDown = (e: React.PointerEvent, table: string) => {
    if (e.button !== 0 || !positions) return;
    e.stopPropagation();
    svgRef.current?.setPointerCapture?.(e.pointerId);
    dragRef.current = {
      kind: "resize",
      table,
      startX: e.clientX,
      origW: widths[table] ?? CARD_W,
    };
  };

  const onCanvasPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    // Clicking empty canvas deselects any selected edge/frame/arrow + closes
    // the menu.
    setSelectedEdge(null);
    setSelectedGroup(null);
    setSelectedLink(null);
    setExportMenuOpen(false);
    (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
    // In picking mode (or with a modifier held) a canvas drag rubber-bands a
    // selection instead of panning — the quickest way to pick a cluster. A
    // modifier always ADDS to the pick; a plain sweep in picking mode replaces
    // it, which is what a fresh sweep is normally taken to mean.
    const modifier = e.metaKey || e.ctrlKey || e.shiftKey;
    if (selectMode || modifier) {
      const p = toWorld(e.clientX, e.clientY);
      dragRef.current = { kind: "marquee", wx: p.x, wy: p.y, additive: modifier };
      setMarquee({ x: p.x, y: p.y, w: 0, h: 0 });
      return;
    }
    setSelected([]);
    dragRef.current = {
      kind: "pan",
      startX: e.clientX,
      startY: e.clientY,
      origX: view.x,
      origY: view.y,
    };
  };

  // Click an edge's wide hit-area → select it (without starting a pan).
  const onEdgePointerDown = (e: React.PointerEvent, id: string) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    setSelectedEdge(id);
  };

  // Grab an edge's bend handle → drag to offset its midpoint waypoint.
  const onHandlePointerDown = (e: React.PointerEvent, id: string) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    svgRef.current?.setPointerCapture?.(e.pointerId);
    setSelectedEdge(id);
    const w = waypoints[id];
    dragRef.current = {
      kind: "edge",
      id,
      startX: e.clientX,
      startY: e.clientY,
      origDx: w?.dx ?? 0,
      origDy: w?.dy ?? 0,
      moved: false,
    };
  };

  // Click a group arrow's hit-area → select it (without starting a pan).
  const onLinkPointerDown = (e: React.PointerEvent, id: string) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    setSelectedLink(id);
    setSelectedEdge(null);
    // One floating bar at a time — an arrow, a frame and a table pick each have
    // their own, and they share the same spot at the canvas edge.
    setSelectedGroup(null);
    setSelected([]);
  };

  // Grab a group arrow's bend handle → drag to offset its midpoint.
  const onLinkHandlePointerDown = (e: React.PointerEvent, link: GroupLinkModel) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    svgRef.current?.setPointerCapture?.(e.pointerId);
    setSelectedLink(link.id);
    const stored = groupLinksRef.current.find((l) => l.id === link.id);
    dragRef.current = {
      kind: "glink",
      id: link.id,
      startX: e.clientX,
      startY: e.clientY,
      origDx: stored?.dx ?? 0,
      origDy: stored?.dy ?? 0,
      moved: false,
    };
  };

  const onPointerMove = (e: React.PointerEvent) => {
    // The pending arrow follows the pointer — tracked before the drag switch,
    // since drawing an arrow is a click-then-click gesture, not a drag.
    if (linkMode && linkFrom) setLinkCursor(toWorld(e.clientX, e.clientY));
    const d = dragRef.current;
    if (!d) return;
    if (d.kind === "move") {
      // Clamp the DELTA (not each card) so a multi-card move keeps its shape
      // when the set runs into the canvas edge.
      const dx = Math.max((e.clientX - d.startX) / zoom, -d.minX);
      const dy = Math.max((e.clientY - d.startY) / zoom, -d.minY);
      setPositions((prev) => {
        if (!prev) return prev;
        const next = { ...prev };
        for (const t of d.tables) {
          const o = d.orig[t];
          if (o) next[t] = { x: o.x + dx, y: o.y + dy };
        }
        return next;
      });
    } else if (d.kind === "group-move") {
      // The frame and everything that was inside it travel together, so a group
      // can be parked elsewhere without spilling its tables.
      const dx = Math.max((e.clientX - d.startX) / zoom, -d.origRect.x);
      const dy = Math.max((e.clientY - d.startY) / zoom, -d.origRect.y);
      setGroupRect(d.id, { ...d.origRect, x: d.origRect.x + dx, y: d.origRect.y + dy });
      setPositions((prev) => {
        if (!prev) return prev;
        const next = { ...prev };
        for (const [t, o] of Object.entries(d.orig)) next[t] = { x: o.x + dx, y: o.y + dy };
        return next;
      });
    } else if (d.kind === "group-resize") {
      const dx = (e.clientX - d.startX) / zoom;
      const dy = (e.clientY - d.startY) / zoom;
      setGroupRect(d.id, resizeRect(d.origRect, d.handle, dx, dy));
    } else if (d.kind === "marquee") {
      const p = toWorld(e.clientX, e.clientY);
      setMarquee({
        x: Math.min(d.wx, p.x),
        y: Math.min(d.wy, p.y),
        w: Math.abs(p.x - d.wx),
        h: Math.abs(p.y - d.wy),
      });
    } else if (d.kind === "resize") {
      const nw = clampCardW(d.origW + (e.clientX - d.startX) / zoom);
      setWidths((prev) => ({ ...prev, [d.table]: nw }));
    } else if (d.kind === "edge") {
      const dx = d.origDx + (e.clientX - d.startX) / zoom;
      const dy = d.origDy + (e.clientY - d.startY) / zoom;
      d.moved = true;
      setWaypoints((prev) => ({ ...prev, [d.id]: { dx, dy } }));
    } else if (d.kind === "glink") {
      const dx = d.origDx + (e.clientX - d.startX) / zoom;
      const dy = d.origDy + (e.clientY - d.startY) / zoom;
      d.moved = true;
      setGroupLinks((prev) => {
        const next = bendGroupLink(prev, d.id, dx, dy);
        groupLinksRef.current = next;
        return next;
      });
    } else {
      // Drag right → content moves right.
      const x = d.origX + e.clientX - d.startX;
      const y = d.origY + e.clientY - d.startY;
      setView((v) => ({ ...v, x, y }));
    }
  };

  const endDrag = () => {
    const d = dragRef.current;
    dragRef.current = null;
    // Persist when a card moved or an edge bent (positions/waypoints changed);
    // panning and marquee selection are pure view state and are not saved here.
    if (d?.kind === "move" && positions) persist(positions, zoom);
    else if ((d?.kind === "group-move" || d?.kind === "group-resize") && positions)
      persist(positions, zoom);
    else if (d?.kind === "resize" && positions) persist(positions, zoom);
    else if (d?.kind === "edge" && d.moved && positions) persist(positions, zoom);
    else if (d?.kind === "glink" && d.moved && positions) persist(positions, zoom);
    else if (d?.kind === "marquee") {
      const m = marquee;
      setMarquee(null);
      if (!m || (m.w < 4 && m.h < 4)) {
        // A click on empty canvas, not a sweep: drop the pick (unless the
        // modifier said "add to it").
        if (!d.additive) setSelected([]);
        return;
      }
      // Any card the rectangle touches joins the selection (touch, not fully
      // enclosed — sweeping a tall card's corner is enough).
      const hit = cards
        .filter((c) => c.x < m.x + m.w && c.x + c.w > m.x && c.y < m.y + m.h && c.y + c.h > m.y)
        .map((c) => c.table);
      setSelected((prev) => (d.additive ? [...new Set([...prev, ...hit])] : hit));
      // A sweep is one complete gesture — it says what the whole pick is — so
      // the tool pops back out rather than staying armed. (Clicking tables one
      // by one is incremental, so that leaves the mode on.)
      setSelectMode(false);
    }
  };

  /** Straighten an edge (clear its waypoint) — double-click its handle. */
  const resetEdge = (id: string) => {
    setWaypoints((prev) => {
      if (!prev[id]) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
    if (positions) persist(positions, zoom);
  };

  // --- stable handlers for the memoised Card / Edge ----------------------
  // Card and Edge are memo()'d so a pan/zoom — which changes nothing about any
  // card or edge — re-renders neither. That only holds if their props keep
  // their identity, so instead of a fresh arrow per item per render they get
  // ONE object that never changes and takes the item's id; it calls the latest
  // implementation through a ref refreshed after every commit.
  const itemImpl = {
    cardDown: onCardPointerDown,
    cardResizeDown: onCardResizePointerDown,
    cardOpen: (table: string) => openTableTab(schema, table),
    edgeDown: onEdgePointerDown,
    edgeHover: (id: string, hovering: boolean) =>
      setHoveredEdge((cur) => (hovering ? id : cur === id ? null : cur)),
    edgeHandleDown: onHandlePointerDown,
    edgeReset: resetEdge,
  };
  const itemImplRef = useRef(itemImpl);
  useLayoutEffect(() => {
    itemImplRef.current = itemImpl;
  });
  const cardHandlers = useMemo<CardHandlers>(
    () => ({
      headerDown: (e, table) => itemImplRef.current.cardDown(e, table),
      resizeDown: (e, table) => itemImplRef.current.cardResizeDown(e, table),
      open: (table) => itemImplRef.current.cardOpen(table),
    }),
    [],
  );
  const edgeHandlers = useMemo<EdgeHandlers>(
    () => ({
      selectDown: (e, id) => itemImplRef.current.edgeDown(e, id),
      hover: (id, hovering) => itemImplRef.current.edgeHover(id, hovering),
      handleDown: (e, id) => itemImplRef.current.edgeHandleDown(e, id),
      reset: (id) => itemImplRef.current.edgeReset(id),
    }),
    [],
  );

  // --- zoom controls ---------------------------------------------------
  // The brainstorm board's model, from the same shared code: one continuous,
  // unrounded range; buttons and ⌘± multiply by ZOOM_FACTOR around the middle of
  // the view; ⌘/Ctrl-wheel or pinch scales with the gesture around the cursor,
  // and a plain wheel pans. A zoom is one transform change — no resize, no
  // scroll, no transition — which is what keeps it smooth at any zoom.

  /** A user-driven view change: applied, and its zoom saved with the layout. */
  const navigate = useCallback(
    (next: CanvasView) => {
      setView(next);
      // Read-mode positions are untouched in edit mode, so persisting the (read)
      // layout + zoom is safe either way.
      if (next.k !== zoom && positions) persist(positions, next.k);
    },
    [zoom, positions, persist],
  );

  useWheelNavigation(wrapRef, view, navigate, ZOOM_LIMITS);

  // Card shadows are an SVG blur filter, and changing the view's transform
  // repaints the whole SVG — so every pan/zoom step re-blurred every card, at a
  // cost that grows with the zoom (the read map lagged where edit mode's CSS
  // box-shadows, which the compositor handles, did not). While the view is
  // moving the SVG carries `is-moving`, which drops the filter in CSS; it comes
  // back once the view has been still for a beat. Toggled on the element, not
  // through state, so it costs no extra render. A layout effect, so the first
  // moved frame is already shadow-free.
  const settleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const viewKey = `${view.x},${view.y},${view.k}`;
  const lastViewKey = useRef(viewKey);
  useLayoutEffect(() => {
    if (lastViewKey.current === viewKey) return;
    lastViewKey.current = viewKey;
    const svg = svgRef.current;
    if (!svg) return;
    svg.classList.add("is-moving");
    if (settleTimer.current) clearTimeout(settleTimer.current);
    settleTimer.current = setTimeout(() => svg.classList.remove("is-moving"), VIEW_SETTLE_MS);
  }, [viewKey]);
  useEffect(
    () => () => {
      if (settleTimer.current) clearTimeout(settleTimer.current);
    },
    [],
  );

  /** The toolbar buttons and ⌘± — scale around the middle of the view. */
  const zoomBy = useCallback(
    (factor: number) => {
      const wrap = wrapRef.current;
      if (!wrap) return;
      const k = clampZoom(view.k * factor, ZOOM_LIMITS);
      navigate(zoomAt(view, k, wrap.clientWidth / 2, wrap.clientHeight / 2));
    },
    [view, navigate],
  );

  // ⌘/Ctrl with + or − zooms the diagram, matching the toolbar buttons. Only
  // the open tab is mounted, so this listener is live exactly while the map is
  // on screen. preventDefault keeps the webview's own page zoom out of it.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const step = zoomKeyStep(e);
      if (!step) return;
      e.preventDefault();
      zoomBy(step > 0 ? ZOOM_FACTOR : 1 / ZOOM_FACTOR);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [zoomBy]);

  /**
   * Fit the whole diagram in the window, centred. Never below ZOOM_MIN — past
   * that the cards are illegible and panning serves better — and never above
   * FIT_ZOOM_MAX, so a three-table schema is not blown up to fill the screen.
   *
   * `save` is false for the automatic fit on open: that is a view restore, not a
   * user edit, so it must not overwrite the zoom the user last chose by hand.
   * Returns whether the fit actually ran — the caller can retry on a later
   * commit when the viewport had not been measured yet.
   */
  const fitToWindow = useCallback(
    (save = true): boolean => {
      const wrap = wrapRef.current;
      if (!wrap || cards.length === 0) return false;
      const vw = wrap.clientWidth;
      const vh = wrap.clientHeight;
      if (vw === 0 || vh === 0) return false;
      // contentBox already carries FIT_PAD of breathing room on every side.
      const box = { x: contentBox.x, y: contentBox.y, w: contentBox.width, h: contentBox.height };
      const next = fitView(box, vw, vh, 0, { min: ZOOM_MIN, max: FIT_ZOOM_MAX });
      setView(next);
      if (save && positions) persist(positions, next.k);
      return true;
    },
    [cards.length, contentBox, positions, persist],
  );

  // The map's opening view IS the fitted view. Fit's centring lives in the
  // view's translation, which is not part of the saved layout, so restoring the
  // saved zoom alone reopened the map hard against the top-left.
  //
  // A LAYOUT effect is what makes this the default rather than a correction: it
  // runs in the same commit the cards first appear in, so the first frame the
  // user sees is already fitted. As a plain effect the browser painted the
  // un-fitted map first and then jumped to the fit — the visible shift.
  //
  // Fires once per (connection, schema) — after that the view belongs to the
  // user, and a card drag must not yank the map back to a fit. It deliberately
  // does NOT persist: the saved zoom stays whatever the user last set by hand.
  const autoFitKey = `${connectionId}\u0000${schema}`;
  const autoFitDone = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (editing || autoFitDone.current === autoFitKey) return;
    if (!positions || cards.length === 0) return;
    // A fit that could not measure the viewport leaves the guard unset, so the
    // next commit tries again rather than stranding the map at the saved zoom.
    if (fitToWindow(false)) autoFitDone.current = autoFitKey;
  }, [autoFitKey, editing, positions, cards.length, fitToWindow]);

  // --- minimap -----------------------------------------------------------
  // Cards as blocks, frames as outlines in their own colour.
  const minimapItems = useMemo<MinimapItem[]>(
    () => [
      ...boxes.map((b) => ({ x: b.x, y: b.y, w: b.w, h: b.h, color: b.color, outline: true })),
      ...cards.map((c) => ({ x: c.x, y: c.y, w: c.w, h: c.h })),
    ],
    [boxes, cards],
  );
  /** The world rect the viewport shows. */
  const minimapViewport = useCallback(() => {
    const wrap = wrapRef.current;
    if (!wrap || wrap.clientWidth === 0) return null;
    return visibleWorld(view, wrap.clientWidth, wrap.clientHeight);
  }, [view]);
  /** Centre the view on a world point. A click on the minimap also zooms a
   *  zoomed-out (fitted) map in to 100%, so a jump lands somewhere readable. */
  const minimapNavigate = useCallback(
    (p: { x: number; y: number }, gesture: "jump" | "drag") => {
      const wrap = wrapRef.current;
      if (!wrap) return;
      const k = gesture === "jump" && view.k < 1 ? 1 : view.k;
      navigate(centreOn(p.x, p.y, k, wrap.clientWidth, wrap.clientHeight));
    },
    [view.k, navigate],
  );

  // Edit mode's HTML canvas has no drag gesture of its own, so a press on its
  // empty space pans from here — the same drag read mode's SVG gives. Cards and
  // their controls keep their own pointer behaviour. No preventDefault: it would
  // stop the press from blurring a name input being edited.
  const onEditCanvasPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    if ((e.target as Element).closest(".map-card, button, input, select, textarea")) return;
    const sx = e.clientX;
    const sy = e.clientY;
    const ox = view.x;
    const oy = view.y;
    const onMove = (me: PointerEvent) => {
      window.getSelection()?.removeAllRanges();
      const x = ox + me.clientX - sx;
      const y = oy + me.clientY - sy;
      setView((v) => ({ ...v, x, y }));
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  const resetView = () => {
    if (!metas) return;
    const auto = autoLayout(tables, metas);
    // In edit mode, reset only the (separate) edit-mode positions — re-spread so
    // the wider cards don't overlap — and leave the saved read layout untouched.
    if (editing) {
      setEditPositions(anchorToOrigin(spreadPositions(auto)));
      setView({ x: 0, y: 0, k: 1 });
      return;
    }
    // With frames on the canvas, a plain auto-layout would lay the whole schema
    // out from the origin — straight into whichever frame sits there, which
    // hands every table in the schema to that one group. Tidy each frame's own
    // tables inside it instead, and put the ungrouped ones in a band below.
    let next = auto;
    if (boxes.length > 0) {
      const relaid = relayoutWithGroups(tables, metas, boxes);
      next = relaid.positions;
      const regrouped = groups.map((g) =>
        relaid.rects[g.id] ? { ...g, rect: relaid.rects[g.id], tables: undefined } : g,
      );
      groupsRef.current = regrouped;
      setGroups(regrouped);
    }
    setPositions(next);
    setView({ x: 0, y: 0, k: 1 });
    // Full reset to the initial state: re-run auto-layout, straighten every edge
    // (clear all bezier waypoints), AND drop custom card widths back to default.
    // The refs are cleared first so the debounced persist below writes the empty
    // edges + default widths.
    waypointsRef.current = {};
    setWaypoints({});
    widthsRef.current = {};
    setWidths({});
    // Group arrows SURVIVE a reset — they are the user's own annotations, not
    // layout — but their bends are straightened along with the FK edges'.
    groupLinksRef.current = straightenGroupLinks(groupLinksRef.current);
    setGroupLinks(groupLinksRef.current);
    persist(next, 1);
  };

  // Reset only the bezier curves: straighten every edge back to its default
  // route, leaving card positions + zoom untouched. Shown in the toolbar only
  // when at least one edge has been bent.
  const resetCurves = () => {
    if (!positions) return;
    waypointsRef.current = {};
    setWaypoints({});
    persist(positions, zoom);
  };
  const hasBentEdges = Object.keys(waypoints).length > 0;

  // --- export (PNG / SVG) ---------------------------------------------
  // Build a standalone export SVG from the current card/edge models (whole
  // diagram at 1×, baked colours, embedded fonts, inline-path icons), then
  // either write it as .svg or rasterise → .png. The save dialog (a Tauri
  // plugin) is the user's consent; in plain browser dev it rejects and we show
  // an info toast.
  const runExport = useCallback(
    async (format: "png" | "svg") => {
      setExportMenuOpen(false);
      // Scoped export: just the chosen group's cards + the relationships inside
      // it, framed to that group (see scopeToGroup). Otherwise the whole
      // diagram, with every group frame painted in.
      // A group-scoped export is a picture of ONE domain, so the arrows between
      // domains have no place in it (both ends would never be in frame).
      const scoped = scopeBox
        ? { ...scopeToGroup(scopeBox, cards, edges), links: [] as GroupLinkModel[] }
        : { cards, edges, groups: boxes, links: linkModels };
      if (scoped.cards.length === 0) {
        toast(t("smap.err.nothingExport"), "info");
        return;
      }
      try {
        const colors = readExportColors();
        const fontCss = await embeddedFontFaceCss();
        const svg = buildExportSvg(
          scoped.cards,
          scoped.edges,
          colors,
          fontCss,
          scoped.groups,
          scoped.links,
        );
        const slug = scopeBox ? `-${fileSlug(scopeBox.name)}` : "";
        const defaultName = `${schema}${slug}-schema-map-${exportTimestamp()}.${format}`;

        let path: string | null;
        try {
          path = await saveDialog(
            defaultName,
            format,
            format === "png" ? t("smap.save.png") : t("smap.save.svg"),
          );
        } catch {
          // Dialog plugin unavailable (browser dev) → not a real failure.
          toast(t("smap.err.exportDesktop"), "info");
          return;
        }
        if (!path) return; // user cancelled

        // Only now show the loader — the render + file write is the slow part
        // (CPU-bound resvg raster for PNG); the save dialog above is user time.
        setExporting(true);
        // Both formats ship the SVG text; PNG is rasterized in Rust (resvg), not
        // the webview canvas — WebKitGTK can't do SVG→canvas→PNG on Linux.
        await diagramExport(path, format, svg);
        const file = path.split(/[\\/]/).pop() ?? defaultName;
        toast(
          scopeBox
            ? t("smap.exportedScope", { name: scopeBox.name, file })
            : t("smap.exported", { file }),
          "ok",
        );
      } catch (err) {
        toast(appErrorMessage(err, t("smap.err.export")), "err");
      } finally {
        setExporting(false);
      }
    },
    [cards, edges, boxes, linkModels, scopeBox, schema, toast, t],
  );

  // Escape backs out of a grouping or arrow gesture (clears the pick, closes an
  // inline rename, deselects a frame/arrow, disarms the tools); Delete removes
  // the selected frame, or the selected arrow.
  useEffect(() => {
    if (
      selected.length === 0 &&
      !renamingGroup &&
      !selectedGroup &&
      !selectMode &&
      !linkMode &&
      !selectedLink
    )
      return;
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      // While the rename box has focus it owns both keys.
      const typing =
        el?.tagName === "INPUT" || el?.tagName === "TEXTAREA" || el?.isContentEditable === true;
      if (typing) return;
      if (e.key === "Escape") {
        e.preventDefault();
        setSelected([]);
        setRenamingGroup(null);
        setSelectedGroup(null);
        setSelectMode(false);
        setLinkMode(false);
        setLinkFrom(null);
        setLinkCursor(null);
        setSelectedLink(null);
      } else if (e.key === "Delete" || e.key === "Backspace") {
        // A frame takes precedence: deleting it would take the arrow anyway.
        if (selectedGroup) {
          e.preventDefault();
          deleteGroup(selectedGroup);
        } else if (selectedLink) {
          e.preventDefault();
          deleteLink(selectedLink);
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [
    selected.length,
    renamingGroup,
    selectedGroup,
    selectMode,
    linkMode,
    selectedLink,
    deleteGroup,
    deleteLink,
  ]);

  // --- render ----------------------------------------------------------
  if (loading) {
    return (
      <div className="schema-map">
        <div className="dg-state">
          <Icon name="schema" size={28} style={{ opacity: 0.5 }} />
          <span>{t("smap.loading", { schema })}</span>
        </div>
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="schema-map">
        <div className="dg-state">
          <Icon name="error" size={28} style={{ color: "#e06c75" }} />
          <div className="dg-error">
            {t("smap.loadError")}
            <code>{loadError}</code>
          </div>
          <button type="button" className="dg-retry" onClick={() => setReloadKey((k) => k + 1)}>
            {t("smap.retry")}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="schema-map">
      <div className="map-toolbar">
        <Icon name="schema" size={16} style={{ color: "var(--accent)" }} />
        <span className="map-title">
          {editing ? t("smap.title.designer", { schema }) : t("smap.title.map", { schema })}
        </span>
        <span className="map-sub">
          {t("smap.noun.table", { count: tables.length })} ·{" "}
          {t("smap.noun.relationship", { count: edges.length })}
          {boxes.length > 0 ? ` · ${t("smap.noun.group", { count: boxes.length })}` : ""}
          {linkModels.length > 0 ? ` · ${t("smap.noun.link", { count: linkModels.length })}` : ""}
        </span>
        <div style={{ flex: 1 }} />
        {editing ? (
          <button type="button" className="map-addtable" onClick={editor.addTable}>
            <Icon name="add" size={15} />
            {t("smap.addTable")}
          </button>
        ) : (
          <span className="map-hint">
            {linkMode
              ? linkFrom
                ? t("smap.hint.linkDone")
                : t("smap.hint.linkStart")
              : selectMode
                ? t("smap.hint.pick")
                : boxes.length > 0
                  ? t("smap.hint.frames")
                  : t("smap.hint.drag")}
          </span>
        )}
        {/* Select tables — the same pick that shift-click/shift-drag does, as a
            latched mode, so it doesn't depend on knowing the shortcut. */}
        <IconBtn
          icon="select_all"
          title={t("smap.selectTables")}
          aria-label={t("smap.selectTablesAria")}
          aria-pressed={selectMode}
          active={selectMode}
          hidden={editing}
          onClick={() => {
            setSelectMode((on) => !on);
            setSelected([]);
            // Picking tables and drawing arrows are different jobs.
            setLinkMode(false);
            setLinkFrom(null);
          }}
        />
        {/* Draw arrows — beside the group tool, since an arrow is usually
            something you do WITH groups once you have them. Either end may be a
            whole group or a single table, so it needs two of anything. */}
        <IconBtn
          icon="line_end_arrow"
          title={
            boxes.length + cards.length < 2
              ? "Nothing to connect yet"
              : linkMode
                ? "Stop drawing arrows"
                : "Draw an arrow between groups or tables"
          }
          aria-label="Draw an arrow between groups or tables"
          aria-pressed={linkMode}
          active={linkMode}
          hidden={editing}
          disabled={boxes.length + cards.length < 2}
          onClick={toggleLinkMode}
        />
        {editable ? (
          <IconBtn
            icon={editing ? "edit_off" : "edit"}
            title={editing ? t("smap.edit.leave") : t("smap.edit")}
            aria-label={editing ? t("smap.edit.leave") : t("smap.edit")}
            aria-pressed={editing}
            active={editing}
            onClick={toggleEditing}
          />
        ) : null}
        <IconBtn
          icon="zoom_out"
          title={t("smap.zoomOutTitle")}
          aria-label={t("smap.zoomOut")}
          onClick={() => zoomBy(1 / ZOOM_FACTOR)}
          disabled={zoom <= ZOOM_MIN}
        />
        <span className="map-zoom" aria-live="polite">
          {Math.round(zoom * 100)}%
        </span>
        <IconBtn
          icon="zoom_in"
          title={t("smap.zoomInTitle")}
          aria-label={t("smap.zoomIn")}
          onClick={() => zoomBy(ZOOM_FACTOR)}
          disabled={zoom >= ZOOM_MAX}
        />
        {hasBentEdges ? (
          <IconBtn
            icon="ink_eraser"
            title={t("smap.resetCurves")}
            aria-label={t("smap.resetCurvesAria")}
            onClick={resetCurves}
          />
        ) : null}
        {hasBentLinks ? (
          <IconBtn
            icon="timeline"
            title="Straighten all group arrows"
            aria-label="Straighten all group arrows"
            hidden={editing}
            onClick={straightenLinks}
          />
        ) : null}
        <IconBtn
          icon="fit_screen"
          title={t("smap.fit")}
          aria-label={t("smap.fit")}
          hidden={editing}
          // Wrapped, not passed by reference: the click event would land in the
          // `save` parameter.
          onClick={() => fitToWindow()}
        />
        <IconBtn
          icon="restart_alt"
          title={t("smap.resetView")}
          aria-label={t("smap.resetViewAria")}
          onClick={resetView}
        />
        {/* Export (PNG / SVG) — a small popover anchored to this button.
            Hidden in edit mode (export targets the read-mode SVG diagram). */}
        <div className="map-export" hidden={editing}>
          <IconBtn
            icon={exporting ? "hourglass_top" : "download"}
            title={scopeBox ? t("smap.export.scope", { name: scopeBox.name }) : t("smap.export")}
            aria-label={t("smap.export")}
            aria-haspopup="menu"
            aria-expanded={exportMenuOpen}
            disabled={exporting}
            active={exportMenuOpen}
            onClick={() => setExportMenuOpen((o) => !o)}
          />
          {exportMenuOpen ? (
            <div className="map-export-menu" role="menu">
              {/* Scope picker — only worth showing once groups exist. Picking a
                  scope keeps the menu open; the format button below runs it. */}
              {boxes.length > 0 ? (
                <>
                  <div className="map-export-head">{t("smap.export.head")}</div>
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={scopeBox === null}
                    className={"map-export-scope" + (scopeBox === null ? " active" : "")}
                    onClick={() => setExportScope(null)}
                  >
                    <span className="map-export-swatch is-full" />
                    <span className="map-export-scope-name">{t("smap.export.full")}</span>
                    <span className="map-export-n">{cards.length}</span>
                  </button>
                  {boxes.map((b) => (
                    <button
                      key={b.id}
                      type="button"
                      role="menuitemradio"
                      aria-checked={scopeBox?.id === b.id}
                      className={"map-export-scope" + (scopeBox?.id === b.id ? " active" : "")}
                      onClick={() => setExportScope(b.id)}
                    >
                      <span className="map-export-swatch" style={{ background: b.color }} />
                      <span className="map-export-scope-name">{b.name}</span>
                      <span className="map-export-n">{b.tables.length}</span>
                    </button>
                  ))}
                  <div className="map-export-sep" />
                </>
              ) : null}
              <button
                type="button"
                role="menuitem"
                className="map-export-item"
                onClick={() => void runExport("png")}
              >
                <Icon name="image" size={15} />
                <span>{t("smap.export.png")}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="map-export-item"
                onClick={() => void runExport("svg")}
              >
                <Icon name="shape_line" size={15} />
                <span>{t("smap.export.svg")}</span>
              </button>
            </div>
          ) : null}
        </div>
      </div>

      <div
        className="map-canvas-wrap is-viewport"
        ref={wrapRef}
        // The dot grid pans and zooms with the content: the CSS background's
        // tile size scales with zoom and its origin tracks the view, so the grid
        // moves under the cards instead of staying fixed.
        style={
          {
            backgroundSize: `${22 * zoom}px ${22 * zoom}px`,
            backgroundPosition: `${view.x}px ${view.y}px`,
          } as React.CSSProperties
        }
        onPointerDown={editing ? onEditCanvasPointerDown : undefined}
      >
        {editing ? (
          <SchemaEditCanvas
            editor={editor}
            positions={editPositions ?? {}}
            setPositions={setEditPositions}
            view={view}
            wrapRef={wrapRef}
          />
        ) : (
          <>
            <svg
              ref={svgRef}
              className={"map-svg" + (selectMode ? " is-picking" : "")}
              // Fills the viewport; the transform below does all the navigating.
              width="100%"
              height="100%"
              onPointerDown={onCanvasPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={endDrag}
              onPointerCancel={endDrag}
            >
              <defs>
                {/* Soft layered drop shadow for cards (lighter than a CSS filter,
                and serialises into the export filter too). */}
                <filter id="mapCardShadow" x="-20%" y="-20%" width="140%" height="160%">
                  <feDropShadow
                    dx="0"
                    dy="6"
                    stdDeviation="9"
                    floodColor="#000"
                    floodOpacity="0.4"
                  />
                </filter>
              </defs>
              <g transform={`translate(${pan.x},${pan.y}) scale(${zoom})`}>
                {/* Group frames sit behind everything — they are backdrops for
                    the cards they contain, not foreground objects. */}
                <g className="map-groups-layer">
                  {boxes.map((box) => (
                    <GroupFrame
                      key={box.id}
                      box={box}
                      selected={selectedGroup === box.id}
                      renaming={renamingGroup === box.id}
                      onHeaderPointerDown={(e) => onGroupPointerDown(e, box)}
                      onResizePointerDown={(e, handle) => onGroupResizePointerDown(e, box, handle)}
                      onStartRename={() => setRenamingGroup(box.id)}
                      onRename={(name) => renameGroup(box.id, name)}
                      grab={HANDLE / zoom}
                    />
                  ))}
                </g>

                {/* Group arrows: above the frames they join (so a frame's tint
                    doesn't wash them out), below the cards and FK edges, which
                    are the diagram's actual subject. */}
                <g className="map-glinks-layer">
                  {linkModels.map((link) => (
                    <GroupArrow
                      key={link.id}
                      link={link}
                      selected={selectedLink === link.id}
                      onSelectPointerDown={(e) => onLinkPointerDown(e, link.id)}
                      onHandlePointerDown={(e) => onLinkHandlePointerDown(e, link)}
                      onStraighten={() => straightenLink(link.id)}
                    />
                  ))}
                </g>

                {/* Edges first so cards paint over their endpoints. */}
                <g className="map-edges-layer">
                  {orderedEdges.map((edge) => (
                    <Edge
                      key={edge.id}
                      edge={edge}
                      selected={selectedEdge === edge.id}
                      hovered={hoveredEdge === edge.id}
                      bent={Boolean(waypoints[edge.id])}
                      handlers={edgeHandlers}
                    />
                  ))}
                </g>

                {cards.map((card) => (
                  <Card
                    key={card.table}
                    card={card}
                    selected={selected.includes(card.table)}
                    handlers={cardHandlers}
                  />
                ))}

                {/* Arrow-drawing overlay — ABOVE the cards, on purpose: while
                    the tool is armed a frame is one big target, so a click
                    anywhere in it picks the group instead of grabbing whatever
                    card happens to sit under the pointer. */}
                {linkMode ? (
                  <g className="map-glink-pick-layer">
                    {boxes.map((box) => (
                      <LinkTarget
                        key={box.id}
                        end={{ kind: "group", id: box.id }}
                        name={box.name}
                        what="group"
                        color={box.color}
                        x={box.x}
                        y={box.y}
                        w={box.w}
                        h={box.h}
                        rx={14}
                        from={linkFrom}
                        onPick={pickLinkEnd}
                      />
                    ))}
                    {/* Cards go ON TOP of the frames so the more specific
                        target wins: clicking a card aims at that one table,
                        clicking the space around it aims at the whole group. */}
                    {cards.map((card) => (
                      <LinkTarget
                        key={card.table}
                        end={{ kind: "table", id: card.table }}
                        name={card.table}
                        what="table"
                        color={
                          boxes.find((b) => b.tables.includes(card.table))?.color ?? accentColor
                        }
                        x={card.x}
                        y={card.y}
                        w={card.w}
                        h={card.h}
                        rx={11}
                        from={linkFrom}
                        onPick={pickLinkEnd}
                      />
                    ))}
                    {/* The arrow as it would be drawn, following the pointer. */}
                    {linkPreview && linkFromTarget ? (
                      <g
                        className="map-glink is-preview"
                        style={{ "--link-color": linkFromTarget.color } as React.CSSProperties}
                      >
                        <path className="map-glink-path" d={linkPreview.path} />
                        <path className="map-glink-head" d={linkPreview.head} />
                      </g>
                    ) : null}
                  </g>
                ) : null}

                {/* Rubber-band selection rectangle (shift-drag on empty canvas). */}
                {marquee ? (
                  <rect
                    className="map-marquee"
                    x={marquee.x}
                    y={marquee.y}
                    width={marquee.w}
                    height={marquee.h}
                    rx={4}
                  />
                ) : null}

                {/* Cardinality popover on its own top layer — after the cards so
                    it paints above them (a real FK edge only; derived M:N stays
                    auto). */}
                {selectedEdgeModel && !selectedEdgeModel.derived ? (
                  <CardinalityPopover
                    edge={selectedEdgeModel}
                    override={overrides[selectedEdgeModel.id]}
                    onSetCardinality={(kind) => setCardinality(selectedEdgeModel.id, kind)}
                  />
                ) : null}
              </g>
            </svg>
          </>
        )}
      </div>

      {!editing && cards.length > 0 ? (
        <Minimap
          items={minimapItems}
          getViewport={minimapViewport}
          onNavigate={minimapNavigate}
          watch={wrapRef}
        />
      ) : null}

      {/* Grouping bar — floats over the canvas bottom while tables are picked.
          Everything you can do with a pick lives here: frame it as a new group,
          drop it into an existing one, or pull it out of its group. */}
      {!editing && selected.length > 0 ? (
        <div className="map-selection">
          <Icon name="select_all" size={16} style={{ color: "var(--accent)" }} />
          <span className="map-sel-count">
            {t("smap.selectedTables", { count: selected.length })}
          </span>
          <button type="button" className="map-sel-btn primary" onClick={groupSelection}>
            <Icon name="add" size={14} />
            {t("smap.frameAsGroup")}
          </button>
          <button type="button" className="map-sel-btn ghost" onClick={() => setSelected([])}>
            {t("smap.clear")}
          </button>
        </div>
      ) : null}

      {/* Selected-frame bar — the one thing a frame needs beyond drag/resize:
          its colour. Plain HTML at the canvas edge rather than a control on the
          frame itself, which is what the icon row used to be. */}
      {!editing && selectedBox ? (
        <div className="map-selection">
          <span className="map-sel-dot" style={{ background: selectedBox.color }} />
          <span className="map-sel-count">{selectedBox.name}</span>
          <span className="map-sel-label">{t("smap.colour")}</span>
          <div className="map-swatches">
            {swatches.map((c) => (
              <button
                key={c}
                type="button"
                className={
                  "map-swatch" +
                  (c.toLowerCase() === selectedBox.color.toLowerCase() ? " active" : "")
                }
                style={{ background: c }}
                title={c}
                aria-label={t("smap.colourAria", { color: c })}
                aria-pressed={c.toLowerCase() === selectedBox.color.toLowerCase()}
                onClick={() => setGroupColor(selectedBox.id, c)}
              />
            ))}
            {/* Anything else: the platform colour picker, live as you drag it. */}
            <span className="map-swatch-custom" title={t("smap.pickColour")}>
              <input
                type="color"
                value={selectedBox.color}
                aria-label={t("smap.pickColourAria")}
                onChange={(e) => setGroupColor(selectedBox.id, e.currentTarget.value)}
              />
            </span>
          </div>
          <button
            type="button"
            className="map-sel-btn ghost"
            onClick={() => setSelectedGroup(null)}
          >
            {t("smap.done")}
          </button>
        </div>
      ) : null}

      {/* Selected-arrow bar — everything an arrow can be told to do: what it
          says, which way it points, and whether it exists. */}
      {!editing && selectedLinkModel ? (
        <div className="map-selection">
          <span className="map-sel-dot" style={{ background: selectedLinkModel.color }} />
          <span className="map-sel-count">
            {selectedLinkModel.fromName} → {selectedLinkModel.toName}
          </span>
          <input
            // Keyed by arrow so switching selection re-seeds the box; committed
            // on blur/Enter (not per keystroke) so a label can contain spaces.
            key={selectedLinkModel.id}
            className="map-sel-input"
            defaultValue={selectedLinkModel.label}
            placeholder="label this arrow"
            aria-label="Arrow label"
            maxLength={40}
            onBlur={(e) => labelLink(selectedLinkModel.id, e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                labelLink(selectedLinkModel.id, e.currentTarget.value);
                e.currentTarget.blur();
              } else if (e.key === "Escape") {
                e.preventDefault();
                e.currentTarget.value = selectedLinkModel.label;
                e.currentTarget.blur();
              }
            }}
          />
          <button
            type="button"
            className="map-sel-btn"
            title="Point the arrow the other way"
            onClick={() => flipLink(selectedLinkModel.id)}
          >
            <Icon name="swap_horiz" size={14} />
            Flip
          </button>
          <button
            type="button"
            className="map-sel-btn danger"
            title="Delete this arrow (Delete)"
            onClick={() => deleteLink(selectedLinkModel.id)}
          >
            <Icon name="delete" size={14} />
            Delete
          </button>
          <button type="button" className="map-sel-btn ghost" onClick={() => setSelectedLink(null)}>
            Done
          </button>
        </div>
      ) : null}

      {/* Pending-migration bar — floats over the canvas bottom when ≥1 change
          is staged in edit mode. */}
      {editing && editor.pending.length > 0 ? (
        <div className="map-pending">
          {reviewOpen ? (
            <div className="pending-list">
              <div className="pending-list-title">{t("smap.pending")}</div>
              {editor.pending.map((op, i) => (
                <div
                  key={i}
                  data-idx={i}
                  className={
                    "pending-sql-row" +
                    (dragIdx === i ? " dragging" : "") +
                    // Only while a drag is active — otherwise a lingering
                    // dragOverIdx would keep the drop indicator stuck on.
                    (dragIdx !== null && dragOverIdx === i && dragIdx !== i ? " drag-over" : "")
                  }
                >
                  <span
                    className="pending-sql-grip"
                    title={t("smap.dragReorder")}
                    onMouseDown={(e) => startPendingDrag(e, i)}
                  >
                    <Icon name="drag_indicator" size={15} />
                  </span>
                  <pre
                    className={"pending-sql" + (isDestructive(op.sql) ? " destructive" : "")}
                    dangerouslySetInnerHTML={{ __html: highlightSql(op.sql) }}
                  />
                  <button
                    type="button"
                    className="pending-sql-remove"
                    title={t("smap.removeStatement")}
                    onClick={() => editor.unstage(i)}
                  >
                    <Icon name="close" size={13} />
                  </button>
                </div>
              ))}
            </div>
          ) : null}
          <div className="pending-bar-row">
            <Icon name="pending_actions" size={16} style={{ color: "var(--accent)" }} />
            <span className="pending-count">
              {t("smap.pendingCount", { count: editor.pending.length })}
            </span>
            <button
              type="button"
              className="pending-review"
              onClick={() => setReviewOpen((v) => !v)}
            >
              <Icon name={reviewOpen ? "expand_more" : "expand_less"} size={14} />
              {reviewOpen ? t("smap.hideSql") : t("smap.reviewSql")}
            </button>
            <div style={{ flex: 1 }} />
            <Btn variant="text" small onClick={editor.discard}>
              {t("smap.discard")}
            </Btn>
            <Btn
              variant="filled"
              icon="published_with_changes"
              small
              onClick={() => setCommitOpen(true)}
            >
              {t("smap.commitChanges")}
            </Btn>
          </div>
        </div>
      ) : null}

      {commitOpen ? (
        <SchemaCommitModal
          schemaName={schema}
          env={workspace.saved.env}
          envColor={workspace.saved.color ?? ENV_COLOR[workspace.saved.env]}
          statements={editor.pending.map((o) => o.sql)}
          busy={editor.busy}
          onConfirm={() => void editor.commit()}
          onClose={() => setCommitOpen(false)}
        />
      ) : null}

      {/* Export loader — rasterizing/writing a large diagram can take a moment
          (CPU-bound in the backend), so cover the canvas with a branded overlay
          rather than leaving the UI looking idle until the toast fires. */}
      {exporting ? (
        <div className="map-export-overlay" role="status" aria-live="polite">
          <div className="map-export-loader">
            <div className="map-export-logo">
              <BTLogo size={44} blink />
            </div>
            <span className="map-export-label">{t("smap.exporting")}</span>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** A small inline-path icon inside an SVG card (replaces Material Symbols font
 * glyphs so the diagram exports/rasterises without an icon-font dependency). */
function CardIcon({
  icon,
  x,
  y,
  size,
  className,
}: {
  icon: IconPath;
  x: number;
  y: number;
  size: number;
  className?: string;
}) {
  const s = size / 24;
  return <path className={className} d={icon.d} transform={`translate(${x},${y}) scale(${s})`} />;
}

/** One FK edge: visible curve + wide hit-area + endpoints + bend handle. */
const CARDINALITY_OPTIONS: { label: string; kind: CardinalityKind | null }[] = [
  { label: "Auto", kind: null },
  { label: "1:1", kind: "1:1" },
  { label: "1:N", kind: "1:N" },
  { label: "M:N", kind: "M:N" },
];

/** Edge callbacks, keyed by edge id. One stable object for every edge, so the
 *  memo()'d Edge is skipped on renders that change nothing about it. */
interface EdgeHandlers {
  selectDown: (e: React.PointerEvent, id: string) => void;
  hover: (id: string, hovering: boolean) => void;
  handleDown: (e: React.PointerEvent, id: string) => void;
  reset: (id: string) => void;
}

const Edge = memo(function Edge({
  edge,
  selected,
  hovered,
  bent,
  handlers,
}: {
  edge: EdgeModel;
  selected: boolean;
  hovered: boolean;
  bent: boolean;
  handlers: EdgeHandlers;
}) {
  const t = useT();
  const onSelectPointerDown = (e: React.PointerEvent) => handlers.selectDown(e, edge.id);
  const onHoverChange = (hovering: boolean) => handlers.hover(edge.id, hovering);
  const onHandlePointerDown = (e: React.PointerEvent) => handlers.handleDown(e, edge.id);
  const onResetEdge = () => handlers.reset(edge.id);
  return (
    <g
      className={
        "map-edge" +
        (selected ? " is-selected" : "") +
        (hovered ? " is-hovered" : "") +
        (edge.derived ? " is-mn" : "")
      }
      data-edge-id={edge.id}
    >
      {/* Wide transparent hit-area makes the thin curve easy to click/touch, and
          drives the hover glow + raise (the thin path is not directly hovered). */}
      <path
        className="map-edge-hit"
        d={edge.path}
        onPointerDown={onSelectPointerDown}
        onPointerEnter={() => onHoverChange(true)}
        onPointerLeave={() => onHoverChange(false)}
      />
      <path className="map-edge-path" d={edge.path} />
      <circle className="map-edge-dot" cx={edge.sx} cy={edge.sy} r={2} />
      <circle className="map-edge-dot" cx={edge.tx} cy={edge.ty} r={2} />
      {/* Crow's-foot cardinality markers at each endpoint. */}
      <path className="map-edge-foot" d={crowFoot(edge.sx, edge.sy, edge.sOut, edge.childEnd)} />
      <path className="map-edge-foot" d={crowFoot(edge.tx, edge.ty, edge.tOut, edge.parentEnd)} />
      {/* Bend handle: shown when selected or already bent. Drag to bend, double
          -click to straighten (reset). */}
      {selected || bent ? (
        <circle
          className="map-edge-handle"
          cx={edge.mx}
          cy={edge.my}
          r={5}
          role="button"
          tabIndex={0}
          aria-label={t("smap.edgeAria")}
          onPointerDown={onHandlePointerDown}
          onDoubleClick={onResetEdge}
        />
      ) : null}
    </g>
  );
});

/**
 * Cardinality override popover for the selected FK edge (1:1 / 1:N / M:N /
 * Auto). Rendered in its OWN layer *above* the cards — a foreignObject left
 * inside the edge layer paints under any card the edge passes behind, hiding
 * the buttons (see the layer order in the main SVG).
 */
function CardinalityPopover({
  edge,
  override,
  onSetCardinality,
}: {
  edge: EdgeModel;
  override: CardinalityKind | undefined;
  onSetCardinality: (kind: CardinalityKind | null) => void;
}) {
  const t = useT();
  return (
    <foreignObject x={edge.mx - 78} y={edge.my + 12} width={156} height={26}>
      <div className="map-card-pop" onPointerDown={(e) => e.stopPropagation()}>
        {CARDINALITY_OPTIONS.map((o) => {
          const active = (override ?? null) === o.kind;
          return (
            <button
              key={o.label}
              type="button"
              className={"map-card-pop-btn" + (active ? " active" : "")}
              onClick={() => onSetCardinality(o.kind)}
            >
              {o.kind === null ? t("smap.card.auto") : o.label}
            </button>
          );
        })}
      </div>
    </foreignObject>
  );
}

/**
 * One click target while arrow-drawing is armed: a transparent-ish rectangle
 * over a group frame or a table card. Drawn above everything so the whole thing
 * is one target — a click lands on what it looks like it lands on, instead of
 * being stolen by a card header or a frame grip underneath.
 */
function LinkTarget({
  end,
  name,
  what,
  color,
  x,
  y,
  w,
  h,
  rx,
  from,
  onPick,
}: {
  end: LinkEnd;
  name: string;
  /** Word for this target in its tooltip. */
  what: "group" | "table";
  color: string;
  x: number;
  y: number;
  w: number;
  h: number;
  rx: number;
  /** The source already picked, if any. */
  from: LinkEnd | null;
  onPick: (end: LinkEnd) => void;
}) {
  const isFrom = from ? sameEnd(from, end) : false;
  return (
    <rect
      className={"map-glink-pick" + (isFrom ? " is-from" : "")}
      style={{ "--group-color": color } as React.CSSProperties}
      x={x}
      y={y}
      width={w}
      height={h}
      rx={rx}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.stopPropagation();
        e.preventDefault();
        onPick(end);
      }}
    >
      <title>
        {isFrom
          ? `${name} — click what the arrow points at`
          : from
            ? `Draw the arrow to this ${what}`
            : `Start an arrow from this ${what}`}
      </title>
    </rect>
  );
}

/** Advance width of one 11px JetBrains Mono character — an arrow's caption pill
 *  is measured from its text, since SVG can't size a rect to a text node. */
const LABEL_CHAR_W = 6.7;
/** Longest caption drawn on an arrow (the stored label is capped at 40). */
const LABEL_MAX = 28;
/** How far below the curve a labelled arrow's bend handle sits, so the handle
 *  and the caption pill don't cover each other. */
const LABEL_HANDLE_DROP = 17;

/**
 * One group-to-group arrow: the curve, a filled head at the target, an optional
 * caption pill at the midpoint, and (when selected or already bent) the bend
 * handle.
 *
 * The arrow wears its SOURCE group's colour — `--link-color`, set inline from
 * the model the way a frame sets `--group-color` — so an arrow reads as leaving
 * that domain, and so the live canvas and the standalone export agree without
 * re-deriving anything.
 */
function GroupArrow({
  link,
  selected,
  onSelectPointerDown,
  onHandlePointerDown,
  onStraighten,
}: {
  link: GroupLinkModel;
  selected: boolean;
  onSelectPointerDown: (e: React.PointerEvent) => void;
  onHandlePointerDown: (e: React.PointerEvent) => void;
  onStraighten: () => void;
}) {
  const style = { "--link-color": link.color } as React.CSSProperties;
  const label = link.label ? truncate(link.label, LABEL_MAX) : "";
  const labelW = label.length * LABEL_CHAR_W + 14;
  const handleY = label ? link.my + LABEL_HANDLE_DROP : link.my;
  return (
    <g
      className={"map-glink" + (selected ? " is-selected" : "")}
      style={style}
      data-link-id={link.id}
    >
      <title>{`${link.fromName} → ${link.toName}${label ? ` · ${label}` : ""}`}</title>
      {/* Wide transparent stroke so the thin curve is easy to click (§1.5). */}
      <path className="map-glink-hit" d={link.path} onPointerDown={onSelectPointerDown} />
      <path className="map-glink-path" d={link.path} />
      <path className="map-glink-head" d={link.head} />
      <circle className="map-glink-tail" cx={link.sx} cy={link.sy} r={3} />
      {label ? (
        <>
          <rect
            className="map-glink-label-bg"
            x={link.mx - labelW / 2}
            y={link.my - 9}
            width={labelW}
            height={18}
            rx={6}
          />
          <text
            className="map-glink-label"
            x={link.mx}
            y={link.my}
            textAnchor="middle"
            dominantBaseline="central"
          >
            {label}
          </text>
        </>
      ) : null}
      {selected || link.bent ? (
        <circle
          className="map-glink-handle"
          cx={link.mx}
          cy={handleY}
          r={5}
          role="button"
          tabIndex={0}
          aria-label={`Drag to bend the arrow from ${link.fromName} to ${link.toName}; double-click to straighten`}
          onPointerDown={onHandlePointerDown}
          onDoubleClick={onStraighten}
        />
      ) : null}
    </g>
  );
}

/** The eight resize grips of a frame, as unit offsets of its box. */
const GROUP_HANDLES: { id: ResizeHandle; fx: number; fy: number; cursor: string }[] = [
  { id: "nw", fx: 0, fy: 0, cursor: "nwse-resize" },
  { id: "n", fx: 0.5, fy: 0, cursor: "ns-resize" },
  { id: "ne", fx: 1, fy: 0, cursor: "nesw-resize" },
  { id: "e", fx: 1, fy: 0.5, cursor: "ew-resize" },
  { id: "se", fx: 1, fy: 1, cursor: "nwse-resize" },
  { id: "s", fx: 0.5, fy: 1, cursor: "ns-resize" },
  { id: "sw", fx: 0, fy: 1, cursor: "nesw-resize" },
  { id: "w", fx: 0, fy: 0.5, cursor: "ew-resize" },
];

/** Advance width of one 12px JetBrains Mono character. SVG can't size a rect to
 *  its text, so the title bar is measured from the label instead. */
const NAME_CHAR_W = 7.2;

/**
 * One group's frame: a tinted rounded rectangle with a title bar, drawn behind
 * the cards it contains.
 *
 * ALL SVG, ON PURPOSE. The first cut put the title bar in a <foreignObject>;
 * WebKit paints any element inside a foreignObject that makes its own layer
 * (anything with opacity < 1) at the page origin instead of inside the SVG
 * transform, which stranded the header's controls in the canvas corner. The
 * only HTML left is the rename <input>, and only while it is open.
 *
 * The frame's interior is transparent to pointers so panning and card drags
 * inside a group still work; the title bar moves it and the eight edge/corner
 * grips resize it.
 */
function GroupFrame({
  box,
  selected,
  renaming,
  onHeaderPointerDown,
  onResizePointerDown,
  onStartRename,
  onRename,
  grab,
}: {
  box: GroupBox;
  selected: boolean;
  renaming: boolean;
  onHeaderPointerDown: (e: React.PointerEvent) => void;
  onResizePointerDown: (e: React.PointerEvent, handle: ResizeHandle) => void;
  onStartRename: () => void;
  onRename: (name: string) => void;
  /** Grab-band width in world units (screen pixels ÷ zoom). */
  grab: number;
}) {
  const t = useT();
  const style = { "--group-color": box.color } as React.CSSProperties;
  const label = truncate(box.name, 28);
  const count = String(box.tables.length);
  const nameW = label.length * NAME_CHAR_W;
  const headW = Math.max(60, Math.min(box.w - 16, 22 + nameW + count.length * 7));
  // Wider than the pill while editing (names get longer as you type), but never
  // wider than the frame it sits in.
  const editW = Math.min(180, Math.max(120, box.w - 16));
  const hx = box.x + 8;
  const hy = box.y + (GROUP_PAD_TOP - GROUP_HEAD_H) / 2;
  const cy = hy + GROUP_HEAD_H / 2;
  return (
    <g
      className={"map-group" + (selected ? " is-selected" : "")}
      style={style}
      data-group-id={box.id}
    >
      <rect className="map-group-box" x={box.x} y={box.y} width={box.w} height={box.h} rx={14} />

      {/* Edge + corner grips. Transparent bands straddling the border, so the
          frame is grabbable anywhere along its outline. */}
      {GROUP_HANDLES.map((h) => (
        <rect
          key={h.id}
          className={"map-group-grip grip-" + h.id}
          x={box.x + h.fx * box.w - (h.fx === 0.5 ? box.w / 2 - grab : grab / 2)}
          y={box.y + h.fy * box.h - (h.fy === 0.5 ? box.h / 2 - grab : grab / 2)}
          width={h.fx === 0.5 ? Math.max(4, box.w - 2 * grab) : grab}
          height={h.fy === 0.5 ? Math.max(4, box.h - 2 * grab) : grab}
          style={{ cursor: h.cursor }}
          onPointerDown={(e) => onResizePointerDown(e, h.id)}
        />
      ))}
      {/* Corner pips, shown while the frame is selected, so the grips read as
          handles rather than invisible hot zones. */}
      {selected
        ? GROUP_HANDLES.filter((h) => h.fx !== 0.5 && h.fy !== 0.5).map((h) => (
            <rect
              key={h.id}
              className="map-group-pip"
              x={box.x + h.fx * box.w - 3.5}
              y={box.y + h.fy * box.h - 3.5}
              width={7}
              height={7}
              rx={2}
            />
          ))
        : null}

      {/* Title bar. While renaming, the input IS the title bar — same box, same
          colours — rather than a second control laid over it. */}
      {renaming ? (
        <foreignObject x={hx} y={hy} width={editW} height={GROUP_HEAD_H}>
          <input
            className="map-group-input"
            defaultValue={box.name}
            autoFocus
            aria-label={t("smap.groupAria")}
            onPointerDown={(e) => e.stopPropagation()}
            onBlur={(e) => onRename(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") onRename(e.currentTarget.value);
              else if (e.key === "Escape") {
                e.preventDefault();
                onRename(box.name);
              }
            }}
          />
        </foreignObject>
      ) : (
        <>
          <rect
            className="map-group-head"
            x={hx}
            y={hy}
            width={headW}
            height={GROUP_HEAD_H}
            rx={7}
            onPointerDown={onHeaderPointerDown}
            onDoubleClick={onStartRename}
          >
            <title>{t("smap.groupDrag")}</title>
          </rect>
          <text className="map-group-name" x={hx + 10} y={cy} dominantBaseline="central">
            {label}
          </text>
          <text
            className="map-group-count"
            x={hx + headW - 9}
            y={cy}
            textAnchor="end"
            dominantBaseline="central"
          >
            {count}
          </text>
        </>
      )}
    </g>
  );
}

/** One table card, rendered as an SVG group. */
/** Card callbacks, keyed by table. One stable object for every card, so the
 *  memo()'d Card is skipped on renders that change nothing about it. */
interface CardHandlers {
  headerDown: (e: React.PointerEvent, table: string) => void;
  resizeDown: (e: React.PointerEvent, table: string) => void;
  open: (table: string) => void;
}

const Card = memo(function Card({
  card,
  selected,
  handlers,
}: {
  card: CardModel;
  selected: boolean;
  handlers: CardHandlers;
}) {
  const t = useT();
  const onHeaderPointerDown = (e: React.PointerEvent) => handlers.headerDown(e, card.table);
  const onResizePointerDown = (e: React.PointerEvent) => handlers.resizeDown(e, card.table);
  const onOpen = () => handlers.open(card.table);
  const { x, y, w, h, shownColumns, hiddenCount } = card;
  // Truncation budgets scale with width (widen-only), so a resized card reveals
  // more of long table/column names rather than just adding whitespace. The
  // baseline char counts hold at the default CARD_W.
  const wr = w / CARD_W;
  const nameMax = Math.round(18 * wr);
  const colNameMax = Math.round(16 * wr);
  const colTypeMax = Math.round(12 * wr);
  return (
    // The whole card is the grab handle, not just its header: with several
    // cards picked, hunting for title bars to move the set is needless work.
    // Children that mean something else — the open button, the resize strip —
    // stop the event themselves, and the header's own handler stops propagation
    // so a header grab never starts the move twice.
    <g
      className={"map-card" + (selected ? " is-selected" : "")}
      transform={`translate(${x},${y})`}
      onPointerDown={onHeaderPointerDown}
    >
      <rect
        className="map-card-box"
        x={0}
        y={0}
        width={w}
        height={h}
        rx={11}
        filter="url(#mapCardShadow)"
      />
      {/* Header — grab handle (drag), table icon, name, open btn. */}
      <g className="map-card-head" onPointerDown={onHeaderPointerDown}>
        {/* One shape, top corners rounded and bottom square. Two overlapping
            rects would paint the overlap twice, which shows as a band once a
            glass material makes the header fill translucent. */}
        <path
          className="map-card-head-bg"
          d={`M0 ${HEAD_H}V11A11 11 0 0 1 11 0H${w - 11}A11 11 0 0 1 ${w} 11V${HEAD_H}Z`}
        />
        <line className="map-card-head-rule" x1={0} y1={HEAD_H} x2={w} y2={HEAD_H} />
        <CardIcon className="map-card-icon" icon={ICON_TABLE} x={9} y={HEAD_H / 2 - 7} size={14} />
        <text className="map-card-name" x={30} y={HEAD_H / 2} dominantBaseline="central">
          {truncate(card.table, nameMax)}
        </text>
        {/* open-in-new — SVG button with its own click handler. */}
        <g
          className="map-card-open"
          role="button"
          tabIndex={0}
          aria-label={t("smap.openTable", { table: card.table })}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={onOpen}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              onOpen();
            }
          }}
        >
          <rect
            className="map-card-open-hit"
            x={w - 24}
            y={HEAD_H / 2 - 10}
            width={20}
            height={20}
            rx={5}
          />
          <CardIcon
            className="map-card-open-icon"
            icon={ICON_OPEN}
            x={w - 20.5}
            y={HEAD_H / 2 - 6.5}
            size={13}
          />
        </g>
      </g>

      {/* Column rows. */}
      {shownColumns.map((col, i) => {
        const ry = HEAD_H + CARD_PAD_T + i * ROW_H;
        const cy = ry + ROW_H / 2;
        return (
          <g key={col.name} className="map-card-row">
            {col.pk ? (
              <CardIcon
                className="map-col-icon map-col-pk"
                icon={ICON_KEY}
                x={4}
                y={cy - 5.5}
                size={11}
              />
            ) : col.fk ? (
              <CardIcon
                className="map-col-icon map-col-fk"
                icon={ICON_LINK}
                x={4}
                y={cy - 5.5}
                size={11}
              />
            ) : null}
            <text
              className={"map-col-name" + (col.fk ? " is-fk" : "")}
              x={26}
              y={cy}
              dominantBaseline="central"
            >
              {truncate(col.name, colNameMax)}
            </text>
            <text
              className="map-col-type"
              x={w - 10}
              y={cy}
              textAnchor="end"
              dominantBaseline="central"
            >
              {truncate(col.dataType.toLowerCase(), colTypeMax)}
            </text>
          </g>
        );
      })}
      {hiddenCount > 0 ? (
        <text
          className="map-col-more"
          x={26}
          y={HEAD_H + CARD_PAD_T + shownColumns.length * ROW_H + ROW_H / 2}
          dominantBaseline="central"
        >
          {t("smap.moreColumns", { count: hiddenCount })}
        </text>
      ) : null}

      {/* Right-edge resize handle (widen-only). A transparent hit strip
          straddling the card's right border, below the header so it never
          conflicts with the header drag or the open button. The thin visible
          grip appears on hover (CSS). */}
      <g className="map-card-resize" onPointerDown={onResizePointerDown}>
        <rect className="map-card-resize-hit" x={w - 5} y={HEAD_H} width={10} height={h - HEAD_H} />
        <line className="map-card-resize-grip" x1={w} y1={HEAD_H + 6} x2={w} y2={h - 6} />
      </g>
    </g>
  );
});

/** A group name reduced to a filename-safe slug for the default export name. */
function fileSlug(s: string): string {
  return (
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "group"
  );
}

/** Truncate a label to `max` chars with an ellipsis (SVG has no text-overflow). */
function truncate(s: string, max: number): string {
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}
