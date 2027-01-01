// The MinIO sidebar: Storage use, Transfers and sync beside the search, then
// the bucket list.

import { useState } from "react";

import { useT } from "../../../../shared/i18n/useT";
import { Btn } from "../../../../shared/ui/Btn";
import { ENV_COLOR } from "../../../../shared/ui/envColors";
import { EngineMark } from "../../../../shared/ui/EngineMark";
import { Icon } from "../../../../shared/ui/Icon";
import { IconBtn } from "../../../../shared/ui/IconBtn";
import { SyncBtn } from "../../../../shared/ui/SyncBtn";
import { LanguageChip } from "../../../../shared/ui/LanguageChip";
import type { Workspace } from "../../../workspaces/types";
import type { Bucket } from "../api";
import { blockedPublic, placeIn, useMn } from "../context";
import { fmtBytes } from "../objects";
import type { MnTabKind } from "../workspaceTabs";
import { MnBucketIcon } from "./MnBits";

export function MinioSidebar({
  workspace,
  detail,
  current,
  activeKind,
  sizes,
  loading,
  refreshing,
  running,
  onPick,
  onAccess,
  onNewBucket,
  onOpenUsage,
  onOpenTransfers,
  onOpenConsole,
  onRefresh,
  onClose,
}: {
  workspace: Workspace;
  detail: string;
  /** The bucket in view, in the browser or in its settings. */
  current: string | null;
  activeKind: MnTabKind;
  /** Bucket sizes, where known. */
  sizes: Record<string, number>;
  loading: boolean;
  /** Turns the sync icon. */
  refreshing: boolean;
  running: number;
  onPick: (bucket: string) => void;
  /** Change who can read a bucket. */
  onAccess: (bucket: Bucket) => void;
  onNewBucket: () => void;
  onOpenUsage: () => void;
  onOpenTransfers: () => void;
  onOpenConsole: () => void;
  /** May return the reload's promise: the sync icon turns until it settles. */
  onRefresh: () => unknown;
  onClose: () => void;
}) {
  const t = useT();
  const { buckets, store, blocked } = useMn();
  const [q, setQ] = useState("");
  const env = workspace.saved.env;
  const needle = q.trim().toLowerCase();
  const placeOf = (b: Bucket) => (b.place ? [placeIn(t, store, b.place)] : []);
  const shown = buckets.filter((b) => b.name.includes(needle));
  return (
    <aside className="sidebar">
      <div className="sidebar-conn" title={detail}>
        <span className="ws-color-bar" style={{ background: workspace.color }} />
        <EngineMark engine={workspace.saved.engine} size={26} />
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
            <span className="conn-eng" title={store.name}>
              {store.shortName}
            </span>
          </div>
        </div>
        <LanguageChip />
        <IconBtn
          icon="power_settings_new"
          title={t("minio.side.close")}
          onClick={onClose}
          size={16}
          danger
        />
      </div>

      <div className="mn-side-search">
        <div className="sidebar-search">
          <Icon name="search" size={15} style={{ color: "var(--text-faint)" }} />
          <input
            placeholder={t("minio.side.filter")}
            aria-label={t("minio.side.filter")}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            spellCheck={false}
          />
        </div>
        <IconBtn
          icon="donut_small"
          title={t("minio.usage.title")}
          active={activeKind === "usage"}
          onClick={onOpenUsage}
        />
        <span className="mn-side-xfer">
          <IconBtn
            icon="swap_vert"
            title={
              t("minio.x.title") + (running ? ", " + t("minio.x.running", { count: running }) : "")
            }
            onClick={onOpenTransfers}
          />
          {running ? <span aria-hidden="true">{running}</span> : null}
        </span>
        <SyncBtn title={t("minio.side.refresh")} onSync={onRefresh} busy={refreshing} />
      </div>

      <div className="sidebar-section-label">
        <span>{t("minio.buckets")}</span>
        <span className="ckv-side-r">
          <span className="sidebar-count">{buckets.length}</span>
          {workspace.readOnly ? null : (
            <button
              type="button"
              className="ckv-side-add"
              title={t("minio.new.title")}
              aria-label={t("minio.new.title")}
              onClick={onNewBucket}
            >
              <Icon name="add" size={15} />
            </button>
          )}
        </span>
      </div>
      <div className="sidebar-tables mn-buckets">
        {shown.map((b) => {
          const why = b.problem ?? blocked(b.name) ?? blockedPublic(t, b);
          const state = t(`minio.access.${b.access}`);
          return (
            <div
              key={b.name}
              className={
                "mn-bucket" + (current === b.name ? " cur" : "") + (b.problem ? " off" : "")
              }
            >
              <button
                type="button"
                className="mn-bucket-open"
                aria-current={current === b.name ? "true" : undefined}
                onClick={() => onPick(b.name)}
                title={[b.name, ...(b.problem ? [b.problem] : [state, ...placeOf(b)])].join(" · ")}
              >
                <MnBucketIcon bucket={b} />
                <span className="mn-bucket-n">{b.name}</span>
                {b.versioning === "on" ? (
                  <span className="mn-mark" title={t("minio.side.versioned")}>
                    <Icon name="history" size={12} />
                  </span>
                ) : null}
                {b.lock ? (
                  <span className="mn-mark" title={t("minio.side.locked")}>
                    <Icon name="lock" size={12} />
                  </span>
                ) : null}
                <em>{sizes[b.name] === undefined ? "" : fmtBytes(sizes[b.name]!)}</em>
              </button>
              {/* On is public. It asks before anything changes. Where the provider
                  decides, there is nothing to switch, so it is only said. */}
              {store.access === "external" ? (
                <span className={"mn-pub" + (b.open ? "" : " private")}>{state}</span>
              ) : b.access === "unknown" ? null : (
                <button
                  type="button"
                  role="switch"
                  aria-checked={b.open}
                  aria-label={t("minio.side.publicSwitch", { bucket: b.name })}
                  className={"mn-pubsw " + b.access}
                  disabled={why !== null}
                  title={state + ". " + (why ?? t("minio.bar.changeAccess"))}
                  onClick={() => onAccess(b)}
                >
                  <i />
                </button>
              )}
            </div>
          );
        })}
        {!shown.length && !loading ? (
          <div className="sidebar-nomatch">
            {needle ? t("minio.side.noMatch", { q: q.trim() }) : t("minio.side.none")}
          </div>
        ) : null}
      </div>

      <div className="sidebar-footer">
        <Btn
          icon="terminal"
          variant="tonal"
          onClick={onOpenConsole}
          style={{ width: "100%", justifyContent: "center" }}
        >
          {t("minio.con.title", { name: store.name })}
        </Btn>
      </div>
    </aside>
  );
}
