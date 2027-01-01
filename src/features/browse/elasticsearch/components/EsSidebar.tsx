// The Elasticsearch sidebar: the cluster pill with its health, then data
// streams, indices and aliases, and the REST console.

import { useState } from "react";

import { fmtNumber } from "../../../../shared/i18n";
import { useT } from "../../../../shared/i18n/useT";
import { Btn } from "../../../../shared/ui/Btn";
import { ENV_COLOR } from "../../../../shared/ui/envColors";
import { EngineMark } from "../../../../shared/ui/EngineMark";
import { Icon } from "../../../../shared/ui/Icon";
import { IconBtn } from "../../../../shared/ui/IconBtn";
import { SyncBtn } from "../../../../shared/ui/SyncBtn";
import { LanguageChip } from "../../../../shared/ui/LanguageChip";
import type { Workspace } from "../../../workspaces/types";
import type { Overview } from "../api";
import { infoOf, KIND_ICON, listed } from "../names";
import { EsHealth } from "./EsBits";

export function EsSidebar({
  workspace,
  detail,
  all,
  current,
  clusterOpen,
  showHidden,
  canCreate,
  refreshing,
  onShowHidden,
  onOpen,
  onOpenCluster,
  onNewIndex,
  onRefresh,
  onOpenConsole,
  onClose,
}: {
  workspace: Workspace;
  detail: string;
  /** Null until the cluster has been read. */
  all: Overview | null;
  /** The name of the active tab. */
  current: string | null;
  clusterOpen: boolean;
  showHidden: boolean;
  /** Why an index cannot be made, or null. */
  canCreate: string | null;
  refreshing: boolean;
  onShowHidden: (show: boolean) => void;
  onOpen: (name: string) => void;
  onOpenCluster: () => void;
  onNewIndex: () => void;
  /** May return the reload's promise: the sync icon turns until it settles. */
  onRefresh: () => unknown;
  onOpenConsole: () => void;
  onClose: () => void;
}) {
  const t = useT();
  const [q, setQ] = useState("");
  const env = workspace.saved.env;
  const lists = all ? listed(all, q, showHidden) : { streams: [], indices: [], aliases: [] };
  const row = (name: string) => {
    const info = all && infoOf(all, name);
    if (!info) return null;
    const { kind, closed } = info;
    const docs = info.docs === null ? "" : fmtNumber(info.docs);
    const tail = closed
      ? t("elastic.closed")
      : kind === "alias"
        ? t("elastic.count.indices", { count: info.indices.length })
        : docs;
    return (
      <button
        key={kind + name}
        type="button"
        className={
          "mn-bucket es-side-row" + (current === name ? " cur" : "") + (closed ? " closed" : "")
        }
        aria-current={current === name ? "true" : undefined}
        onClick={() => onOpen(name)}
        title={[
          name,
          t(`elastic.kind.${kind}`),
          closed
            ? t("elastic.closed")
            : info.docs === null
              ? ""
              : t("elastic.count.documents", { count: info.docs }),
        ]
          .filter(Boolean)
          .join(" · ")}
      >
        {kind !== "index" ? (
          <Icon name={KIND_ICON[kind]} size={14} style={{ color: "var(--accent)" }} />
        ) : closed ? (
          <Icon name="lock" size={13} />
        ) : (
          <EsHealth health={info.health} />
        )}
        <span className="mn-bucket-n">{name}</span>
        <em>{tail}</em>
      </button>
    );
  };
  const health = all?.health ?? null;
  return (
    <aside className="sidebar">
      <div className="sidebar-conn" title={detail}>
        <span className="ws-color-bar" style={{ background: workspace.color }} />
        <EngineMark engine="elasticsearch" size={26} />
        <div className="sidebar-conn-info">
          <div className="sidebar-conn-name">
            <span className="sidebar-conn-label" title={workspace.name}>
              {workspace.name}
            </span>
          </div>
          <div className="sidebar-conn-detail">
            <span className="conn-env" style={{ color: ENV_COLOR[env] }}>
              {env}
            </span>
            <span className="conn-eng">Elasticsearch</span>
          </div>
        </div>
        <LanguageChip />
        <IconBtn
          icon="power_settings_new"
          title={t("elastic.side.close")}
          onClick={onClose}
          size={16}
          danger
        />
      </div>

      <div className="schema-row">
        <div className="ts-cluster-pill" title={all?.cluster.name}>
          <EsHealth health={health?.status ?? null} />
          <span>
            {health
              ? t("elastic.side.cluster", { count: health.nodes })
              : (all?.cluster.name ?? "…")}
          </span>
          <span className="ts-cluster-ver">v{workspace.info.serverVersion}</span>
        </div>
        <IconBtn
          icon="hub"
          title={t("elastic.side.clusterTitle")}
          active={clusterOpen}
          onClick={onOpenCluster}
        />
        <SyncBtn title={t("elastic.side.refresh")} onSync={onRefresh} busy={refreshing} />
      </div>

      <div className="sidebar-search">
        <Icon name="search" size={15} style={{ color: "var(--text-faint)" }} />
        <input
          placeholder={t("elastic.side.filter")}
          aria-label={t("elastic.side.filterLabel")}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          spellCheck={false}
        />
        {q ? (
          <IconBtn icon="close" size={13} title={t("elastic.clear")} onClick={() => setQ("")} />
        ) : null}
      </div>

      <div className="sidebar-tables mn-buckets es-side">
        {lists.streams.length ? (
          <div className="sidebar-section-label es-sec">
            <span>{t("elastic.streams")}</span>
            <span className="sidebar-count">{lists.streams.length}</span>
          </div>
        ) : null}
        {lists.streams.map((s) => row(s.name))}
        <div className="sidebar-section-label es-sec">
          <span>{t("elastic.indices")}</span>
          <span className="ckv-side-r">
            <span className="sidebar-count">{lists.indices.length}</span>
            <button
              type="button"
              className="ckv-side-add"
              title={canCreate ?? t("elastic.new.title")}
              aria-label={t("elastic.new.title")}
              disabled={canCreate !== null || !all}
              onClick={onNewIndex}
            >
              <Icon name="add" size={15} />
            </button>
          </span>
        </div>
        {lists.indices.map((i) => row(i.name))}
        {all && !lists.indices.length ? (
          <div className="sidebar-nomatch">
            {q.trim() ? t("elastic.side.noMatch", { q: q.trim() }) : t("elastic.home.none")}
          </div>
        ) : null}
        {lists.aliases.length ? (
          <div className="sidebar-section-label es-sec">
            <span>{t("elastic.aliases")}</span>
            <span className="sidebar-count">{lists.aliases.length}</span>
          </div>
        ) : null}
        {lists.aliases.map((a) => row(a.name))}
        <label className="es-hidden-toggle" title={t("elastic.side.hiddenTitle")}>
          <input
            type="checkbox"
            checked={showHidden}
            onChange={(e) => onShowHidden(e.target.checked)}
          />
          {t("elastic.side.hidden")}
        </label>
      </div>

      <div className="sidebar-footer">
        <Btn
          icon="terminal"
          variant="tonal"
          onClick={onOpenConsole}
          style={{ width: "100%", justifyContent: "center" }}
        >
          {t("elastic.con.title")}
        </Btn>
      </div>
    </aside>
  );
}
