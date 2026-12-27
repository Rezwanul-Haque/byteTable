// Bucket settings: one card per setting, each reading and writing the real one.
// A card whose setting this key may not read says so in place.

import { useCallback, useEffect, useState } from "react";

import { appErrorMessage } from "../../../../shared/api/error";
import { fmtDate, fmtNumber } from "../../../../shared/i18n";
import { useT } from "../../../../shared/i18n/useT";
import { Btn } from "../../../../shared/ui/Btn";
import { Icon } from "../../../../shared/ui/Icon";
import { Select } from "../../../../shared/ui/Select";
import { useToast } from "../../../../shared/ui/toastContext";
import { highlightJSON } from "../../shared/jsonCell";
import {
  minioAddRule,
  minioBucketSettings,
  minioClearUploads,
  minioCountOlder,
  minioRemoveRule,
  minioSetBucketTags,
  minioSetQuota,
  minioSetVersioning,
  minioStop,
  type Bucket,
  type BucketSettings,
  type LifecycleRule,
  type RuleKind,
} from "../api";
import { ago, useMn, when } from "../context";
import { useBucketStat } from "../hooks/useCounts";
import { fmtBytes, GB, parseGb } from "../objects";
import { MnBucketIcon, MnMsg, MnPairs, MnSeg } from "./MnBits";
import { MnAccess, MnBucketDanger } from "./MnBucketDialogs";

type T = ReturnType<typeof useT>;

function ruleText(t: T, r: LifecycleRule): string {
  const parts = [
    r.expireDays ? t("minio.rule.expire", { count: r.expireDays }) : null,
    r.noncurrentDays ? t("minio.rule.noncurrent", { count: r.noncurrentDays }) : null,
    r.abortDays ? t("minio.rule.abort", { count: r.abortDays }) : null,
    r.other ? t("minio.rule.other") : null,
  ].filter((p) => p !== null);
  return parts.join(" · ") + (r.enabled ? "" : " " + t("minio.rule.off"));
}

/** Adding a clean-up rule. It says how much would go at once. */
function RuleForm({
  bucket,
  onCancel,
  onAdd,
}: {
  bucket: Bucket;
  onCancel: () => void;
  onAdd: (rule: { kind: RuleKind; days: number; prefix: string }) => Promise<void>;
}) {
  const t = useT();
  const { handleId, isMinio } = useMn();
  const [kind, setKind] = useState<RuleKind>("objects");
  const [daysText, setDays] = useState("30");
  const [prefix, setPrefix] = useState("");
  const [counted, setCounted] = useState<{ of: string; n: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const days = parseInt(daysText, 10) || 0;
  const start = prefix.trim();
  const of = days + "/" + start;
  const older = counted?.of === of ? counted.n : null;
  const warns = kind === "objects" && bucket.versioning === "off" && days > 0;
  useEffect(() => {
    if (!warns) return;
    const runId = crypto.randomUUID();
    let live = true;
    const timer = setTimeout(() => {
      minioCountOlder(handleId, bucket.name, start, days, runId)
        .then((n) => live && setCounted({ of, n }))
        .catch(() => {});
    }, 400);
    return () => {
      live = false;
      clearTimeout(timer);
      void minioStop(runId);
    };
  }, [warns, handleId, bucket.name, start, days, of]);
  const options: { value: RuleKind; label: string }[] = [
    { value: "objects", label: t("minio.rule.kindObjects") },
    ...(bucket.versioning === "off"
      ? []
      : [{ value: "versions" as const, label: t("minio.rule.kindVersions") }]),
    // MinIO has no such rule: it clears them by itself.
    ...(isMinio ? [] : [{ value: "uploads" as const, label: t("minio.rule.kindUploads") }]),
  ];
  return (
    <div className="mn-ruleform">
      <div className="mn-rf-kind">
        <span>{t("minio.rule.what")}</span>
        <Select
          value={kind}
          options={options}
          onChange={setKind}
          mono={false}
          aria-label={t("minio.rule.what")}
        />
      </div>
      <label className="days">
        <span>{t("minio.rule.days")}</span>
        <input
          className="ckv-input"
          value={daysText}
          inputMode="numeric"
          onChange={(e) => setDays(e.target.value.replace(/\D/g, "").slice(0, 5))}
        />
      </label>
      <label className="grow">
        <span>{t("minio.rule.prefix")}</span>
        <input
          className="ckv-input"
          value={prefix}
          spellCheck={false}
          placeholder={t("minio.rule.whole")}
          onChange={(e) => setPrefix(e.target.value)}
        />
      </label>
      <Btn small variant="text" onClick={onCancel}>
        {t("common.cancel")}
      </Btn>
      <Btn
        small
        variant="filled"
        disabled={days < 1 || busy}
        onClick={() => {
          setBusy(true);
          void onAdd({ kind, days, prefix: start }).finally(() => setBusy(false));
        }}
      >
        {t("minio.rule.addIt")}
      </Btn>
      {warns ? (
        <MnMsg bad={!!older} icon={older ? "warning" : "info"}>
          {older === null ? t("minio.counting") : t("minio.rule.older", { count: older })}
        </MnMsg>
      ) : null}
      {isMinio ? <MnMsg>{t("minio.rule.minioUploads")}</MnMsg> : null}
    </div>
  );
}

export function MinioBucketTab({
  name,
  onOpenBucket,
  onGone,
}: {
  name: string;
  onOpenBucket: (bucket: string) => void;
  onGone: (bucket: string) => void;
}) {
  const t = useT();
  const toast = useToast();
  const { handleId, buckets, blocked: blockedIn, failed, touch, revOf, reloadBuckets } = useMn();
  const bucket = buckets.find((b) => b.name === name);
  const blocked = blockedIn(name);
  const rev = revOf(name);
  const stat = useBucketStat(bucket ? name : null);
  const [settings, setSettings] = useState<BucketSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [ask, setAsk] = useState<"access" | "empty" | "delete" | null>(null);
  const [adding, setAdding] = useState(false);
  const [limitText, setLimitText] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setSettings(await minioBucketSettings(handleId, name));
      setError(null);
    } catch (e) {
      setError(appErrorMessage(e, t("minio.set.failed")));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [handleId, name]);
  useEffect(() => {
    void load();
  }, [load, rev]);

  if (!bucket) {
    return (
      <div className="cs-pane mn">
        <div className="ckv-empty">
          <Icon name="inventory_2" size={28} />
          <b>{t("minio.set.gone")}</b>
          <span>{t("minio.set.goneBody")}</span>
        </div>
      </div>
    );
  }

  /** Save one setting, then read them all again. */
  const save = async (call: () => Promise<unknown>, said?: string): Promise<boolean> => {
    setBusy(true);
    try {
      await call();
      if (said) toast(said, "ok");
      await Promise.all([load(), reloadBuckets()]);
      return true;
    } catch (e) {
      // One refused setting says nothing about uploading, so the rest stay on.
      failed(name, e, false);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const flags = settings?.flags ?? bucket;
  const { access, listable, versioning, lock } = flags;
  const uploads = stat?.uploads ?? [];
  const uploadBytes = uploads.reduce((a, u) => a + u.size, 0);
  const total = stat ? stat.size + stat.hidden + uploadBytes : 0;
  const limit = settings?.quota.kind === "known" ? settings.quota.limit : null;
  const used = limit ? Math.min(100, Math.round((total / limit) * 100)) : 0;
  const newLimit = limitText === null ? null : parseGb(limitText);
  const off = blocked !== null || busy;
  const isEmpty =
    !!stat?.done && stat.objects + stat.versions + stat.markers + uploads.length === 0;
  const policy = settings?.policy.value ?? null;

  return (
    <div className="cs-pane mn" data-screen-label={"MinIO bucket settings"}>
      <div className="mn-set">
        <header className="mn-set-h">
          <MnBucketIcon access={access} size={22} />
          <div>
            <h2>{name}</h2>
            {bucket.created ? (
              <span>{t("minio.set.created", { date: fmtDate(bucket.created) })}</span>
            ) : null}
          </div>
          <div style={{ flex: 1 }} />
          <Btn small variant="tonal" icon="folder_open" onClick={() => onOpenBucket(name)}>
            {t("minio.set.browse")}
          </Btn>
        </header>
        {error ? <MnMsg bad>{error}</MnMsg> : null}
        {blocked ? <MnMsg icon="lock">{blocked}</MnMsg> : null}

        <div className="mn-stats" aria-busy={!stat?.done}>
          <div>
            <b>{stat ? fmtNumber(stat.objects) : "…"}</b>
            <span>{t("minio.stat.objects")}</span>
          </div>
          <div>
            <b>{stat ? fmtBytes(stat.size) : "…"}</b>
            <span>{t("minio.stat.current")}</span>
          </div>
          <div>
            <b>{stat ? fmtBytes(stat.hidden) : "…"}</b>
            <span>{t("minio.stat.earlier")}</span>
          </div>
          <div className={uploads.length ? "warn" : ""}>
            <b>{stat ? fmtBytes(uploadBytes) : "…"}</b>
            <span>{t("minio.stat.uploads")}</span>
          </div>
        </div>

        <section className="mn-card">
          <div className="mn-card-h">
            <div>
              <h3>{t("minio.acc.title")}</h3>
              <p>
                {t(`minio.acc.${access}`)}
                {listable ? " " + t("minio.acc.listable") : ""}
              </p>
            </div>
            <MnSeg
              label={t("minio.acc.title")}
              value={access}
              options={[
                {
                  value: "private",
                  label: t("minio.acc.privateBtn"),
                  disabled: off || access === "unknown",
                },
                {
                  value: "public-read",
                  label: t("minio.acc.publicBtn"),
                  disabled: off || access === "unknown",
                },
                ...(access === "public-write"
                  ? [{ value: "public-write" as const, label: t("minio.access.public-write") }]
                  : []),
                ...(access === "custom"
                  ? [{ value: "custom" as const, label: t("minio.acc.customBtn") }]
                  : []),
              ]}
              onPick={() => setAsk("access")}
            />
          </div>
          {policy ? (
            <details className="mn-policy">
              <summary>
                {t(access === "custom" ? "minio.acc.ownPolicy" : "minio.acc.policy")}
              </summary>
              {/* `highlightJSON` escapes the text before it adds its spans. */}
              <pre tabIndex={0} dangerouslySetInnerHTML={{ __html: highlightJSON(policy) }} />
            </details>
          ) : null}
          {settings?.policy.error ? <MnMsg icon="lock">{settings.policy.error}</MnMsg> : null}
        </section>

        <section className="mn-card">
          <div className="mn-card-h">
            <div>
              <h3>{t("minio.earlier")}</h3>
              <p>{t(`minio.vers.${versioning}`)}</p>
            </div>
            <MnSeg
              label={t("minio.earlier")}
              value={versioning}
              options={[
                versioning === "off"
                  ? { value: "off" as const, label: t("minio.vers.offBtn") }
                  : {
                      value: "paused" as const,
                      label: t("minio.vers.pausedBtn"),
                      disabled: off || !!lock || versioning === "unknown",
                    },
                {
                  value: "on" as const,
                  label: t("minio.vers.onBtn"),
                  disabled: off || versioning === "unknown",
                },
              ]}
              onPick={(v) =>
                void save(
                  () => minioSetVersioning(handleId, name, v === "on"),
                  t(v === "on" ? "minio.vers.nowOn" : "minio.vers.nowPaused", { bucket: name }),
                )
              }
            />
          </div>
          <p className="mn-card-note">
            {t(
              lock
                ? "minio.vers.noteLock"
                : versioning === "off"
                  ? "minio.vers.noteOff"
                  : "minio.vers.noteOn",
            )}
          </p>
          {lock ? (
            <div className="mn-lockrow">
              <Icon name="lock" size={15} />
              <span>
                <b>
                  {lock.days
                    ? t("minio.lock.rule", { mode: lock.mode, count: lock.days })
                    : t("minio.lock.noRule")}
                </b>{" "}
                {t(lock.days ? "minio.lock.body" : "minio.lock.noRuleBody")}
              </span>
            </div>
          ) : null}
        </section>

        <section className="mn-card">
          <div className="mn-card-h">
            <div>
              <h3>{t("minio.rule.title")}</h3>
              <p>{t("minio.rule.body")}</p>
            </div>
            {!adding && !settings?.rules.error ? (
              <Btn
                small
                variant="tonal"
                icon="add"
                disabled={off}
                title={blocked ?? undefined}
                onClick={() => setAdding(true)}
              >
                {t("minio.rule.add")}
              </Btn>
            ) : null}
          </div>
          {settings?.rules.error ? <MnMsg icon="lock">{settings.rules.error}</MnMsg> : null}
          {settings?.rules.value?.map((r) => (
            <div key={r.id} className="mn-rule">
              <Icon name="auto_delete" size={15} />
              <span>{ruleText(t, r)}</span>
              <code>{r.prefix ? r.prefix + "*" : t("minio.rule.whole")}</code>
              <button
                type="button"
                disabled={off}
                onClick={() =>
                  void save(() => minioRemoveRule(handleId, name, r.id), t("minio.rule.removed"))
                }
                aria-label={t("minio.rule.remove")}
                title={blocked ?? t("minio.rule.remove")}
              >
                <Icon name="close" size={14} />
              </button>
            </div>
          ))}
          {settings?.rules.value?.length === 0 && !adding ? (
            <p className="mn-card-note">{t("minio.rule.none")}</p>
          ) : null}
          {adding ? (
            <RuleForm
              bucket={{ ...bucket, ...flags }}
              onCancel={() => setAdding(false)}
              onAdd={async (rule) => {
                const ok = await save(
                  () => minioAddRule(handleId, name, rule),
                  t("minio.rule.added"),
                );
                if (ok) setAdding(false);
              }}
            />
          ) : null}
        </section>

        {settings?.quota.kind === "known" ? (
          <section className="mn-card">
            <div className="mn-card-h">
              <div>
                <h3>{t("minio.quota.title")}</h3>
                <p>
                  {limit
                    ? t("minio.quota.has", { size: fmtBytes(limit) })
                    : t("minio.quota.hasNone")}
                </p>
              </div>
              {limitText === null ? (
                <Btn
                  small
                  variant="tonal"
                  icon="edit"
                  disabled={off}
                  title={blocked ?? undefined}
                  onClick={() => setLimitText(limit ? String(+(limit / GB).toFixed(3)) : "")}
                >
                  {t(limit ? "minio.quota.change" : "minio.quota.set")}
                </Btn>
              ) : (
                <div className="mn-quota-ed">
                  <input
                    className={"ckv-input" + (Number.isNaN(newLimit) ? " bad" : "")}
                    autoFocus
                    value={limitText}
                    inputMode="decimal"
                    aria-label={t("minio.new.limit")}
                    placeholder={t("minio.quota.none")}
                    onChange={(e) => setLimitText(e.target.value)}
                  />
                  <span>GB</span>
                  <Btn small variant="text" onClick={() => setLimitText(null)}>
                    {t("common.cancel")}
                  </Btn>
                  <Btn
                    small
                    variant="filled"
                    disabled={Number.isNaN(newLimit) || busy}
                    onClick={() =>
                      void save(
                        () => minioSetQuota(handleId, name, newLimit),
                        t(newLimit ? "minio.quota.saved" : "minio.quota.removed"),
                      ).then((ok) => ok && setLimitText(null))
                    }
                  >
                    {t("common.save")}
                  </Btn>
                </div>
              )}
            </div>
            {limit && stat ? (
              <>
                <div
                  className="mn-meter"
                  role="meter"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={used}
                  aria-label={t("minio.quota.title")}
                >
                  <div className={used >= 90 ? "hot" : ""} style={{ width: used + "%" }} />
                </div>
                <p className="mn-card-note">
                  {t("minio.quota.used", {
                    used: fmtBytes(total),
                    limit: fmtBytes(limit),
                    n: used,
                  })}
                  {used >= 90 ? " " + t("minio.quota.soon") : ""}
                </p>
              </>
            ) : null}
          </section>
        ) : null}

        {uploads.length ? (
          <section className="mn-card">
            <div className="mn-card-h">
              <div>
                <h3>{t("minio.unfinished")}</h3>
                <p>{t("minio.ups.body", { size: fmtBytes(uploadBytes) })}</p>
              </div>
              <Btn
                small
                variant="tonal"
                icon="delete_sweep"
                disabled={off}
                title={blocked ?? undefined}
                onClick={() =>
                  void save(async () => {
                    const n = await minioClearUploads(handleId, name);
                    toast(t("minio.ups.cleared", { count: n }), "ok");
                    touch(name);
                  })
                }
              >
                {t("minio.ups.clearAll")}
              </Btn>
            </div>
            {uploads.map((u) => (
              <div key={u.id} className="mn-rule">
                <Icon name="upload_file" size={15} />
                <span>
                  <code>{u.key}</code>
                </span>
                <em title={when(u.started)}>
                  {t("minio.up.parts", { count: u.parts })} · {fmtBytes(u.size)} ·{" "}
                  {t("minio.ups.started", { when: ago(u.started) })}
                </em>
                <button
                  type="button"
                  disabled={off}
                  onClick={() =>
                    void save(async () => {
                      await minioClearUploads(handleId, name, u.id);
                      touch(name);
                    }, t("minio.ups.clearedOne"))
                  }
                  aria-label={t("minio.ups.clearOne", { key: u.key })}
                  title={blocked ?? t("minio.ups.clearOne", { key: u.key })}
                >
                  <Icon name="close" size={14} />
                </button>
              </div>
            ))}
          </section>
        ) : null}

        <section className="mn-card">
          <div className="mn-card-h">
            <div>
              <h3>{t("minio.btags.title")}</h3>
              <p>{t("minio.btags.body")}</p>
            </div>
          </div>
          {settings?.tags.error ? (
            <MnMsg icon="lock">{settings.tags.error}</MnMsg>
          ) : (
            <MnPairs
              chips
              pairs={settings?.tags.value ?? {}}
              disabled={blocked ?? (settings ? null : "")}
              namePlaceholder={t("minio.tags.tag")}
              nameLabel={t("minio.tags.nameLabel")}
              valueLabel={t("minio.tags.valueLabel")}
              addLabel={t("minio.tags.add")}
              onChange={(next) => save(() => minioSetBucketTags(handleId, name, next))}
            />
          )}
        </section>

        <section className="mn-card danger">
          <div className="mn-card-h">
            <div>
              <h3>{t("minio.danger.empty")}</h3>
              <p>{t("minio.danger.emptyWhat")}</p>
            </div>
            <button
              type="button"
              className="btn btn-danger btn-small"
              disabled={off || isEmpty}
              title={blocked ?? undefined}
              onClick={() => setAsk("empty")}
            >
              <Icon name="delete_sweep" size={15} />
              <span>{t("minio.danger.emptyBtn")}</span>
            </button>
          </div>
          <div className="mn-card-h">
            <div>
              <h3>{t("minio.danger.delete")}</h3>
              <p>{t("minio.danger.deleteWhat")}</p>
            </div>
            <button
              type="button"
              className="btn btn-danger btn-small"
              disabled={off}
              title={blocked ?? undefined}
              onClick={() => setAsk("delete")}
            >
              <Icon name="delete_forever" size={15} />
              <span>{t("minio.danger.deleteBtn")}</span>
            </button>
          </div>
        </section>
      </div>

      {ask === "access" ? (
        <MnAccess
          bucket={{ ...bucket, ...flags }}
          objects={stat?.objects}
          onClose={() => setAsk(null)}
          onDone={() => {
            setAsk(null);
            void Promise.all([load(), reloadBuckets()]);
          }}
        />
      ) : null}
      {ask === "empty" || ask === "delete" ? (
        <MnBucketDanger
          bucket={{ ...bucket, ...flags }}
          stat={stat}
          remove={ask === "delete"}
          onClose={() => setAsk(null)}
          onDone={(count, bad, why) => {
            const removed = ask === "delete";
            setAsk(null);
            touch(name);
            if (bad) {
              toast(t("minio.del.someFailed", { done: count, failed: bad, why: why ?? "" }), "err");
              return;
            }
            toast(
              removed
                ? t("minio.danger.deleted", { bucket: name })
                : t("minio.danger.emptied", { bucket: name }),
              "ok",
            );
            if (removed) onGone(name);
          }}
        />
      ) : null}
    </div>
  );
}
