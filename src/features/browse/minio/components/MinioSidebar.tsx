// The MinIO sidebar: the bucket list, then Storage use and Transfers.

import { useState } from "react";

import { useT } from "../../../../shared/i18n/useT";
import { Btn } from "../../../../shared/ui/Btn";
import { ENV_COLOR } from "../../../../shared/ui/envColors";
import { EngineMark } from "../../../../shared/ui/EngineMark";
import { Icon } from "../../../../shared/ui/Icon";
import { IconBtn } from "../../../../shared/ui/IconBtn";
import { LanguageChip } from "../../../../shared/ui/LanguageChip";
import type { Workspace } from "../../../workspaces/types";
import { isPublic, type Bucket } from "../api";
import { useMn } from "../context";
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
  onRefresh: () => void;
  onClose: () => void;
}) {
  const t = useT();
  const { buckets, isMinio, blocked } = useMn();
  const [q, setQ] = useState("");
  const env = workspace.saved.env;
  const needle = q.trim().toLowerCase();
  const shown = buckets.filter((b) => b.name.includes(needle));
  return (
    <aside className="sidebar">
      <div className="sidebar-conn" title={detail}>
        <span className="ws-color-bar" style={{ background: workspace.color }} />
        <EngineMark engine="minio" size={26} />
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
            <span className="conn-eng">{isMinio ? "MinIO" : "S3"}</span>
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

      {/* `sync` beside the search, on its own, as in every other sidebar. */}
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
          icon="sync"
          title={t("minio.side.refresh")}
          onClick={onRefresh}
          className={refreshing ? "sidebar-sync-spinning" : undefined}
        />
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
          const why = blocked(b.name);
          const state = t(`minio.access.${b.access}`);
          return (
            <div key={b.name} className={"mn-bucket" + (current === b.name ? " cur" : "")}>
              <button
                type="button"
                className="mn-bucket-open"
                aria-current={current === b.name ? "true" : undefined}
                onClick={() => onPick(b.name)}
                title={b.name + " · " + state}
              >
                <MnBucketIcon access={b.access} />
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
              {/* On is public. It asks before anything changes. */}
              {b.access === "unknown" ? null : (
                <button
                  type="button"
                  role="switch"
                  aria-checked={isPublic(b.access)}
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

      <div className="sidebar-section-label ckv-also">
        <span>{t("minio.side.also")}</span>
      </div>
      <div className="cs-side-nav">
        <button
          type="button"
          className={"cs-nav-btn" + (activeKind === "usage" ? " active" : "")}
          onClick={onOpenUsage}
        >
          <Icon name="donut_small" size={14} />
          <span>{t("minio.usage.title")}</span>
        </button>
        <button type="button" className="cs-nav-btn" onClick={onOpenTransfers}>
          <Icon name="swap_vert" size={14} />
          <span>{t("minio.x.title")}</span>
          <span className={"cs-nav-meta" + (running ? " bad" : "")}>
            {running || t("minio.x.idle")}
          </span>
        </button>
      </div>
      <div className="sidebar-footer">
        <Btn
          icon="terminal"
          variant="tonal"
          onClick={onOpenConsole}
          style={{ width: "100%", justifyContent: "center" }}
        >
          {t("minio.con.title")}
        </Btn>
      </div>
    </aside>
  );
}
