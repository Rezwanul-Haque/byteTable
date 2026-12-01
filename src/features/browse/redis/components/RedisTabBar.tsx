// Redis tab bar (REDIS_SPEC §5) — ported from `redis.jsx` RedisTabBar. Same
// 37px `.tabbar`/`.tab` chrome as the SQL workspace, but the leading glyph is
// a type badge for key tabs (not a generic icon). The Redis tab kinds are
// `{dashboard, key}` — the M13 cli tab is gone (M14: command work lives in the
// docked console panel). The right-aligned terminal IconBtn toggles that panel
// (mirrors the SQL TabBar). The dashboard tab is non-closable.

import type { ReactNode } from "react";
import {
  useEffect,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";

import { Icon } from "../../../../shared/ui/Icon";
import { useTabMenu } from "../../../../shared/hooks/useTabMenu";
import { t } from "../../../../shared/i18n";
import { useT } from "../../../../shared/i18n/useT";
import type { RedisTab } from "../state";
import { RedisTypeBadge } from "./RedisTypeBadge";
// `.tabbar-tools` / `.tabbar-tool` / `.tabbar-tool-icon` for the right-hand
// tools, borrowed rather than re-declared — the same import the Mongo,
// Cassandra and Typesense tab bars make.
import "../../../workspaces/components/TabBar.css";
import "./RedisTabBar.css";

/** The visible label: the key name, or the dashboard's name for this mode. */
function tabTitle(tab: RedisTab, cluster: boolean): string {
  switch (tab.kind) {
    case "dashboard":
      // A cluster workspace's first tab is the Cluster dashboard, not a
      // keyspace one — the tab name says which view it actually is.
      return cluster ? t("redis.tab.cluster") : t("redis.tab.dashboard");
    case "key":
      return tab.key;
    case "processes":
      return t("redis.tab.clients");
    case "board":
      return t("ws.tabTitle.board", { name: tab.name ?? "" });
  }
}

interface RedisTabBarProps {
  tabs: RedisTab[];
  /** True when the connection is a cluster node — retitles the dashboard tab. */
  cluster: boolean;
  activeTabId: string;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
  /** True when the docked console panel is open (M14) — lights the toggle. */
  consoleOpen: boolean;
  /** Toggle the docked console panel (M14). */
  onToggleConsole: () => void;
  /** Open (or focus) the Clients tab — the tab-bar tool the other engines
   *  put beside Terminal (M36). */
  onOpenClients: () => void;
  /** More tools, first in the right-hand group (the assistant's Ask). */
  extraTools?: ReactNode;
  /** Tools placed right after Terminal (new notebook, the run-history button). */
  afterTerminal?: ReactNode;
  /** Tabs this bar does not own, drawn after its own (notebook tabs, which
   *  live in the workspace's `ui.tabs`). Given the strip's right-click handler,
   *  so they share its menu. */
  renderExtraTabs?: (onContextMenu: (e: ReactMouseEvent, id: string) => void) => ReactNode;
  /** The extra tabs' ids, in strip order — the menu's Close others / all
   *  reach them too. */
  extraIds?: string[];
  /** Close extra tabs (several at once from the menu). */
  onCloseExtra?: (ids: string[]) => void;
}

export function RedisTabBar({
  tabs,
  cluster,
  activeTabId,
  onSelect,
  onClose,
  consoleOpen,
  onToggleConsole,
  onOpenClients,
  extraTools,
  afterTerminal,
  renderExtraTabs,
  extraIds = [],
  onCloseExtra,
}: RedisTabBarProps) {
  const t = useT();
  const menu = useTabMenu({
    ids: [...tabs.map((t) => t.id), ...extraIds],
    close: (ids) => {
      ids.filter((id) => !extraIds.includes(id)).forEach(onClose);
      const extra = ids.filter((id) => extraIds.includes(id));
      if (extra.length) onCloseExtra?.(extra);
    },
    canClose: (id) => tabs.find((t) => t.id === id)?.kind !== "dashboard",
  });
  // Bring the active tab into view when it changes (a newly-opened tab that
  // landed past the scrolled edge would otherwise stay hidden).
  const activeTabRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    activeTabRef.current?.scrollIntoView({ inline: "nearest", block: "nearest" });
  }, [activeTabId]);
  return (
    <div className="tabbar" role="tablist" aria-label={t("redis.tabsAria")}>
      <div className="tabbar-tabs">
        {tabs.map((tab) => {
          const active = tab.id === activeTabId;
          const title = tabTitle(tab, cluster);
          const closable = tab.kind !== "dashboard";
          const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
            if (event.target !== event.currentTarget) return;
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              onSelect(tab.id);
            } else if (closable && (event.key === "Delete" || event.key === "Backspace")) {
              event.preventDefault();
              onClose(tab.id);
            }
          };
          const onMouseDown = (event: ReactMouseEvent<HTMLDivElement>) => {
            if (event.button === 1 && closable) {
              event.preventDefault();
              onClose(tab.id);
            }
          };
          return (
            <div
              key={tab.id}
              ref={active ? activeTabRef : undefined}
              className={"tab" + (active ? " active" : "")}
              role="tab"
              aria-selected={active}
              tabIndex={active ? 0 : -1}
              onClick={() => onSelect(tab.id)}
              onKeyDown={onKeyDown}
              onMouseDown={onMouseDown}
              onContextMenu={(e) => menu.onContextMenu(e, tab.id)}
              title={title}
            >
              {tab.kind === "key" ? (
                <RedisTypeBadge type={tab.keyType} size={13} />
              ) : (
                <Icon
                  name={
                    tab.kind === "processes"
                      ? "monitor_heart"
                      : tab.kind === "board"
                        ? "draw"
                        : cluster
                          ? "lan"
                          : "monitoring"
                  }
                  size={14}
                  style={{ color: active ? "var(--accent)" : "var(--text-faint)" }}
                />
              )}
              <span className="tab-title">{title}</span>
              {closable ? (
                <button
                  type="button"
                  className="tab-close"
                  onClick={(event) => {
                    event.stopPropagation();
                    onClose(tab.id);
                  }}
                  title={t("redis.closeTab")}
                  aria-label={t("redis.closeTabAria", { title })}
                >
                  <Icon name="close" size={12} />
                </button>
              ) : null}
            </div>
          );
        })}
        {renderExtraTabs?.(menu.onContextMenu)}
      </div>
      <div className="tabbar-tools">
        {extraTools}
        <button
          type="button"
          className={"tabbar-tool tabbar-tool-icon" + (consoleOpen ? " active" : "")}
          title={t("redis.toggleTerminal")}
          aria-label={t("redis.toggleTerminal")}
          aria-pressed={consoleOpen}
          onClick={onToggleConsole}
        >
          {/* Icon-only, like the SQL tab bar's Terminal; the tooltip names it. */}
          <Icon name="terminal" size={15} />
        </button>
        {afterTerminal}
        {/* Icon-only, immediately after Terminal — the same slot the SQL,
            Mongo and Cassandra tab bars put their processes toggle in, so the
            shortcut and the muscle memory carry across engines. */}
        <button
          type="button"
          className="tabbar-tool tabbar-tool-icon"
          title={t("redis.clientsShortcut")}
          aria-label={t("redis.clientsShortcut")}
          onClick={onOpenClients}
        >
          <Icon name="monitor_heart" size={15} />
        </button>
      </div>
      {menu.element}
    </div>
  );
}
