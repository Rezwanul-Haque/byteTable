// Workspace rail — ported from the prototype's rail.jsx WorkspaceRail (spec
// §3.1): logo, hairline separator, one tile per open workspace, dashed "+"
// add tile, spacer, donate button. Right-clicking a tile opens the edit
// popover (rename / recolor / close); dragging one, or ⌥↑/⌥↓ on it, reorders
// the rail. The donate button calls the `onDonate`
// prop — App.tsx opens the DonateModal with it.

import { useCallback, useEffect, useRef, useState } from "react";
import type {
  CSSProperties,
  KeyboardEvent as ReactKeyboardEvent,
  PointerEvent as ReactPointerEvent,
} from "react";
import { createPortal } from "react-dom";

import type { BadgeEngine } from "../../../shared/types";
import { useT } from "../../../shared/i18n/useT";
import { BTLogo } from "../../../shared/ui/BTLogo";
import { dropWordSelection } from "../../../shared/ui/dropWordSelection";
import { Icon } from "../../../shared/ui/Icon";
import { InfoHint } from "../../../shared/ui/InfoHint";
import { useToast } from "../../../shared/ui/toastContext";
import { railDrop, railSiblings } from "../railOrder";
import { SCOPE_NOUN_KEYS, scopeNoun, scopeNounTitle } from "../scopes";
import { selectShowConnect, useWorkspacesStore, WORKSPACE_COLORS } from "../state";
import { guardWorkspaceClose } from "../../notebooks/state";
import { isDataFileWorkspace, workspaceBadge, type Workspace } from "../types";
import "./Rail.css";

// Tile chip/tooltip engine names — prototype ui.jsx ENGINE_META (label +
// short only). The rail's chip is neutral (--bg3 under --text-dim, see
// Rail.css) because the tile around it already carries the WORKSPACE colour,
// so it has no use for the engine tints in shared/ui/engineMeta. A private
// copy, as the prototype had it.
const ENGINE_META = {
  sqlite: { label: "SQLite", short: "SQ" },
  mysql: { label: "MySQL", short: "My" },
  postgres: { label: "PostgreSQL", short: "Pg" },
  mssql: { label: "SQL Server", short: "MSS" },
  redis: { label: "Redis", short: "Rd" },
  dynamodb: { label: "DynamoDB", short: "Dy" },
  mongodb: { label: "MongoDB", short: "Mg" },
  cassandra: { label: "Cassandra", short: "Cs" },
  clickhouse: { label: "ClickHouse", short: "CH" },
  typesense: { label: "Typesense", short: "Ts" },
  consul: { label: "Consul", short: "Cl" },
  minio: { label: "MinIO", short: "Mi" },
  s3: { label: "Amazon S3", short: "S3" },
  r2: { label: "Cloudflare R2", short: "R2" },
  elasticsearch: { label: "Elasticsearch", short: "Es" },
  // Not an engine: the M35 data-file workspace.
  csv: { label: "Data file", short: "Cv" },
} as const satisfies Record<BadgeEngine, { label: string; short: string }>;

// Ported from rail.jsx wsInitials: two characters from the workspace name —
// first letters of the first two words ("_-" count as separators), or the
// first two characters of a single-word name.
function wsInitials(name: string): string {
  const parts = name.replace(/[_-]+/g, " ").trim().split(/\s+/);
  if (parts.length >= 2)
    return ((parts[0] ?? "").charAt(0) + (parts[1] ?? "").charAt(0)).toUpperCase();
  return name.slice(0, 2).toUpperCase();
}

/** Pointer travel before a press on a tile counts as a drag, not a click. */
const DRAG_THRESHOLD_PX = 5;
/** Dragging this close to the list's top or bottom edge scrolls it. */
const DRAG_SCROLL_EDGE_PX = 24;

interface TileDrag {
  id: string;
  /** Pointer position, for the tile that follows it. */
  x: number;
  y: number;
  /** Insertion line offset inside the list; null when the drop is a no-op. */
  lineY: number | null;
}

interface EditPop {
  id: string;
  y: number;
}

// i18n helpers for the scope nouns: the raw English noun from scopes.ts is the
// fallback; known nouns translate through their keys.
type RailWsEngine = Parameters<typeof scopeNoun>[0];
type T = ReturnType<typeof useT>;

function scopeNounLabel(engine: RailWsEngine, t: T): string {
  const raw = scopeNoun(engine);
  if (!raw) return t("ws.noun.schema");
  return SCOPE_NOUN_KEYS[raw] ? t(SCOPE_NOUN_KEYS[raw]!.noun) : raw;
}

function scopeNounLabelTitle(engine: RailWsEngine, t: T): string {
  const raw = scopeNounTitle(engine);
  if (!raw) return t("ws.noun.schemaTitle");
  return SCOPE_NOUN_KEYS[raw] ? t(SCOPE_NOUN_KEYS[raw]!.title) : raw;
}

interface RailProps {
  /** Donate button click — opens the donate modal. */
  onDonate: () => void;
  /** True when a newer release was found — shows the update button. */
  updateAvailable?: boolean;
  /** True when the available version was skipped — the button shows static
   *  (no pulse / dot) instead of animated, but stays visible + clickable. */
  updateSkipped?: boolean;
  /** Update button click — re-opens the update modal. */
  onUpdate?: () => void;
  /** Version label click — opens the About modal. */
  onAbout?: () => void;
  /** Settings gear click — opens the Settings modal (⌘,/Ctrl+,). */
  onSettings?: () => void;
  /** Clock click — opens the scheduled-queries manager (M41). Belongs on the
   *  rail rather than only in the Query menu because a schedule names its own
   *  connection: it runs, and is worth checking on, with no workspace open. */
  onSchedules?: () => void;
  /** Active schedules whose latest run is failing — a count badge on the
   *  clock, so a check that broke overnight is visible without opening it. */
  schedulesFailing?: number;
  /** Bug button click — opens the Report an issue modal (M24). */
  onReportIssue?: () => void;
  /** Running app version (no leading `v`), shown under the donate button. */
  version?: string;
}

export function Rail({
  onDonate,
  updateAvailable,
  updateSkipped,
  onUpdate,
  onAbout,
  onSettings,
  onSchedules,
  schedulesFailing = 0,
  onReportIssue,
  version,
}: RailProps) {
  const workspaces = useWorkspacesStore((state) => state.workspaces);
  const activeWorkspaceId = useWorkspacesStore((state) => state.activeWorkspaceId);
  const setActive = useWorkspacesStore((state) => state.setActive);
  const startAdding = useWorkspacesStore((state) => state.startAdding);
  const renameWorkspace = useWorkspacesStore((state) => state.renameWorkspace);
  const recolorWorkspace = useWorkspacesStore((state) => state.recolorWorkspace);
  const closeWorkspace = useWorkspacesStore((state) => state.closeWorkspace);
  const keepWorkspace = useWorkspacesStore((state) => state.keepWorkspace);
  const setWorkspaceReadOnly = useWorkspacesStore((state) => state.setWorkspaceReadOnly);
  const moveWorkspace = useWorkspacesStore((state) => state.moveWorkspace);
  const toast = useToast();
  const t = useT();

  // Prototype `showConnect`: the "+" tile lights up and no workspace tile
  // renders active while the connect screen is showing.
  const showConnect = useWorkspacesStore(selectShowConnect);

  const [editPop, setEditPop] = useState<EditPop | null>(null);
  const [drag, setDrag] = useState<TileDrag | null>(null);
  // Set once a press becomes a drag, so the click that trails the release does
  // not also switch workspace. Cleared by the next press.
  const draggedRef = useRef(false);
  const [draftName, setDraftName] = useState("");
  const listRef = useRef<HTMLDivElement | null>(null);
  // The tile that opened the popover — focus returns to it on close so
  // keyboard users aren't dropped at the document root.
  const openerRef = useRef<HTMLButtonElement | null>(null);

  const closeEdit = useCallback(() => {
    setEditPop(null);
    openerRef.current?.focus();
  }, []);

  // Outside mousedown closes the popover (prototype rail.jsx); Escape closes
  // it too, even when focus has left the name input. Resizing the window or
  // scrolling the tile list would leave the fixed-position popover detached
  // from its tile, so those close it as well.
  useEffect(() => {
    if (!editPop) return;
    const onDown = (event: MouseEvent) => {
      // The trigger is excluded alongside the popover — matching the sidebar's
      // schema popover, which lists `.schema-btn` for the same reason. Without
      // it the ⋯ button could never CLOSE the popover: mousedown counted as an
      // outside press and closed it, then the button's own click reopened it,
      // so a second click just made it flicker and stay open.
      if (event.target instanceof Element && event.target.closest(".ws-edit-pop, .ws-tile-opts"))
        return;
      closeEdit();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      closeEdit();
    };
    const onMove = () => closeEdit();
    const list = listRef.current;
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onMove);
    list?.addEventListener("scroll", onMove);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onMove);
      list?.removeEventListener("scroll", onMove);
    };
  }, [editPop, closeEdit]);

  // If the popover's workspace disappears out from under it (e.g. closed
  // elsewhere), drop the popover rather than render against stale state —
  // the render-time state adjustment React recommends over an effect.
  if (editPop && !workspaces.some((ws) => ws.id === editPop.id)) {
    setEditPop(null);
  }

  const openEdit = (tile: HTMLButtonElement, ws: Workspace) => {
    const rect = tile.getBoundingClientRect();
    openerRef.current = tile;
    setDraftName(ws.name);
    // Popover is position: fixed at left 62px; clamp so its ~280px body
    // never extends past the bottom of the window (prototype formula) and
    // its top never leaves the viewport.
    setEditPop({ id: ws.id, y: Math.max(8, Math.min(rect.top, window.innerHeight - 280)) });
  };

  // Keyboard path to the context-menu popover: Shift+F10 or the dedicated
  // ContextMenu key, matching native menu conventions.
  const onTileKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, ws: Workspace) => {
    if ((event.shiftKey && event.key === "F10") || event.key === "ContextMenu") {
      event.preventDefault();
      openEdit(event.currentTarget, ws);
      return;
    }
    // Keyboard counterpart of dragging the tile.
    if (event.altKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
      event.preventDefault();
      const tile = event.currentTarget;
      const from = railSiblings(workspaces, ws.id).indexOf(ws.id);
      moveWorkspace(ws.id, from + (event.key === "ArrowUp" ? -1 : 1));
      requestAnimationFrame(() => tile.scrollIntoView({ block: "nearest" }));
    }
  };

  // Drag a tile to reorder. Pointer events rather than HTML5 drag-and-drop,
  // which Tauri's window-level drop handling interferes with (see ConnectScreen).
  const onTilePointerDown = (event: ReactPointerEvent<HTMLButtonElement>, ws: Workspace) => {
    draggedRef.current = false;
    // Ctrl-press is macOS's right-click; its menu can swallow the pointerup.
    if (event.button !== 0 || event.ctrlKey) return;
    const tile = event.currentTarget;
    const origin = { x: event.clientX, y: event.clientY };
    let started = false;
    let to: number | null = null;

    const move = (ev: PointerEvent) => {
      // The release happened somewhere that never reported it.
      if (ev.buttons === 0) return finish(false);
      if (!started) {
        if (Math.hypot(ev.clientX - origin.x, ev.clientY - origin.y) < DRAG_THRESHOLD_PX) return;
        started = true;
        draggedRef.current = true;
        tile.setPointerCapture(ev.pointerId);
      }
      const list = listRef.current;
      if (!list) return;
      const box = list.getBoundingClientRect();
      if (ev.clientY < box.top + DRAG_SCROLL_EDGE_PX) list.scrollTop -= 8;
      else if (ev.clientY > box.bottom - DRAG_SCROLL_EDGE_PX) list.scrollTop += 8;

      // Read from the store, not this render's closure: a workspace can open or
      // close while the drag is in progress.
      const current = useWorkspacesStore.getState().workspaces;
      const siblings = railSiblings(current, ws.id);
      const rects = new Map(
        [...list.querySelectorAll<HTMLElement>("[data-ws-id]")].map((el) => [
          el.dataset.wsId,
          el.getBoundingClientRect(),
        ]),
      );
      const spans = siblings.map((id) => {
        // Children follow their parent, so the block ends at the last of them.
        const last = current.filter((w) => w.id === id || w.parentId === id).at(-1);
        return { top: rects.get(id)?.top ?? 0, bottom: rects.get(last?.id)?.bottom ?? 0 };
      });
      const from = siblings.indexOf(ws.id);
      const drop = from < 0 ? null : railDrop(spans, from, ev.clientY);
      to = drop?.to ?? null;
      setDrag({
        id: ws.id,
        x: ev.clientX,
        y: ev.clientY,
        lineY: drop ? Math.max(1, drop.lineY - box.top + list.scrollTop) : null,
      });
    };
    const finish = (commit: boolean) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("keydown", onKey);
      setDrag(null);
      if (commit && to !== null) moveWorkspace(ws.id, to);
    };
    const up = () => finish(true);
    const cancel = () => finish(false);
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape" || !started) return;
      ev.preventDefault(); // cancels the drag, not full screen
      finish(false);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("keydown", onKey);
  };

  const dragWs = drag ? (workspaces.find((ws) => ws.id === drag.id) ?? null) : null;
  // Schema tiles travelling along with a dragged connection.
  const dragChildren = dragWs ? workspaces.filter((ws) => ws.parentId === dragWs.id).length : 0;
  const editingWs = editPop ? (workspaces.find((ws) => ws.id === editPop.id) ?? null) : null;

  return (
    // data-tauri-drag-region: the non-interactive rail chrome (background,
    // logo, spacer) drags the frameless window — Tauri only starts a drag
    // when the mousedown target itself carries the attribute, so the tiles
    // and buttons stay interactive.
    <nav className="rail" data-tauri-drag-region>
      <button
        type="button"
        className="rail-logo"
        // Same affordance as the title-bar wordmark, so it shares its label.
        title={t("uix.titlebar.openTooltip")}
        onClick={startAdding}
      >
        <BTLogo size={22} accent="var(--accent)" fg="var(--text)" />
      </button>
      <div className="rail-sep" />

      <div className="rail-list" ref={listRef}>
        {workspaces.map((ws) => {
          const isActive = ws.id === activeWorkspaceId && !showConnect;
          const menuOpen = editPop?.id === ws.id;
          const isChild = Boolean(ws.parentId);
          // The spine keeps the PARENT's colour even though the tile has its
          // own: consecutive segments overlap by design (see Rail.css), so
          // colouring them per child would stack mismatched colours and the
          // trunk would show whichever child happened to render last.
          const spineColor = isChild
            ? (workspaces.find((w) => w.id === ws.parentId)?.color ?? ws.color)
            : ws.color;
          return (
            // M32: a schema sub-workspace renders as a compact child tile with
            // a connector spine. `ws-child-last` is deliberately NOT emitted —
            // the spine's geometry (see Rail.css) makes it unnecessary, and the
            // prototype's copy of that class has no CSS behind it.
            <div
              key={ws.id}
              data-ws-id={ws.id}
              className={
                "ws-tile-wrap" +
                (isChild ? " ws-child" : "") +
                (drag && (drag.id === ws.id || drag.id === ws.parentId) ? " dragging" : "")
              }
            >
              {isChild ? (
                <span className="ws-spine" style={{ background: spineColor }} aria-hidden="true" />
              ) : null}
              <button
                type="button"
                className={
                  "ws-tile" +
                  (isChild ? " schema" : "") +
                  (ws.temp ? " temp" : "") +
                  (isActive ? " active" : "") +
                  (menuOpen ? " menu-open" : "")
                }
                style={{ "--ws-color": ws.color } as CSSProperties}
                onPointerDown={(event) => onTilePointerDown(event, ws)}
                onClick={(event) => {
                  // `detail` is 0 for a keyboard click, which no drag precedes.
                  if (draggedRef.current && event.detail !== 0) return;
                  // ⌘/Ctrl-click keeps a temporary workspace; a plain click
                  // always just focuses, so the gesture can never be hit by
                  // accident.
                  if ((event.metaKey || event.ctrlKey) && ws.temp) {
                    keepWorkspace(ws.id);
                    toast(t("ws.rail.keptToast"), "ok");
                    return;
                  }
                  setActive(ws.id);
                }}
                onContextMenu={(event) => {
                  event.preventDefault();
                  dropWordSelection(event.currentTarget);
                  openEdit(event.currentTarget, ws);
                }}
                onKeyDown={(event) => onTileKeyDown(event, ws)}
                aria-label={ws.name}
                aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
                aria-current={isActive ? "true" : undefined}
                title={
                  isChild
                    ? scopeNounLabel(ws.saved.engine, t) +
                      " " +
                      ws.name +
                      " " +
                      (ws.temp ? t("ws.rail.tileTempSuffix") : t("ws.rail.tileKeptSuffix"))
                    : ws.name +
                      " · " +
                      // Engine names stay as-is; the csv badge is not an engine.
                      (workspaceBadge(ws) === "csv"
                        ? t("ws.rail.dataFile")
                        : ENGINE_META[workspaceBadge(ws)].label)
                }
              >
                {isChild ? (
                  <>
                    <Icon name="schema" size={13} className="ws-tile-schema-ic" />
                    <span className="ws-tile-schema-name">{ws.name.slice(0, 6)}</span>
                  </>
                ) : (
                  <>
                    <span className="ws-tile-initials">{wsInitials(ws.name)}</span>
                    <span className="ws-tile-engine">{ENGINE_META[workspaceBadge(ws)].short}</span>
                  </>
                )}
              </button>
              {/* Hover (or focus) reveals a three-dot button that opens the edit
                  popover — the discoverable path alongside right-click. */}
              <button
                type="button"
                className="ws-tile-opts"
                aria-haspopup="dialog"
                aria-expanded={menuOpen}
                onClick={(event) => {
                  // Toggle for THIS tile; another tile's button switches the
                  // popover over to it rather than closing.
                  if (menuOpen) {
                    closeEdit();
                    return;
                  }
                  openEdit(event.currentTarget, ws);
                }}
                title={
                  isChild
                    ? t("ws.rail.scopeOptions", { noun: scopeNounLabelTitle(ws.saved.engine, t) })
                    : t("ws.rail.edit")
                }
                aria-label={t("ws.rail.editAria", { name: ws.name })}
              >
                <Icon name="more_horiz" size={14} />
              </button>
            </div>
          );
        })}
        <button
          type="button"
          className={"ws-add" + (showConnect ? " active" : "")}
          onClick={startAdding}
          title={t("ws.rail.new")}
        >
          <Icon name="add" size={20} />
        </button>
        {drag && drag.lineY !== null ? (
          <div className="ws-drop-line" style={{ top: drag.lineY }} aria-hidden="true" />
        ) : null}
      </div>

      <div className="rail-spacer" data-tauri-drag-region />

      {onSettings ? (
        <button
          type="button"
          className="rail-settings"
          onClick={onSettings}
          title={t("ws.rail.settings")}
          aria-label={t("menu.file.settings")}
        >
          <Icon name="settings" size={20} />
        </button>
      ) : null}

      {onSchedules ? (
        <button
          type="button"
          className="rail-schedules"
          onClick={onSchedules}
          title={
            schedulesFailing > 0
              ? t("ws.rail.schedulesFailing", { count: schedulesFailing })
              : t("ws.rail.schedules")
          }
          aria-label={
            schedulesFailing > 0
              ? `${t("ws.rail.schedules")} — ${t("ws.rail.schedulesFailing", { count: schedulesFailing })}`
              : t("ws.rail.schedules")
          }
        >
          <Icon name="schedule" size={20} />
          {schedulesFailing > 0 ? (
            <span className="rail-schedules-badge" aria-hidden="true">
              {schedulesFailing > 9 ? "9+" : schedulesFailing}
            </span>
          ) : null}
        </button>
      ) : null}

      {onReportIssue ? (
        <button
          type="button"
          className="rail-bug"
          onClick={onReportIssue}
          title={t("ws.rail.report")}
          aria-label={t("ws.rail.report")}
        >
          <Icon name="bug_report" size={20} />
        </button>
      ) : null}

      {updateAvailable ? (
        <button
          type="button"
          className={"rail-update" + (updateSkipped ? " skipped" : "")}
          onClick={onUpdate}
          title={updateSkipped ? t("ws.rail.updateSkipped") : t("ws.rail.updateAvailable")}
        >
          <Icon name="arrow_circle_up" size={20} fill={1} />
          {updateSkipped ? null : <span className="rail-update-dot" />}
        </button>
      ) : null}

      <button type="button" className="rail-donate" onClick={onDonate} title={t("ws.rail.support")}>
        <svg
          className="coffee-icon"
          width="22"
          height="22"
          viewBox="0 0 24 24"
          fill="none"
          aria-hidden="true"
        >
          <g
            className="coffee-smoke"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            fill="none"
          >
            <path
              className="smoke s1"
              d="M9 6 C9 4.5, 10.5 4.5, 10.5 3 C10.5 1.8, 9.5 1.6, 9.5 0.6"
            />
            <path
              className="smoke s2"
              d="M13.5 6 C13.5 4.5, 15 4.5, 15 3 C15 1.8, 14 1.6, 14 0.6"
            />
          </g>
          <path d="M4 9 h13 v4 a4 4 0 0 1 -4 4 h-5 a4 4 0 0 1 -4 -4 z" fill="currentColor" />
          <path
            d="M17 10 h2.2 a2.3 2.3 0 0 1 0 4.6 H17"
            stroke="currentColor"
            strokeWidth="1.6"
            fill="none"
          />
          <rect x="4" y="19.2" width="13" height="1.8" rx="0.9" fill="currentColor" />
        </svg>
      </button>

      <button
        type="button"
        className="rail-version"
        onClick={onAbout}
        title={t("ws.rail.about", { app: "ByteTable" })}
      >
        v{version ?? "0.2.1"}
      </button>

      {/* The workspace following the pointer mid-drag. Portaled: under the glass
          materials the rail is its own stacking context, below other panes. */}
      {drag && dragWs
        ? createPortal(
            <div className="ws-drag-pill" style={{ left: drag.x, top: drag.y }} aria-hidden="true">
              <span
                className="ws-drag-chip"
                style={{ "--ws-color": dragWs.color } as CSSProperties}
              >
                {dragWs.parentId ? <Icon name="schema" size={12} /> : wsInitials(dragWs.name)}
              </span>
              <span className="ws-drag-name">{dragWs.name}</span>
              {dragChildren > 0 ? <span className="ws-drag-count">+{dragChildren}</span> : null}
            </div>,
            document.body,
          )
        : null}

      {editPop && editingWs ? (
        <div
          className="ws-edit-pop"
          style={{ top: editPop.y }}
          role="dialog"
          aria-label={t("ws.rail.editAria", { name: editingWs.name })}
        >
          <div className="ws-edit-head">
            <span
              className="ws-edit-badge"
              style={{
                background: editingWs.color + "22",
                color: editingWs.color,
                border: "1px solid " + editingWs.color + "55",
              }}
            >
              {ENGINE_META[workspaceBadge(editingWs)].short}
            </span>
            <div className="ws-edit-title">
              {/* M33: name the scope the way the engine does — a Cassandra
                  child is a keyspace workspace, a Mongo/Redis one a database
                  workspace. Falls back to "Schema" for an engine with no
                  scope noun, which can only happen if a child somehow exists
                  for one. */}
              {editingWs.parentId
                ? t("ws.rail.scopeWsTitle", {
                    noun: scopeNounLabelTitle(editingWs.saved.engine, t),
                  })
                : t("ws.rail.edit")}
            </div>
          </div>
          {/* A schema workspace scopes an existing connection, so say which
              connection and which schema — the tile only has room for six
              characters of the name. */}
          {editingWs.parentId ? (
            <div className="ws-edit-schema-note">
              {editingWs.saved.name} · {editingWs.schema}
            </div>
          ) : null}
          <div className="ws-edit-label">{t("ws.rail.nameLabel")}</div>
          <input
            className="ws-edit-input"
            value={draftName}
            autoFocus
            spellCheck="false"
            onChange={(event) => {
              // Live-commit the rename (prototype behavior); an emptied or
              // whitespace-only input falls back to the connection name.
              setDraftName(event.target.value);
              renameWorkspace(editPop.id, event.target.value.trim() || editingWs.saved.name);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === "Escape") {
                event.preventDefault();
                closeEdit();
              }
            }}
          />
          <div className="ws-edit-label">{t("ws.rail.colorLabel")}</div>
          <div className="ws-colors">
            {WORKSPACE_COLORS.map((color) => (
              <button
                key={color}
                type="button"
                className={"ws-color-swatch" + (editingWs.color === color ? " active" : "")}
                style={{ background: color }}
                onClick={() => recolorWorkspace(editPop.id, color)}
                aria-label={t("ws.rail.setColorAria", { color })}
                aria-pressed={editingWs.color === color}
                title={color}
              />
            ))}
          </div>
          <div className="ws-edit-sep" />
          {/* Read-only for THIS workspace. A data-file workspace is left out:
              its "connection" is a private in-memory database that exists to be
              edited, so there is nothing to protect.
              The two non-obvious parts — the flag is per-workspace, and it
              lasts only until the next connect — are in the hint rather than a
              paragraph: four lines of explanation under a one-line toggle made
              this popover a third taller for something read once. */}
          {isDataFileWorkspace(editingWs) ? null : (
            <>
              {/* The row is a DIV wrapping two controls, not one button: the
                  hint is focusable in its own right, and nesting a focusable
                  element inside a <button> is both invalid and unreachable by
                  Tab (same shape as the connect modal's chip). */}
              <div className={"ws-edit-ro" + (editingWs.readOnly ? " on" : "")}>
                <button
                  type="button"
                  className="ws-edit-ro-toggle"
                  aria-pressed={editingWs.readOnly}
                  onClick={() => {
                    const next = !editingWs.readOnly;
                    setWorkspaceReadOnly(editPop.id, next);
                    toast(next ? t("ws.rail.ro.on") : t("ws.rail.ro.off"), "ok");
                  }}
                >
                  <Icon name={editingWs.readOnly ? "lock" : "lock_open"} size={14} />
                  <span>{t("ws.rail.ro.label")}</span>
                  <span className={"ws-edit-ro-state" + (editingWs.readOnly ? " on" : "")}>
                    {editingWs.readOnly ? t("ws.rail.ro.stateOn") : t("ws.rail.ro.stateOff")}
                  </span>
                </button>
                <InfoHint text={t("ws.rail.ro.note")} />
              </div>
              <div className="ws-edit-sep" />
            </>
          )}
          {/* Only while temporary: once kept there is nothing left to do. */}
          {editingWs.parentId && editingWs.temp ? (
            <button
              type="button"
              className="ws-edit-keep"
              onClick={() => {
                keepWorkspace(editPop.id);
                toast(t("ws.rail.keptToast"), "ok");
                closeEdit();
              }}
            >
              <Icon name="push_pin" size={14} /> {t("ws.rail.keep")}
            </button>
          ) : null}
          <button
            type="button"
            className="ws-edit-remove"
            onClick={() => {
              const id = editPop.id;
              guardWorkspaceClose(id, () => closeWorkspace(id));
              closeEdit();
            }}
          >
            <Icon name="delete" size={14} />{" "}
            {editingWs.parentId
              ? t("ws.rail.closeScope", { noun: scopeNounLabel(editingWs.saved.engine, t) })
              : t("ws.rail.remove")}
          </button>
        </div>
      ) : null}
    </nav>
  );
}
