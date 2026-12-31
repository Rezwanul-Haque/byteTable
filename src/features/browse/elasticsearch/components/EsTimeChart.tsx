// Matches over time: one bar per slice of time. Hover or focus a bar to read
// it, click it to narrow the search to that slice.

import { useState, type CSSProperties } from "react";

import { fmtNumber, intlTag } from "../../../../shared/i18n";
import { useT } from "../../../../shared/i18n/useT";
import { IconBtn } from "../../../../shared/ui/IconBtn";
import { esHistogram, esTimeBounds, type JsonObject } from "../api";
import { useEs } from "../context";
import { sliceLabel, stepFor, timeLabel } from "../histogram";
import { useLoad } from "../hooks/useLoad";
import { EsError } from "./EsBits";

const DAY = 86_400_000;

export function EsTimeChart({
  name,
  query,
  field,
  skipClosed,
  zoomed,
  onZoom,
  onReset,
  onHide,
}: {
  name: string;
  query: JsonObject | null;
  field: string;
  skipClosed: boolean;
  zoomed: boolean;
  /** Keep only `from` ≤ time < `to`. */
  onZoom: (from: number, to: number) => void;
  onReset: () => void;
  onHide: () => void;
}) {
  const t = useT();
  const { handleId, rev } = useEs();
  const [hover, setHover] = useState<number | null>(null);
  const key = JSON.stringify([name, query, field, rev]);
  const { data, error } = useLoad(key, async () => {
    const range = await esTimeBounds(handleId, name, query, field, skipClosed);
    if (!range) return { step: null, bars: [] };
    const step = stepFor(range.from, range.to);
    const bars = await esHistogram(handleId, name, query, field, step.interval, skipClosed);
    return { step, bars };
  });
  const bars = data?.bars ?? [];
  const step = data?.step ?? null;
  const ms = step?.ms ?? 0;
  const max = bars.reduce((a, b) => Math.max(a, b.count), 0);
  const total = bars.reduce((a, b) => a + b.count, 0);
  const label = (at: number) => sliceLabel(at, ms, intlTag());
  const last = bars.length - 1;
  const ticks = bars.length > 2 ? [0, Math.floor(last / 2), last] : bars.map((_, i) => i);
  const over = hover === null ? undefined : bars[hover];
  const span = (at: number) =>
    label(at) +
    (ms < DAY ? " – " + timeLabel(at + ms, intlTag()) : ms > DAY ? " – " + label(at + ms - 1) : "");
  const per = step ? t(`elastic.step.${step.interval}`) : "";
  return (
    <section className="es-chart" aria-label={t("elastic.chart.label", { field })}>
      <div className="es-chart-h">
        <b>{data ? t("elastic.chart.total", { count: total }) : t("elastic.loading")}</b>
        <span>
          <code>{field}</code>
          {per ? " · " + t("elastic.chart.per", { step: per }) : ""}
        </span>
        <div style={{ flex: 1 }} />
        {zoomed ? (
          <button type="button" className="mn-link" onClick={onReset}>
            {t("elastic.chart.out")}
          </button>
        ) : null}
        <IconBtn icon="close" size={15} title={t("elastic.chart.hide")} onClick={onHide} />
      </div>
      {error ? <EsError message={error} /> : null}
      {data && !bars.length ? (
        <p className="es-chart-none">{t("elastic.chart.none", { field })}</p>
      ) : null}
      {bars.length ? (
        <div className="es-chart-plot">
          <div className="es-chart-y" aria-hidden="true">
            <span>{fmtNumber(max)}</span>
            <span>0</span>
          </div>
          <div className="es-chart-bars" onMouseLeave={() => setHover(null)}>
            {bars.map((b, i) => (
              <button
                key={b.t}
                type="button"
                className={"es-bar" + (hover === i ? " on" : "")}
                disabled={!b.count}
                onMouseEnter={() => setHover(i)}
                onFocus={() => setHover(i)}
                onBlur={() => setHover(null)}
                onClick={() => {
                  setHover(null);
                  onZoom(b.t, b.t + ms);
                }}
                aria-label={
                  t("elastic.chart.matches", { count: b.count }) +
                  ", " +
                  span(b.t) +
                  ". " +
                  t("elastic.chart.in")
                }
              >
                <i style={{ height: b.count ? Math.max(3, (b.count / max) * 100) + "%" : 0 }} />
              </button>
            ))}
            {over ? (
              <div
                className="es-chart-tip"
                aria-hidden="true"
                style={{ "--x": ((hover! + 0.5) / bars.length) * 100 + "%" } as CSSProperties}
              >
                <b>{t("elastic.chart.matches", { count: over.count })}</b>
                <span>{span(over.t)}</span>
              </div>
            ) : null}
          </div>
          <div className="es-chart-x" aria-hidden="true">
            {ticks.map((i) => (
              <span key={i} style={{ left: ((i + 0.5) / bars.length) * 100 + "%" }}>
                {label(bars[i]!.t)}
              </span>
            ))}
          </div>
        </div>
      ) : null}
      {bars.length ? (
        <table className="es-sr">
          <caption>{t("elastic.chart.label", { field })}</caption>
          <thead>
            <tr>
              <th>{t("elastic.chart.from")}</th>
              <th>{t("elastic.chart.count")}</th>
            </tr>
          </thead>
          <tbody>
            {bars.map((b) => (
              <tr key={b.t}>
                <td>{label(b.t)}</td>
                <td>{b.count}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
    </section>
  );
}
