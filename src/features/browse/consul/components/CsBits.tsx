// Small pieces the Consul catalog views share.

import type { ReactNode } from "react";

import { useT } from "../../../../shared/i18n/useT";
import { Icon } from "../../../../shared/ui/Icon";
import type { CheckStatus, HealthCheck } from "../api";
import { STATUS_COLOR, STATUS_ICON } from "../catalog";
import type { Loaded } from "../hooks/useLoad";

export function CsDot({ status, size = 8 }: { status: CheckStatus; size?: number }) {
  return (
    <span
      className="cs-dot"
      style={{ width: size, height: size, background: STATUS_COLOR[status] }}
      title={status}
    />
  );
}

export function CsStatusTag({ status, label }: { status: CheckStatus; label?: string }) {
  const color = STATUS_COLOR[status];
  return (
    <span
      className="cs-stag"
      style={{ color, borderColor: "color-mix(in oklab, " + color + " 45%, transparent)" }}
    >
      <Icon name={STATUS_ICON[status]} size={11} />
      {label ?? status}
    </span>
  );
}

/** One check, as the service and node detail lists show it. */
export function CsCheck({ check, meta }: { check: HealthCheck; meta?: string }) {
  return (
    <div className="cs-check">
      <Icon
        name={STATUS_ICON[check.status]}
        size={13}
        style={{ color: STATUS_COLOR[check.status] }}
      />
      <div className="cs-check-body">
        <div className="cs-check-t">
          {check.name}
          {meta ? <span className="cs-check-meta">{meta}</span> : null}
        </div>
        {check.output ? <code className="cs-check-out">{check.output}</code> : null}
      </div>
    </div>
  );
}

/**
 * Show a view once what it needs has loaded. Until then, and when the ACL
 * token may not read it, say so in place of the view rather than as a toast.
 */
export function CsGate<T>({
  loaded,
  what,
  children,
}: {
  loaded: Loaded<T>;
  /** What is being read, for the refusal ("sessions"). */
  what: string;
  children: (data: T) => ReactNode;
}) {
  const t = useT();
  if (loaded.state === "ready") return <>{children(loaded.data)}</>;
  if (loaded.state === "loading") return <div className="cs-loading">{t("consul.loading")}</div>;
  return (
    <div className="cs-denied" role="status">
      <Icon
        name={loaded.state === "denied" ? "lock" : "error"}
        size={26}
        style={{ color: loaded.state === "denied" ? "var(--text-dim)" : "var(--danger)" }}
      />
      <b>
        {loaded.state === "denied"
          ? t("consul.denied.title", { what })
          : t("consul.failed.title", { what })}
      </b>
      <span>{loaded.message}</span>
    </div>
  );
}
