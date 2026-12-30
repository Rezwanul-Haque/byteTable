// The bucket dialogs: create, empty, delete, who can read it.

import { useEffect, useRef, useState } from "react";

import { fmtDate, fmtNumber } from "../../../../shared/i18n";
import { useT } from "../../../../shared/i18n/useT";
import { Btn } from "../../../../shared/ui/Btn";
import { Icon } from "../../../../shared/ui/Icon";
import { Select } from "../../../../shared/ui/Select";
import { useToast } from "../../../../shared/ui/toastContext";
import {
  minioBucketSettings,
  minioCreateBucket,
  minioEmptyBucket,
  minioSetPublic,
  minioSetPublicBlock,
  minioStop,
  type Bucket,
  type BucketStat,
} from "../api";
import { inFuture, placeIn, placeName, useMn } from "../context";
import { bucketProblem, fmtBytes, parseGb } from "../objects";
import { MnModal, MnMsg, MnNote, MnSwitch } from "./MnBits";

const NEW_PRIVATE = {
  policy: "minio.new.private",
  guarded: "objstore.s3.newPrivate",
  external: "objstore.r2.newPrivate",
} as const;

export function MnNewBucket({
  onClose,
  onDone,
}: {
  onClose: () => void;
  onDone: (name: string, limitFailed: string | null) => void;
}) {
  const t = useT();
  const { handleId, store, buckets, failed, hasLimits } = useMn();
  const input = useRef<HTMLInputElement>(null);
  const [name, setName] = useState("");
  const [versioning, setVersioning] = useState(false);
  const [lock, setLock] = useState(false);
  const [limitText, setLimitText] = useState("");
  /** "" leaves it to the store. */
  const [place, setPlace] = useState(store.homePlace ?? "");
  const [busy, setBusy] = useState(false);
  const n = name.trim();
  const problem = bucketProblem(
    n,
    buckets.map((b) => b.name),
  );
  const limit = parseGb(limitText);
  const badLimit = Number.isNaN(limit);
  const ok = !!n && !problem && !badLimit && !busy;
  const go = async () => {
    if (!ok) return;
    setBusy(true);
    try {
      onDone(
        n,
        await minioCreateBucket(handleId, {
          name: n,
          versioning,
          lock,
          limit,
          place: place || null,
        }),
      );
    } catch (e) {
      failed(n, e, false);
      setBusy(false);
    }
  };
  return (
    <MnModal title={t("minio.new.title")} onClose={onClose} initialFocusRef={input}>
      <label className="ckv-field">
        <span>
          {t("minio.new.name")} <em>{t("minio.new.nameHint")}</em>
        </span>
        <input
          ref={input}
          className={"ckv-input" + (problem ? " bad" : "")}
          value={name}
          spellCheck={false}
          autoCapitalize="off"
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void go();
          }}
          placeholder="byteshop-uploads"
        />
      </label>
      {problem ? (
        <MnMsg bad>{t(problem)}</MnMsg>
      ) : store.globalNames ? (
        <MnMsg>{t("objstore.s3.globalNames")}</MnMsg>
      ) : null}
      {store.places.length ? (
        <div className="ckv-field">
          <span>
            {t(store.homePlace ? "objstore.s3.regionTitle" : "minio.place.title")}{" "}
            <em>{t(store.homePlace ? "objstore.s3.regionHint" : "minio.place.hint")}</em>
          </span>
          <Select
            className="mn-place"
            value={place}
            options={(store.homePlace ? store.places : ["", ...store.places]).map((p) => ({
              value: p,
              label: placeName(t, p),
            }))}
            onChange={setPlace}
            mono={false}
            aria-label={t(store.homePlace ? "objstore.s3.regionTitle" : "minio.place.title")}
          />
        </div>
      ) : null}
      {store.versioning ? (
        <div className="mn-opt">
          <div>
            <b>{t("minio.new.versions")}</b>
            <span>{t("minio.new.versionsBody")}</span>
          </div>
          <MnSwitch
            on={versioning || lock}
            onChange={setVersioning}
            label={t("minio.new.versions")}
            disabled={lock}
          />
        </div>
      ) : (
        <MnNote
          tone="warn"
          icon="history_toggle_off"
          title={t("minio.new.noVersions", { name: store.name })}
        >
          {t("minio.new.noVersionsBody")}
        </MnNote>
      )}
      {store.lock ? (
        <div className="mn-opt">
          <div>
            <b>{t("minio.new.lock")}</b>
            <span>{t("minio.new.lockBody")}</span>
          </div>
          <MnSwitch on={lock} onChange={setLock} label={t("minio.new.lock")} />
        </div>
      ) : null}
      {hasLimits ? (
        <label className="ckv-field">
          <span>
            {t("minio.new.limit")} <em>{t("minio.optional")}</em>
          </span>
          <input
            className={"ckv-input" + (badLimit ? " bad" : "")}
            value={limitText}
            inputMode="decimal"
            onChange={(e) => setLimitText(e.target.value)}
            placeholder={t("minio.quota.none")}
          />
        </label>
      ) : null}
      <p className="cs-modal-p">{t(NEW_PRIVATE[store.access])}</p>
      <div className="modal-actions">
        <Btn variant="text" onClick={onClose}>
          {t("common.cancel")}
        </Btn>
        <Btn variant="filled" icon="add" disabled={!ok} onClick={() => void go()}>
          {t("minio.new.create")}
        </Btn>
      </div>
    </MnModal>
  );
}

/** Empty a bucket, or delete it with everything in it. Always asks its name. */
export function MnBucketDanger({
  bucket,
  stat,
  remove,
  onClose,
  onDone,
}: {
  bucket: Bucket;
  stat: BucketStat | null;
  remove: boolean;
  onClose: () => void;
  onDone: (count: number, failed: number, why: string | null) => void;
}) {
  const t = useT();
  const { handleId, production, failed, touch } = useMn();
  const input = useRef<HTMLInputElement>(null);
  const [typed, setTyped] = useState("");
  const [progress, setProgress] = useState<number | null>(null);
  const run = useRef("");
  const versioned = bucket.versioning !== "off";
  const holds = !stat || stat.objects + stat.versions + stat.markers + stat.uploads.length > 0;
  const lockedUntil = stat?.lockedUntil ?? null;
  const until = inFuture(lockedUntil) ? lockedUntil : null;
  const ok = typed.trim() === bucket.name && progress === null && until === null;
  const go = async () => {
    if (!ok) return;
    setProgress(0);
    run.current = crypto.randomUUID();
    try {
      const d = await minioEmptyBucket(handleId, bucket.name, remove, run.current, setProgress);
      onDone(d.count, d.failed, d.firstFailure?.message ?? null);
    } catch (e) {
      failed(bucket.name, e, false);
      touch(bucket.name);
      setProgress(null);
    }
  };
  return (
    <MnModal
      title={t(remove ? "minio.danger.deleteTitle" : "minio.danger.emptyTitle")}
      onClose={progress === null ? onClose : () => {}}
      width={490}
      initialFocusRef={input}
    >
      <div className="mn-del-what">
        <code>{bucket.name}</code>
        <span>
          {stat
            ? t("minio.count.objects", { count: stat.objects }) +
              " · " +
              fmtBytes(stat.size + stat.hidden + stat.uploads.reduce((a, u) => a + u.size, 0))
            : ""}
          {stat?.done ? "" : " " + t("minio.counting")}
          {production ? " · " + t("minio.production") : ""}
        </span>
      </div>
      {until !== null ? (
        <MnNote tone="bad" icon="lock" title={t("minio.danger.locked")}>
          {t("minio.danger.lockedBody", { days: bucket.lock?.days ?? 0, date: fmtDate(until) })}
        </MnNote>
      ) : remove && holds ? (
        <MnNote tone="bad" icon="warning" title={t("minio.danger.notEmpty")}>
          {t(versioned ? "minio.danger.notEmptyVersions" : "minio.danger.notEmptyBody")}
        </MnNote>
      ) : remove ? (
        <p className="cs-modal-p">{t("minio.danger.isEmpty")}</p>
      ) : (
        <MnNote tone="bad" icon="warning" title={t("minio.del.gone")}>
          {t(versioned ? "minio.danger.emptyVersions" : "minio.danger.emptyBody")}
        </MnNote>
      )}
      {until === null ? (
        <label className="ckv-field">
          <span>{t("minio.typeToConfirm", { word: bucket.name })}</span>
          <input
            ref={input}
            className="ckv-input"
            value={typed}
            spellCheck={false}
            autoComplete="off"
            onChange={(e) => setTyped(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void go();
            }}
          />
        </label>
      ) : null}
      <div className="modal-actions">
        {progress !== null ? (
          <>
            <span className="ckv-foot-note" role="status">
              {t("minio.danger.progress", { n: fmtNumber(progress) })}
            </span>
            <Btn variant="text" onClick={() => void minioStop(run.current)}>
              {t("minio.stop")}
            </Btn>
          </>
        ) : (
          <Btn variant="text" onClick={onClose}>
            {t("common.cancel")}
          </Btn>
        )}
        <button type="button" className="btn btn-danger" disabled={!ok} onClick={() => void go()}>
          <Icon name={remove ? "delete_forever" : "delete_sweep"} size={17} />
          <span>{t(remove ? "minio.danger.deleteTitle" : "minio.danger.emptyTitle")}</span>
        </button>
      </div>
    </MnModal>
  );
}

/** Turn Block public access off. It says so when that alone opens the bucket. */
export function MnUnblock({
  bucket,
  onClose,
  onDone,
}: {
  bucket: Bucket;
  onClose: () => void;
  onDone: () => void;
}) {
  const t = useT();
  const toast = useToast();
  const { handleId, store, production, failed } = useMn();
  const [busy, setBusy] = useState(false);
  const opens = bucket.openBehindBlock;
  const go = async () => {
    setBusy(true);
    try {
      await minioSetPublicBlock(handleId, bucket.name, false);
      toast(t("objstore.s3.block.nowOff", { bucket: bucket.name }), "ok");
      onDone();
    } catch (e) {
      failed(bucket.name, e, false);
      setBusy(false);
    }
  };
  return (
    <MnModal title={t("objstore.s3.block.offTitle")} onClose={onClose}>
      <div className="mn-del-what">
        <code>{bucket.name}</code>
        <span>
          {[
            ...(production ? [t("minio.production")] : []),
            ...(bucket.place ? [placeIn(t, store, bucket.place)] : []),
          ].join(" · ")}
        </span>
      </div>
      <MnNote
        tone={opens ? "bad" : "warn"}
        icon={opens ? "public" : "shield"}
        title={t(opens ? "objstore.s3.block.opens" : "objstore.s3.block.net")}
      >
        {t(opens ? "objstore.s3.block.opensBody" : "objstore.s3.block.netBody")}
      </MnNote>
      <div className="modal-actions">
        <Btn variant="text" onClick={onClose}>
          {t("objstore.s3.block.keep")}
        </Btn>
        <button type="button" className="btn btn-danger" disabled={busy} onClick={() => void go()}>
          <span>{t("objstore.s3.block.turnOff")}</span>
        </button>
      </div>
    </MnModal>
  );
}

/** Who can read a bucket, and changing it. Making one public has its own
 *  warning; one that is public in some way can be closed, or narrowed to
 *  downloads only. A hand-written policy is shown before it is replaced. */
export function MnAccess({
  bucket,
  objects,
  onClose,
  onDone,
}: {
  bucket: Bucket;
  /** How many it holds, where known. */
  objects?: number | undefined;
  onClose: () => void;
  onDone: () => void;
}) {
  const t = useT();
  const toast = useToast();
  const { handleId, production, failed, copy } = useMn();
  const { name, access, listable } = bucket;
  const [busy, setBusy] = useState(false);
  const [policy, setPolicy] = useState<string | null>(null);
  const custom = access === "custom";
  useEffect(() => {
    if (!custom) return;
    let live = true;
    minioBucketSettings(handleId, name)
      .then((s) => live && setPolicy(s.policy.value))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [custom, handleId, name]);
  const set = async (open: boolean) => {
    setBusy(true);
    try {
      await minioSetPublic(handleId, name, open, custom);
      toast(t(open ? "minio.pub.done" : "minio.acc.nowPrivate", { bucket: name }), "ok");
      onDone();
    } catch (e) {
      failed(name, e, false);
      setBusy(false);
    }
  };
  const isPrivate = access === "private";
  // Downloads only is what ByteTable's own public policy gives.
  const narrowed = access === "public-read" && !listable;
  return (
    <MnModal
      title={t(isPrivate ? "minio.pub.title" : "minio.acc.dialog")}
      onClose={onClose}
      width={custom ? 560 : 480}
    >
      <div className="mn-del-what">
        <code>{name}</code>
        <span>
          {t(`minio.access.${access}`)}
          {objects === undefined ? "" : " · " + t("minio.count.objects", { count: objects })}
          {production ? " · " + t("minio.production") : ""}
        </span>
      </div>
      {isPrivate ? (
        <>
          <MnNote tone="bad" icon="public" title={t("minio.pub.anyone")}>
            {t("minio.pub.body")}
          </MnNote>
          <p className="cs-modal-p">{t("minio.pub.still")}</p>
        </>
      ) : custom ? (
        <>
          <MnNote tone="bad" icon="policy" title={t("minio.acc.ownTitle")}>
            {t("minio.acc.ownBody")}
          </MnNote>
          <pre className="mn-url mn-own" tabIndex={0}>
            {policy ?? "…"}
          </pre>
          <p className="cs-modal-p">{t("minio.acc.ownPublic")}</p>
        </>
      ) : (
        <>
          <MnNote
            tone={access === "public-write" ? "bad" : "warn"}
            icon="public"
            title={t(`minio.acc.${access}`)}
          >
            {listable ? t("minio.acc.listable") : null}
          </MnNote>
          <p className="cs-modal-p">{t("minio.acc.closing")}</p>
        </>
      )}
      <div className="modal-actions">
        {custom ? (
          <Btn
            variant="text"
            icon="content_copy"
            disabled={!policy}
            onClick={() => policy && copy(policy, t("minio.copied.policy"))}
          >
            {t("minio.acc.copyPolicy")}
          </Btn>
        ) : null}
        <Btn variant="text" onClick={onClose}>
          {t(isPrivate ? "minio.pub.keep" : "common.cancel")}
        </Btn>
        {isPrivate || custom ? (
          <button
            type="button"
            className="btn btn-danger"
            disabled={busy}
            onClick={() => void set(true)}
          >
            <Icon name="public" size={17} />
            <span>{t("minio.pub.make")}</span>
          </button>
        ) : narrowed ? null : (
          <Btn variant="tonal" icon="download" disabled={busy} onClick={() => void set(true)}>
            {t("minio.acc.narrow")}
          </Btn>
        )}
        {isPrivate ? null : (
          <Btn variant="filled" icon="lock" disabled={busy} onClick={() => void set(false)}>
            {t("minio.acc.makePrivate")}
          </Btn>
        )}
      </div>
    </MnModal>
  );
}
