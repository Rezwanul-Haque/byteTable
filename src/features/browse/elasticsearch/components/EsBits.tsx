// Small pieces the Elasticsearch views share: health in words as well as in
// colour, an error in Elasticsearch's terms, a stepper, and the note that says
// why the cluster is not green.

import type { ButtonHTMLAttributes, ReactNode } from "react";

import { useT } from "../../../../shared/i18n/useT";
import { Icon } from "../../../../shared/ui/Icon";
import { AiFill } from "../../../assistant/components/AiBits";
import { slot } from "../../../assistant/logic";
import { esPutSettings, esShards, splitError, type Health, type IndexInfo } from "../api";
import { useEs } from "../context";
import { useLoad } from "../hooks/useLoad";
import { maxReplicas } from "../names";

export function EsHealth({ health, label }: { health: Health | null; label?: boolean }) {
  const t = useT();
  if (!health) return <span className="es-health none">{label ? t("elastic.unknown") : null}</span>;
  const name = t(`elastic.health.${health}`);
  return (
    <span className={"es-health " + health} title={name + ": " + t(`elastic.health.${health}Text`)}>
      <i aria-hidden="true" />
      {label ? name : <span className="es-sr">{name}</span>}
    </span>
  );
}

export function EsClosed() {
  const t = useT();
  return (
    <span className="es-health closed">
      <Icon name="lock" size={12} /> {t("elastic.closed")}
    </span>
  );
}

/** Elasticsearch's error type and reason, as returned. */
export function EsErrorText({ message }: { message: string }) {
  const { type, reason } = splitError(message);
  return (
    <>
      {type ? <b>{type}</b> : null} {reason}
    </>
  );
}

export function EsError({ message, title }: { message: string; title?: ReactNode }) {
  return (
    <div className="ckv-note bad es-err" role="alert">
      <Icon name="error" size={15} />
      <span>
        {title ? <b>{title} </b> : null}
        <EsErrorText message={message} />
      </span>
    </div>
  );
}

/** A button for something that cannot be taken back. */
export function EsDangerBtn({
  icon,
  small,
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { icon: string; small?: boolean }) {
  return (
    <button type="button" className={"btn btn-danger" + (small ? " btn-small" : "")} {...rest}>
      <Icon name={icon} size={small ? 15 : 17} />
      <span>{children}</span>
    </button>
  );
}

export function EsStep({
  value,
  min,
  max,
  label,
  fewer,
  more,
  disabled,
  title,
  onChange,
}: {
  value: number;
  min: number;
  max: number;
  label: string;
  fewer: string;
  more: string;
  disabled?: boolean;
  title?: string;
  onChange: (value: number) => void;
}) {
  return (
    <div className="es-step" role="group" aria-label={label} title={title}>
      <button
        type="button"
        onClick={() => onChange(value - 1)}
        disabled={disabled || value <= min}
        aria-label={fewer}
      >
        <Icon name="remove" size={14} />
      </button>
      <b aria-live="polite">{value}</b>
      <button
        type="button"
        onClick={() => onChange(value + 1)}
        disabled={disabled || value >= max}
        aria-label={more}
      >
        <Icon name="add" size={14} />
      </button>
    </div>
  );
}

/** Causes shown before the note says how many more there are. */
const MAX_CAUSES = 4;

/** Why the cluster is not green, in plain words, with the fix when there is a
 *  one-click one. */
export function EsHealthNote() {
  const t = useT();
  const { all } = useEs();
  const health = all.health;
  if (!health || health.status === "green") return null;
  const max = maxReplicas(all) ?? 0;
  const unwell = all.indices.filter((i) => i.open && i.health && i.health !== "green");
  // The user's own indices first: those are the ones to do something about.
  const sorted = [...unwell].sort((a, b) => Number(a.system) - Number(b.system));
  return (
    <div className={"ckv-note es-why-note" + (health.status === "red" ? " bad" : "")} role="status">
      <Icon name="warning" size={15} />
      <span>
        <b>
          {t(`elastic.health.${health.status}`)}
          {": "}
          {t("elastic.why.unplaced", { count: health.unassignedShards })}
        </b>{" "}
        {t(`elastic.health.${health.status}Text`)}
        {sorted.slice(0, MAX_CAUSES).map((i) => (
          <Cause key={i.name} index={i} max={max} />
        ))}
        {sorted.length > MAX_CAUSES ? (
          <span className="es-why">
            {t("elastic.why.more", { count: sorted.length - MAX_CAUSES })}
          </span>
        ) : null}
      </span>
    </div>
  );
}

function Cause({ index, max }: { index: IndexInfo; max: number }) {
  const t = useT();
  const { all, handleId, rev, blocked, attempt } = useEs();
  const tooMany = index.replicas !== null && index.replicas > max;
  const why = useLoad(tooMany ? null : index.name + "|" + rev, () =>
    esShards(handleId, index.name).then((m) => m.reason),
  );
  if (!tooMany) {
    if (!why.data) return null;
    return (
      <span className="es-why">
        <code>{index.name}</code> {why.data}
      </span>
    );
  }
  const refused = blocked("settings", index.name);
  return (
    <span className="es-why">
      <AiFill
        text={t("elastic.why.tooMany", {
          name: slot("name"),
          replicas: index.replicas!,
          nodes: all.health!.dataNodes,
          max,
        })}
        slots={{ name: <code>{index.name}</code> }}
      />
      {index.system ? null : (
        <button
          type="button"
          disabled={refused !== null}
          title={refused ?? undefined}
          onClick={() =>
            void attempt(
              "settings",
              index.name,
              () => esPutSettings(handleId, index.name, { replicas: max }),
              t("elastic.set.replicasSaved", { name: index.name, count: max }),
            )
          }
        >
          {t("elastic.why.fix", { count: max })}
        </button>
      )}
    </span>
  );
}
