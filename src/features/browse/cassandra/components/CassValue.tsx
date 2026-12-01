// Cassandra value rendering + key badges (ported from cassandra.jsx). CQL types
// drive both colour and shape: collections render as `{…}` / `[…]` / `k: v`,
// scalars are tinted by their type family. `cassIsComplex` classifies the types
// that must edit in the row modal rather than inline.

import { useT } from "../../../../shared/i18n/useT";
import type { ColumnKind } from "../api";
import { baseType, cqlColor } from "../cqlTypes";
import { MaskedText } from "../../../masking/components/MaskedText";
import { maskedOf } from "../../../masking/mask";
import { maskDoc } from "../../../masking/state";

/** A collection member: masked when masking hid it. */
function Member({ x }: { x: unknown }) {
  const m = maskedOf(x);
  return m !== null ? <MaskedText text={m} /> : <>{String(x)}</>;
}

function fmtTimestamp(v: unknown): string {
  try {
    const d = new Date(v as string);
    if (isNaN(d.getTime())) return String(v);
    return d
      .toISOString()
      .replace("T", " ")
      .replace(/\.\d+Z$/, "+0000");
  } catch {
    return String(v);
  }
}

export function CassValue({
  v: real,
  type,
  col,
}: {
  v: unknown;
  type: string;
  /** The column, so masking can judge the value (the caller subscribes). */
  col?: string;
}) {
  if (real === null || real === undefined) return <span className="cass-null">null</span>;
  const m = col !== undefined ? maskDoc(real, col, { tagged: true }) : null;
  const whole = m ? maskedOf(m.value) : null;
  if (whole !== null) return <MaskedText text={whole} />;
  const v = m ? m.value : real;
  const bt = baseType(type);
  if (bt === "set" || bt === "list") {
    const arr = Array.isArray(v) ? v : [];
    const open = bt === "set" ? "{" : "[";
    const close = bt === "set" ? "}" : "]";
    return (
      <span className="cass-coll">
        {open}{" "}
        {arr.map((x, i) => (
          <span key={i}>
            {i ? ", " : ""}
            <span className="cass-coll-item">
              <Member x={x} />
            </span>
          </span>
        ))}{" "}
        {close}
      </span>
    );
  }
  if (bt === "map") {
    const ent = v && typeof v === "object" ? Object.entries(v as Record<string, unknown>) : [];
    return (
      <span className="cass-coll">
        {"{"}{" "}
        {ent.map(([k, val], i) => (
          <span key={k}>
            {i ? ", " : ""}
            <span className="cass-map-k">{k}</span>:{" "}
            <span className="cass-map-v">
              <Member x={val} />
            </span>
          </span>
        ))}{" "}
        {"}"}
      </span>
    );
  }
  if (bt === "timestamp") return <span style={{ color: cqlColor(type) }}>{fmtTimestamp(v)}</span>;
  if (bt === "boolean") return <span style={{ color: cqlColor(type) }}>{String(v)}</span>;
  if (bt === "uuid" || bt === "timeuuid")
    return (
      <span className="cass-uuid" style={{ color: cqlColor(type) }} title={String(v)}>
        {String(v)}
      </span>
    );
  return <span style={{ color: cqlColor(type) }}>{String(v)}</span>;
}

export function KeyBadge({ kind }: { kind: ColumnKind }) {
  const t = useT();
  if (kind === "partition_key")
    return (
      <span className="cass-kbadge pk" title={t("cass.badge.partitionKey")}>
        {t("cass.badge.pk")}
      </span>
    );
  if (kind === "clustering")
    return (
      <span className="cass-kbadge ck" title={t("cass.badge.clusteringColumn")}>
        {t("cass.badge.ck")}
      </span>
    );
  if (kind === "static")
    return (
      <span className="cass-kbadge st" title={t("cass.badge.staticColumn")}>
        {t("cass.badge.st")}
      </span>
    );
  return null;
}
