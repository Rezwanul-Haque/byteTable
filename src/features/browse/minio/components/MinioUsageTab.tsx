// Storage use: what every bucket really takes, listed or not.

import { fmtNumber } from "../../../../shared/i18n";
import { useT } from "../../../../shared/i18n/useT";
import { Btn } from "../../../../shared/ui/Btn";
import { Icon } from "../../../../shared/ui/Icon";
import type { ServerUsage } from "../api";
import { useMn } from "../context";
import { useAllStats } from "../hooks/useCounts";
import { fmtBytes } from "../objects";

export function MinioUsageTab({
  usage,
  onOpenBucket,
  onOpenSettings,
}: {
  usage: ServerUsage | null;
  onOpenBucket: (bucket: string) => void;
  onOpenSettings: (bucket: string) => void;
}) {
  const t = useT();
  const { buckets, store } = useMn();
  const { stats, stopped, setStopped } = useAllStats(buckets.map((b) => b.name));
  const regions = new Set(buckets.flatMap((b) => b.place ?? [])).size;
  const rows = buckets
    .map(({ name }) => {
      const s = stats[name];
      const scan = usage?.buckets[name];
      const uploads = s?.uploads.reduce((a, u) => a + u.size, 0) ?? 0;
      // The server's own scan stands in until the count is here. It does not
      // split current data from earlier versions.
      const current = s?.size ?? scan?.size ?? 0;
      const hidden = s?.hidden ?? 0;
      return {
        name,
        known: !!s || !!scan,
        done: !!s?.done,
        objects: s?.objects ?? scan?.objects ?? 0,
        current,
        hidden,
        uploads,
        total: current + hidden + uploads,
      };
    })
    .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
  const sum = (f: (r: (typeof rows)[number]) => number) => rows.reduce((a, r) => a + f(r), 0);
  const total = sum((r) => r.total);
  const unseen = sum((r) => r.hidden + r.uploads);
  const max = Math.max(1, ...rows.map((r) => r.total));
  const pct = (n: number) => (n / max) * 100 + "%";
  const counting = rows.some((r) => !r.done);
  return (
    <div className="cs-pane mn" data-screen-label="MinIO storage use">
      <div className="mn-set">
        <header className="mn-set-h">
          <Icon name="donut_small" size={22} style={{ color: "var(--accent)" }} />
          <div>
            <h2 className="ui">{t("minio.usage.title")}</h2>
            <span role="status">
              {t("minio.count.buckets", { count: buckets.length })}
              {usage ? " · " + t("minio.usage.drives", { count: usage.drives }) : ""}
              {store.scansUsage ? "" : " · " + store.name}
              {store.homePlace && regions
                ? " · " + t("objstore.s3.regions", { count: regions })
                : ""}
              {counting && !stopped ? " · " + t("minio.counting") : ""}
            </span>
          </div>
          <div style={{ flex: 1 }} />
          {counting ? (
            <Btn
              small
              variant="tonal"
              icon={stopped ? "play_arrow" : "stop"}
              onClick={() => setStopped(!stopped)}
            >
              {t(stopped ? "minio.usage.resume" : "minio.usage.stop")}
            </Btn>
          ) : null}
        </header>
        <div className="mn-stats">
          <div>
            <b>{fmtBytes(total)}</b>
            <span>{t("minio.usage.inBuckets")}</span>
          </div>
          {usage?.capacity ? (
            <div>
              <b>{Math.round((usage.used / usage.capacity) * 100)}%</b>
              <span>{t("minio.usage.full", { size: fmtBytes(usage.capacity) })}</span>
            </div>
          ) : null}
          <div>
            <b>{fmtNumber(sum((r) => r.objects))}</b>
            <span>{t("minio.stat.objects")}</span>
          </div>
          <div className={unseen ? "warn" : ""}>
            <b>{fmtBytes(unseen)}</b>
            <span>{t("minio.usage.unseen")}</span>
          </div>
        </div>
        <section className="mn-card">
          <div className="mn-card-h">
            <div>
              <h3>{t("minio.usage.by")}</h3>
              <p>{t("minio.usage.byBody")}</p>
            </div>
            <div className="mn-legend">
              <span>
                <i className="cur" />
                {t("minio.usage.current")}
              </span>
              {store.versioning ? (
                <span>
                  <i className="old" />
                  {t("minio.earlier")}
                </span>
              ) : null}
              <span>
                <i className="up" />
                {t("minio.unfinished")}
              </span>
            </div>
          </div>
          {rows.map((r) => (
            <div key={r.name} className="mn-use">
              <button
                type="button"
                className="mn-use-n"
                onClick={() => onOpenBucket(r.name)}
                title={t("minio.usage.browse", { bucket: r.name })}
              >
                {r.name}
              </button>
              <div
                className="mn-use-bar"
                role="img"
                aria-label={t("minio.usage.bar", {
                  bucket: r.name,
                  current: fmtBytes(r.current),
                  earlier: fmtBytes(r.hidden),
                  uploads: fmtBytes(r.uploads),
                })}
              >
                <i className="cur" style={{ width: pct(r.current) }} />
                <i className="old" style={{ width: pct(r.hidden) }} />
                <i className="up" style={{ width: pct(r.uploads) }} />
              </div>
              <span className="mn-use-t">{r.known ? fmtBytes(r.total) : "…"}</span>
              <span className="mn-use-o">
                {r.known ? t("minio.count.objects", { count: r.objects }) : ""}
              </span>
              <button
                type="button"
                className="mn-use-set"
                onClick={() => onOpenSettings(r.name)}
                aria-label={t("minio.bar.settings", { bucket: r.name })}
                title={t("minio.bar.settings", { bucket: r.name })}
              >
                <Icon name="tune" size={14} />
              </button>
            </div>
          ))}
          <p className="mn-card-note">
            {t(
              store.scansUsage
                ? "minio.usage.note"
                : store.paidRequests
                  ? "objstore.s3.usageNote"
                  : "objstore.r2.usageNote",
            )}
          </p>
        </section>
      </div>
    </div>
  );
}
