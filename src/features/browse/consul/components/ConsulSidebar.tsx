// The Consul sidebar. Key-value comes first: the sidebar is the key tree.
// Services, nodes, health and the rest are one click away underneath.

import { useEffect, useState } from "react";

import { useT } from "../../../../shared/i18n/useT";
import type { Env } from "../../../../shared/types";
import { Btn } from "../../../../shared/ui/Btn";
import { EngineMark } from "../../../../shared/ui/EngineMark";
import { Icon } from "../../../../shared/ui/Icon";
import { IconBtn } from "../../../../shared/ui/IconBtn";
import { SyncBtn } from "../../../../shared/ui/SyncBtn";
import { LanguageChip } from "../../../../shared/ui/LanguageChip";
import { consulKvKeys, type KvEntry } from "../api";
import { kvCount } from "../kv";
import type { CsTabKind } from "../workspaceTabs";
import { ConsulKvTree } from "./ConsulKvTree";

/** What the "Also in <dc>" buttons show beside their label. `undefined` while
 *  it is being read, `null` when the token may not read it. */
export interface NavCounts {
  services?: number | null;
  nodes?: number | null;
  /** Checks that are not passing. */
  failing?: number | null;
  intentions?: number | null;
  sessions?: number | null;
  tokens?: number | null;
}

type NavKind = Exclude<CsTabKind, "kv" | "service">;

export function ConsulSidebar({
  handleId,
  workspaceName,
  workspaceColor,
  env,
  envColor,
  detail,
  dcName,
  agentDc,
  datacenters,
  onDcChange,
  keys,
  values,
  kvPath,
  kvSel,
  activeKind,
  counts,
  canWrite,
  onOpenKv,
  onOpenKind,
  onNewKey,
  onOpenConsole,
  onRefresh,
  refreshing,
  onCloseWorkspace,
}: {
  handleId: string;
  workspaceName: string;
  workspaceColor: string;
  env: Env;
  envColor: string;
  detail: string;
  dcName: string;
  /** The agent's own datacenter. */
  agentDc: string;
  datacenters: readonly string[];
  onDcChange: (dc: string) => void;
  /** Every key name, or null while the first read is in flight. */
  keys: readonly string[] | null;
  values: ReadonlyMap<string, KvEntry>;
  kvPath: string;
  kvSel: string | null;
  activeKind: CsTabKind | null;
  counts: NavCounts;
  canWrite: boolean;
  onOpenKv: (path: string, key: string | null) => void;
  onOpenKind: (kind: NavKind) => void;
  onNewKey: () => void;
  onOpenConsole: () => void;
  /** May return the reload's promise: the sync icon turns until it settles. */
  onRefresh: () => unknown;
  refreshing: boolean;
  onCloseWorkspace: () => void;
}) {
  const t = useT();
  const [q, setQ] = useState("");
  const [dcOpen, setDcOpen] = useState(false);
  // How many keys each other datacenter holds, read when the switcher opens.
  const [dcKeys, setDcKeys] = useState<Record<string, number | null>>({});

  useEffect(() => {
    if (!dcOpen) return;
    const close = () => setDcOpen(false);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setDcOpen(false);
    };
    window.addEventListener("click", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [dcOpen]);

  useEffect(() => {
    if (!dcOpen) return;
    let live = true;
    for (const d of datacenters) {
      if (d === dcName) continue;
      consulKvKeys(handleId, d)
        .then((list) => {
          if (live) setDcKeys((prev) => ({ ...prev, [d]: kvCount(list) }));
        })
        .catch(() => {
          if (live) setDcKeys((prev) => ({ ...prev, [d]: null }));
        });
    }
    return () => {
      live = false;
    };
  }, [dcOpen, datacenters, dcName, handleId]);

  const total = keys ? kvCount(keys) : null;
  const meta = (n: number | null | undefined): string =>
    n === undefined || n === null ? "" : String(n);
  const nav: { key: NavKind; icon: string; label: string; meta: string; bad?: boolean }[] = [
    { key: "dashboard", icon: "lan", label: t("consul.nav.services"), meta: meta(counts.services) },
    { key: "nodes", icon: "dns", label: t("consul.nav.nodes"), meta: meta(counts.nodes) },
    {
      key: "health",
      icon: "monitor_heart",
      label: t("consul.nav.health"),
      meta:
        counts.failing === undefined || counts.failing === null
          ? ""
          : counts.failing
            ? String(counts.failing)
            : t("consul.nav.healthOk"),
      bad: !!counts.failing,
    },
    {
      key: "intentions",
      icon: "shield",
      label: t("consul.nav.intentions"),
      meta: meta(counts.intentions),
    },
    { key: "sessions", icon: "lock", label: t("consul.nav.sessions"), meta: meta(counts.sessions) },
    { key: "acl", icon: "badge", label: t("consul.nav.acl"), meta: meta(counts.tokens) },
  ];
  const kvActive = activeKind === "kv";

  return (
    <aside className="sidebar">
      <div className="sidebar-conn" title={detail}>
        <span className="ws-color-bar" style={{ background: workspaceColor }} />
        <EngineMark engine="consul" size={26} />
        <div className="sidebar-conn-info">
          <div className="sidebar-conn-name">
            <span className="sidebar-conn-label" title={workspaceName}>
              {workspaceName}
            </span>
          </div>
          <div className="sidebar-conn-detail">
            <span className="conn-env" style={{ color: envColor }}>
              {env}
            </span>
            <span className="conn-eng">Consul</span>
          </div>
        </div>
        <LanguageChip />
        <IconBtn
          icon="power_settings_new"
          title={t("consul.sidebar.close")}
          onClick={onCloseWorkspace}
          size={16}
          danger
        />
      </div>

      <div className="schema-row" style={{ position: "relative" }}>
        <button
          className="cs-dc-pill"
          aria-haspopup="menu"
          aria-expanded={dcOpen}
          onClick={(e) => {
            e.stopPropagation();
            setDcOpen(!dcOpen);
          }}
          title={t("consul.sidebar.switchDc")}
        >
          <Icon name="public" size={13} style={{ color: "var(--accent)" }} />
          <span className="cs-dc-name">{dcName || "…"}</span>
          {dcName && dcName === agentDc ? (
            <span className="cs-dc-own">{t("consul.sidebar.agentsOwn")}</span>
          ) : null}
          <span style={{ flex: 1 }} />
          <Icon name="expand_more" size={14} style={{ color: "var(--text-faint)" }} />
        </button>
        {/* `sync` last, matching every other engine's sidebar. */}
        <SyncBtn title={t("consul.sidebar.refresh")} onSync={onRefresh} busy={refreshing} />
        {dcOpen ? (
          <div className="schema-pop cs-dc-pop" role="menu">
            {datacenters.map((d) => (
              <button
                key={d}
                role="menuitemradio"
                aria-checked={d === dcName}
                className={"schema-pop-item" + (d === dcName ? " active" : "")}
                onClick={() => {
                  if (d !== dcName) onDcChange(d);
                  setDcOpen(false);
                }}
              >
                <Icon name="public" size={13} />
                <span className="schema-pop-name">{d}</span>
                <span className="cs-dc-pop-meta">
                  {d === dcName
                    ? total === null
                      ? ""
                      : t("consul.kv.count.keys", { count: total })
                    : dcKeys[d] === undefined
                      ? "…"
                      : dcKeys[d] === null
                        ? t("consul.sidebar.dcUnreadable")
                        : t("consul.kv.count.keys", { count: dcKeys[d] })}
                </span>
              </button>
            ))}
            <div className="schema-pop-hint">
              <Icon name="info" size={12} />
              <span>{t("consul.sidebar.dcHint")}</span>
            </div>
          </div>
        ) : null}
      </div>

      <div className="sidebar-search">
        <Icon name="search" size={15} style={{ color: "var(--text-faint)" }} />
        <input
          placeholder={t("consul.sidebar.filter")}
          aria-label={t("consul.sidebar.filter")}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          spellCheck={false}
        />
      </div>

      <div className="sidebar-section-label">
        <span>{t("consul.sidebar.keys")}</span>
        <span className="ckv-side-r">
          <span className="sidebar-count">{total ?? ""}</span>
          {canWrite ? (
            <button
              className="ckv-side-add"
              title={t("consul.sidebar.newKey")}
              aria-label={t("consul.sidebar.newKey")}
              onClick={onNewKey}
            >
              <Icon name="add" size={15} />
            </button>
          ) : null}
        </span>
      </div>
      {keys === null ? (
        <div className="sidebar-tables ckv-tree">
          <div className="sidebar-nomatch">{t("consul.kv.loading")}</div>
        </div>
      ) : (
        <ConsulKvTree
          keys={keys}
          values={values}
          path={kvActive ? kvPath : null}
          sel={kvActive ? kvSel : null}
          filter={q}
          onNav={onOpenKv}
        />
      )}

      <div className="sidebar-section-label ckv-also">
        <span>{t("consul.sidebar.alsoIn", { dc: dcName })}</span>
      </div>
      <div className="cs-side-nav">
        {nav.map((n) => (
          <button
            key={n.key}
            className={
              "cs-nav-btn" +
              (activeKind === n.key || (n.key === "dashboard" && activeKind === "service")
                ? " active"
                : "")
            }
            onClick={() => onOpenKind(n.key)}
          >
            <Icon name={n.icon} size={14} />
            <span>{n.label}</span>
            <span className={"cs-nav-meta" + (n.bad ? " bad" : "")}>{n.meta}</span>
          </button>
        ))}
      </div>

      <div className="sidebar-footer">
        <Btn
          icon="terminal"
          variant="tonal"
          onClick={onOpenConsole}
          style={{ width: "100%", justifyContent: "center" }}
        >
          {t("consul.sidebar.console")}
        </Btn>
      </div>
    </aside>
  );
}
