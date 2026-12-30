// The object dialogs. Each says what it will do before it does it: whether an
// upload replaces something, whether a delete can be undone, how long a link
// works and for whom.

import { useEffect, useMemo, useRef, useState } from "react";

import { appErrorMessage } from "../../../../shared/api/error";
import { fmtDate } from "../../../../shared/i18n";
import { useT } from "../../../../shared/i18n/useT";
import { Btn } from "../../../../shared/ui/Btn";
import { Icon } from "../../../../shared/ui/Icon";
import {
  minioDelete,
  minioDeleteFolder,
  minioExisting,
  minioHead,
  minioList,
  minioLocalFiles,
  minioNewFolder,
  minioPresign,
  minioRelocate,
  minioRemoveVersion,
  minioRestore,
  minioSetClass,
  minioStop,
  minioUpload,
  type Bucket,
  type LocalFile,
  type ObjectHead,
  type ObjectVersion,
  type RestoreSpeed,
  type Versioning,
} from "../api";
import { inFuture, useMn, when } from "../context";
import { pickUploads } from "../dialog";
import { useSummary } from "../hooks/useCounts";
import {
  classLabel,
  deleteWord,
  dirOf,
  fmtBytes,
  keyProblem,
  partCount,
  PART,
  publicUrl,
  RESTORE_SPEEDS,
} from "../objects";
import { useMnStore } from "../workspaceTabs";
import { MnKindIcon, MnModal, MnMsg, MnNote, MnSeg } from "./MnBits";

export type Ask =
  | { kind: "upload"; paths?: string[] }
  | { kind: "folder" }
  | { kind: "move"; key: string; size: number; keep: boolean }
  | { kind: "delete"; objects: { key: string; size: number }[] }
  | { kind: "deleteFolder"; folder: string }
  | { kind: "version"; version: ObjectVersion }
  | { kind: "class"; key: string; size: number; storageClass: string }
  | { kind: "restore"; key: string; size: number; storageClass: string }
  | { kind: "share"; key: string };

/** Names an upload checks for before it starts. Past this it says it did not. */
const CHECKED = 1000;

export function MnUpload({
  bucket,
  folder,
  dropped,
  onClose,
  onStarted,
}: {
  bucket: Bucket;
  folder: string;
  /** Paths dropped on the window; a new array each time. */
  dropped: string[] | undefined;
  onClose: () => void;
  onStarted: () => void;
}) {
  const t = useT();
  const { handleId, store, failed } = useMn();
  const [files, setFiles] = useState<LocalFile[]>([]);
  const [into, setInto] = useState(folder);
  const [clash, setClash] = useState<string[]>([]);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const take = async (paths: string[]) => {
    if (!paths.length) return;
    try {
      const found = await minioLocalFiles(paths);
      setError(null);
      setFiles((cur) => [...cur, ...found.filter((f) => !cur.some((c) => c.name === f.name))]);
    } catch (e) {
      setError(appErrorMessage(e, t("minio.up.unreadable")));
    }
  };
  useEffect(() => {
    if (dropped) void take(dropped);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dropped]);
  const choose = () =>
    void pickUploads()
      .then(take)
      .catch(() => setError(t("minio.needsApp")));

  const trimmed = into.trim();
  const dest = trimmed && !trimmed.endsWith("/") ? trimmed + "/" : trimmed;
  const problem = dest ? keyProblem(dest + "x") : null;
  const longest = files.map((f) => keyProblem(dest + f.name)).find(Boolean) ?? null;
  const total = files.reduce((a, f) => a + f.size, 0);

  useEffect(() => {
    if (!files.length || problem) {
      setClash([]);
      return;
    }
    let live = true;
    setChecking(true);
    const timer = setTimeout(() => {
      minioExisting(
        handleId,
        bucket.name,
        files.slice(0, CHECKED).map((f) => dest + f.name),
      )
        .then((found) => live && setClash(found))
        // A key that may upload and not look finds out nothing here.
        .catch(() => live && setClash([]))
        .finally(() => live && setChecking(false));
    }, 250);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [handleId, bucket.name, files, dest, problem]);

  const start = async () => {
    setBusy(true);
    try {
      await minioUpload(handleId, bucket.name, dest, files);
      onStarted();
    } catch (e) {
      failed(bucket.name, e);
      setBusy(false);
    }
  };
  const OVERWRITE: Record<Versioning, string> = {
    on: t("minio.up.keeps"),
    paused: t("minio.up.paused"),
    off: store.versioning
      ? t("minio.up.replaces")
      : t("minio.up.replacesNever", { name: store.name }),
    unknown: t("minio.up.unknown"),
  };

  return (
    <MnModal title={t("minio.up.title", { bucket: bucket.name })} onClose={onClose} width={540}>
      <button type="button" className="mn-drop" onClick={choose}>
        <Icon name="cloud_upload" size={26} />
        <b>{t("minio.up.drop")}</b>
        <span>{t("minio.up.partsHint", { size: fmtBytes(PART) })}</span>
      </button>
      {error ? <MnMsg bad>{error}</MnMsg> : null}
      {files.length ? (
        <div className="mn-uplist">
          {files.slice(0, 200).map((f) => (
            <div key={f.name}>
              <MnKindIcon name={f.name} />
              <span title={f.path}>{f.name}</span>
              <em>
                {fmtBytes(f.size)}
                {f.size > PART ? " · " + t("minio.up.parts", { count: partCount(f.size) }) : ""}
              </em>
              <button
                type="button"
                onClick={() => setFiles(files.filter((x) => x !== f))}
                aria-label={t("minio.up.remove", { name: f.name })}
                title={t("minio.up.remove", { name: f.name })}
              >
                <Icon name="close" size={13} />
              </button>
            </div>
          ))}
          {files.length > 200 ? (
            <div>
              <span>{t("minio.up.more", { count: files.length - 200 })}</span>
            </div>
          ) : null}
        </div>
      ) : null}
      <label className="ckv-field">
        <span>
          {t("minio.up.into")} <em>{t("minio.up.intoHint")}</em>
        </span>
        <input
          className={"ckv-input" + (problem ? " bad" : "")}
          value={into}
          spellCheck={false}
          onChange={(e) => setInto(e.target.value)}
          placeholder="products/2026/"
        />
      </label>
      {problem ? <MnMsg bad>{t(problem)}</MnMsg> : null}
      {!problem && longest ? <MnMsg bad>{t(longest)}</MnMsg> : null}
      {clash.length ? (
        <MnNote
          tone={bucket.versioning === "on" ? "warn" : "bad"}
          icon="warning"
          title={
            clash.length === 1
              ? t("minio.up.exists", { name: clash[0]!.slice(dest.length) })
              : t("minio.up.existMany", { count: clash.length })
          }
        >
          {OVERWRITE[bucket.versioning]}
        </MnNote>
      ) : null}
      {files.length > CHECKED ? (
        <MnMsg>{t("minio.up.checkedSome", { count: CHECKED })}</MnMsg>
      ) : null}
      <div className="modal-actions">
        <span className="ckv-foot-note">
          {files.length
            ? t("minio.up.count", { count: files.length }) + " · " + fmtBytes(total)
            : t("minio.up.nothing")}
        </span>
        <Btn variant="text" onClick={onClose}>
          {t("common.cancel")}
        </Btn>
        <Btn
          variant="filled"
          icon="upload"
          disabled={!files.length || !!problem || !!longest || checking || busy}
          onClick={() => void start()}
        >
          {t("minio.upload")}
        </Btn>
      </div>
    </MnModal>
  );
}

export function MnNewFolder({
  bucket,
  folder,
  onClose,
  onDone,
}: {
  bucket: string;
  folder: string;
  onClose: () => void;
  onDone: (folder: string) => void;
}) {
  const t = useT();
  const { handleId, failed } = useMn();
  const input = useRef<HTMLInputElement>(null);
  const [name, setName] = useState("");
  const [taken, setTaken] = useState(false);
  const [busy, setBusy] = useState(false);
  const n = name.trim().replace(/\/+$/, "");
  const full = folder + n + "/";
  const problem = !n ? null : n.includes("/") ? "minio.dir.one" : keyProblem(full);
  const go = async () => {
    if (!n || problem || busy) return;
    setBusy(true);
    try {
      const there = await minioList(handleId, bucket, full);
      if (there.objects.length || there.folders.length) setTaken(true);
      else {
        await minioNewFolder(handleId, bucket, full);
        onDone(full);
        return;
      }
    } catch (e) {
      failed(bucket, e);
    }
    setBusy(false);
  };
  return (
    <MnModal title={t("minio.dir.title")} onClose={onClose} width={440} initialFocusRef={input}>
      <label className="ckv-field">
        <span>
          {t("minio.dir.inside")}{" "}
          <code>
            {bucket}/{folder}
          </code>
        </span>
        <input
          ref={input}
          className={"ckv-input" + (problem || taken ? " bad" : "")}
          value={name}
          spellCheck={false}
          onChange={(e) => {
            setName(e.target.value);
            setTaken(false);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") void go();
          }}
          placeholder="2026-10"
        />
      </label>
      {problem ? <MnMsg bad>{t(problem)}</MnMsg> : null}
      {taken ? <MnMsg bad>{t("minio.dir.taken")}</MnMsg> : null}
      <p className="cs-modal-p">{t("minio.dir.what")}</p>
      <div className="modal-actions">
        <Btn variant="text" onClick={onClose}>
          {t("common.cancel")}
        </Btn>
        <Btn
          variant="filled"
          icon="create_new_folder"
          disabled={!n || !!problem || taken || busy}
          onClick={() => void go()}
        >
          {t("minio.dir.create")}
        </Btn>
      </div>
    </MnModal>
  );
}

export function MnMove({
  bucket,
  ask,
  onClose,
  onDone,
}: {
  bucket: string;
  ask: Extract<Ask, { kind: "move" }>;
  onClose: () => void;
  onDone: (key: string) => void;
}) {
  const t = useT();
  const { handleId, failed, touch } = useMn();
  const input = useRef<HTMLInputElement>(null);
  const [to, setTo] = useState(ask.keep ? ask.key.replace(/(\.[^./]+)?$/, "-copy$1") : ask.key);
  const [taken, setTaken] = useState(false);
  const [busy, setBusy] = useState(false);
  const key = to.trim();
  const problem =
    key === ask.key ? null : key.endsWith("/") ? "minio.move.finish" : keyProblem(key);
  const go = async () => {
    if (!key || key === ask.key || problem || busy) return;
    setBusy(true);
    try {
      if ((await minioExisting(handleId, bucket, [key])).length) setTaken(true);
      else {
        await minioRelocate(handleId, bucket, ask.key, key, ask.keep);
        onDone(key);
        return;
      }
    } catch (e) {
      failed(bucket, e);
      // The copy may have landed even when the delete after it did not.
      touch(bucket);
    }
    setBusy(false);
  };
  return (
    <MnModal
      title={t(ask.keep ? "minio.move.dupTitle" : "minio.move.title")}
      onClose={onClose}
      width={520}
      initialFocusRef={input}
    >
      <label className="ckv-field">
        <span>{t(ask.keep ? "minio.move.newKey" : "minio.move.newName")}</span>
        <input
          ref={input}
          className={"ckv-input" + (problem || taken ? " bad" : "")}
          value={to}
          spellCheck={false}
          onChange={(e) => {
            setTo(e.target.value);
            setTaken(false);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") void go();
          }}
        />
      </label>
      {problem ? <MnMsg bad>{t(problem)}</MnMsg> : null}
      {taken ? <MnMsg bad>{t("minio.move.taken")}</MnMsg> : null}
      {!ask.keep ? (
        <p className="cs-modal-p">{t("minio.move.how", { size: fmtBytes(ask.size) })}</p>
      ) : null}
      <div className="modal-actions">
        <Btn variant="text" onClick={onClose}>
          {t("common.cancel")}
        </Btn>
        <Btn
          variant="filled"
          disabled={!key || key === ask.key || !!problem || taken || busy}
          onClick={() => void go()}
        >
          {busy
            ? t("minio.move.copying")
            : t(ask.keep ? "minio.move.duplicate" : "minio.move.rename")}
        </Btn>
      </div>
    </MnModal>
  );
}

/** What a delete does here. Paused is its own case: S3 keeps the versions made
 *  while versioning was on, and really deletes what was written since. */
function DeleteEffect({ versioning }: { versioning: Versioning }) {
  const t = useT();
  const { store } = useMn();
  if (versioning === "on") {
    return (
      <MnNote tone="warn" icon="history" title={t("minio.del.kept")}>
        {t("minio.del.keptBody")}
      </MnNote>
    );
  }
  const body =
    versioning === "paused"
      ? "minio.del.pausedBody"
      : versioning === "off"
        ? "minio.del.goneBody"
        : "minio.del.unknownBody";
  return (
    <MnNote
      tone="bad"
      icon="warning"
      title={t(versioning === "paused" ? "minio.del.paused" : "minio.del.gone")}
    >
      {store.versioning ? t(body) : t("minio.del.neverBody", { name: store.name })}
    </MnNote>
  );
}

/** Delete objects, or a folder and everything under it. */
export function MnDelete({
  bucket,
  ask,
  onClose,
  onDone,
}: {
  bucket: Bucket;
  ask: Extract<Ask, { kind: "delete" | "deleteFolder" }>;
  onClose: () => void;
  /** Deleted, and how many. */
  onDone: (count: number, failed: number, why: string | null) => void;
}) {
  const t = useT();
  const { handleId, production, failed, touch } = useMn();
  const input = useRef<HTMLInputElement>(null);
  const folder = ask.kind === "deleteFolder" ? ask.folder : undefined;
  const counted = useSummary(folder ? bucket.name : null, folder ?? "");
  const [typed, setTyped] = useState("");
  const [progress, setProgress] = useState<number | null>(null);
  const run = useRef<string | null>(null);
  const objects = ask.kind === "delete" ? ask.objects : [];
  const known = folder === undefined || counted.done;
  const count = folder === undefined ? objects.length : (counted.total?.count ?? 0);
  const size =
    folder === undefined ? objects.reduce((a, o) => a + o.size, 0) : (counted.total?.size ?? 0);
  const word = deleteWord({
    ...(folder ? { folder } : {}),
    count: known ? count : null,
    production,
  });
  const ok = word === null || typed.trim() === word;

  const go = async () => {
    if (!ok || progress !== null) return;
    setProgress(0);
    try {
      const id = crypto.randomUUID();
      run.current = id;
      const done = folder
        ? await minioDeleteFolder(handleId, bucket.name, folder, id, setProgress)
        : await minioDelete(
            handleId,
            bucket.name,
            objects.map((o) => o.key),
          );
      onDone(done.count, done.failed, done.firstFailure?.message ?? null);
    } catch (e) {
      failed(bucket.name, e);
      if (folder) touch(bucket.name);
      setProgress(null);
    }
  };
  const title = folder
    ? t("minio.del.folderTitle")
    : t("minio.del.title", { count: objects.length });
  const what =
    folder ?? (objects.length === 1 ? objects[0]!.key : dirOf(objects[0]?.key ?? "") + "…");
  return (
    <MnModal
      title={title}
      onClose={progress === null ? onClose : () => {}}
      {...(word ? { initialFocusRef: input } : {})}
    >
      <div className="mn-del-what">
        <code>
          {bucket.name}/{what}
        </code>
        <span>
          {known ? "" : t("minio.counting") + " "}
          {t("minio.count.objects", { count })} · {fmtBytes(size)}
          {production ? " · " + t("minio.production") : ""}
        </span>
      </div>
      <DeleteEffect versioning={bucket.versioning} />
      {word ? (
        <label className="ckv-field">
          <span>{t("minio.typeToConfirm", { word })}</span>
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
        {progress !== null && folder ? (
          <span className="ckv-foot-note" role="status">
            {t("minio.del.progress", { count: progress })}
          </span>
        ) : null}
        {progress !== null && folder ? (
          <Btn variant="text" onClick={() => run.current && void minioStop(run.current)}>
            {t("minio.stop")}
          </Btn>
        ) : (
          <Btn variant="text" disabled={progress !== null} onClick={onClose}>
            {t("common.cancel")}
          </Btn>
        )}
        <button
          type="button"
          className="btn btn-danger"
          disabled={!ok || progress !== null}
          onClick={() => void go()}
        >
          <Icon name="delete" size={17} />
          <span>{known && count > 1 ? t("minio.del.many", { count }) : t("common.delete")}</span>
        </button>
      </div>
    </MnModal>
  );
}

export function MnVersionDelete({
  bucket,
  version,
  onClose,
  onDone,
}: {
  bucket: Bucket;
  version: ObjectVersion;
  onClose: () => void;
  onDone: () => void;
}) {
  const t = useT();
  const { handleId, failed } = useMn();
  const [busy, setBusy] = useState(false);
  // Only the version itself knows until when it is locked.
  const [head, setHead] = useState<ObjectHead | null>(null);
  const asksLock = !version.marker && bucket.lock !== null;
  const [checking, setChecking] = useState(asksLock);
  useEffect(() => {
    if (!asksLock) return;
    let live = true;
    minioHead(handleId, bucket.name, version.key, version.id)
      .then((h) => live && setHead(h))
      .catch(() => {})
      .finally(() => live && setChecking(false));
    return () => {
      live = false;
    };
  }, [asksLock, handleId, bucket.name, version.key, version.id]);
  const until = head?.lockUntil ?? 0;
  const locked = !!head?.legalHold || inFuture(until);
  const go = async () => {
    setBusy(true);
    try {
      await minioRemoveVersion(handleId, bucket.name, version.key, version.id);
      onDone();
    } catch (e) {
      failed(bucket.name, e, false);
      setBusy(false);
    }
  };
  return (
    <MnModal title={t(version.marker ? "minio.vdel.marker" : "minio.vdel.title")} onClose={onClose}>
      <div className="mn-del-what">
        <code>{version.key}</code>
        <span>
          {t("minio.vdel.version", { id: version.id })} ·{" "}
          {version.marker ? t("minio.ver.marker") : fmtBytes(version.size)}
        </span>
      </div>
      {version.marker ? (
        <p className="cs-modal-p">{t("minio.vdel.markerBody")}</p>
      ) : locked ? (
        <MnNote
          tone="bad"
          icon="lock"
          title={
            head?.legalHold
              ? t("minio.vdel.held")
              : t("minio.vdel.locked", { date: fmtDate(until) })
          }
        >
          {t("minio.vdel.lockedBody")}
        </MnNote>
      ) : (
        <MnNote tone="bad" icon="warning" title={t("minio.del.gone")}>
          {t("minio.vdel.body", { size: fmtBytes(version.size) })}
        </MnNote>
      )}
      <div className="modal-actions">
        <Btn variant="text" onClick={onClose}>
          {t("common.cancel")}
        </Btn>
        <button
          type="button"
          className={"btn " + (version.marker ? "btn-filled" : "btn-danger")}
          disabled={locked || checking || busy}
          onClick={() => void go()}
        >
          <span>{t(version.marker ? "minio.vdel.removeMarker" : "minio.vdel.remove")}</span>
        </button>
      </div>
    </MnModal>
  );
}

/** Move an object to another storage class. */
export function MnClass({
  bucket,
  ask,
  onClose,
  onDone,
}: {
  bucket: Bucket;
  ask: Extract<Ask, { kind: "class" }>;
  onClose: () => void;
  onDone: (storageClass: string) => void;
}) {
  const t = useT();
  const { handleId, store, failed } = useMn();
  const [picked, setPicked] = useState(ask.storageClass);
  const [busy, setBusy] = useState(false);
  const name = (c: string) => {
    const label = classLabel(c);
    return label ? t(label) : c;
  };
  const go = async () => {
    setBusy(true);
    try {
      await minioSetClass(handleId, bucket.name, ask.key, picked);
      onDone(name(picked));
    } catch (e) {
      failed(bucket.name, e);
      setBusy(false);
    }
  };
  return (
    <MnModal title={t("minio.class.title")} onClose={onClose}>
      <div className="mn-del-what">
        <code>
          {bucket.name}/{ask.key}
        </code>
        <span>
          {fmtBytes(ask.size)} · {t("minio.class.now", { name: name(ask.storageClass) })}
        </span>
      </div>
      <div className="mn-classes" role="radiogroup" aria-label={t("minio.class.aria")}>
        {store.classes.map((c) => (
          <label key={c} className={"mn-class" + (picked === c ? " on" : "")}>
            <input
              type="radio"
              name="mn-class"
              checked={picked === c}
              onChange={() => setPicked(c)}
            />
            <b>{name(c)}</b>
            <code>{c}</code>
          </label>
        ))}
      </div>
      {store.archived.includes(picked) ? (
        <MnNote tone="warn" icon="ac_unit" title={t("objstore.s3.class.archives")}>
          {t("objstore.s3.class.archivesBody")}
          {bucket.versioning === "on" ? " " + t("minio.class.kept") : ""}
        </MnNote>
      ) : (
        <p className="cs-modal-p">
          {t("minio.class.how")}
          {store.minimumStorage ? " " + t("objstore.s3.class.minimum") : ""}
          {bucket.versioning === "on" ? " " + t("minio.class.kept") : ""}
        </p>
      )}
      <div className="modal-actions">
        <Btn variant="text" onClick={onClose}>
          {t("common.cancel")}
        </Btn>
        <Btn
          variant="filled"
          disabled={picked === ask.storageClass || busy}
          onClick={() => void go()}
        >
          {t("minio.class.go")}
        </Btn>
      </div>
    </MnModal>
  );
}

/** Ask for an archived object back. */
export function MnRestore({
  bucket,
  ask,
  onClose,
  onDone,
}: {
  bucket: Bucket;
  ask: Extract<Ask, { kind: "restore" }>;
  onClose: () => void;
  onDone: () => void;
}) {
  const t = useT();
  const { workspaceId, handleId, failed } = useMn();
  const speeds = RESTORE_SPEEDS[ask.storageClass] ?? [];
  const [speed, setSpeed] = useState<RestoreSpeed>("standard");
  const [daysText, setDays] = useState("7");
  const [busy, setBusy] = useState(false);
  const days = parseInt(daysText, 10) || 0;
  const label = classLabel(ask.storageClass);
  const go = async () => {
    if (days < 1 || busy) return;
    setBusy(true);
    try {
      await minioRestore(handleId, bucket.name, ask.key, days, speed);
      useMnStore.getState().patch(workspaceId, (s) => ({
        restores: { ...s.restores, [bucket.name + "/" + ask.key]: { at: Date.now(), speed } },
      }));
      onDone();
    } catch (e) {
      failed(bucket.name, e, false);
      setBusy(false);
    }
  };
  return (
    <MnModal title={t("objstore.s3.restore.title")} onClose={onClose} width={500}>
      <div className="mn-del-what">
        <code>
          {bucket.name}/{ask.key}
        </code>
        <span>
          {fmtBytes(ask.size)} · {label ? t(label) : ask.storageClass}
        </span>
      </div>
      <div className="mn-classes" role="radiogroup" aria-label={t("objstore.s3.restore.speed")}>
        {speeds.map(([s, takes]) => (
          <label key={s} className={"mn-class" + (speed === s ? " on" : "")}>
            <input
              type="radio"
              name="mn-speed"
              checked={speed === s}
              onChange={() => setSpeed(s)}
            />
            <b>{t(`objstore.s3.speed.${s}`)}</b>
            <span>{t(takes)}</span>
          </label>
        ))}
      </div>
      <label className="ckv-field">
        <span>
          {t("objstore.s3.restore.keep")} <em>{t("objstore.s3.restore.days")}</em>
        </span>
        <input
          className={"ckv-input mn-days" + (days < 1 ? " bad" : "")}
          value={daysText}
          inputMode="numeric"
          onChange={(e) => setDays(e.target.value.replace(/\D/g, "").slice(0, 4))}
          onKeyDown={(e) => {
            if (e.key === "Enter") void go();
          }}
        />
      </label>
      <p className="cs-modal-p">{t("objstore.s3.restore.how")}</p>
      <div className="modal-actions">
        <Btn variant="text" onClick={onClose}>
          {t("common.cancel")}
        </Btn>
        <Btn
          variant="filled"
          icon="unarchive"
          disabled={days < 1 || busy}
          onClick={() => void go()}
        >
          {t("objstore.s3.restore.go")}
        </Btn>
      </div>
    </MnModal>
  );
}

const EXPIRY = [
  [900, "minio.share.m15"],
  [3600, "minio.share.h1"],
  [86_400, "minio.share.d1"],
  [604_800, "minio.share.d7"],
] as const;

export function MnShare({
  bucket,
  objectKey,
  onClose,
}: {
  bucket: Bucket;
  objectKey: string;
  onClose: () => void;
}) {
  const t = useT();
  const { handleId, copy } = useMn();
  const [seconds, setSeconds] = useState<number>(3600);
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    setUrl(null);
    minioPresign(handleId, bucket.name, objectKey, seconds)
      .then((u) => live && setUrl(u))
      .catch((e: unknown) => live && setError(appErrorMessage(e, t("minio.share.failed"))));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [handleId, bucket.name, objectKey, seconds]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const until = useMemo(() => Date.now() + seconds * 1000, [seconds, url]);
  const local = !!url && /^https?:\/\/([^/]*\.)?(localhost|127\.0\.0\.1|\[::1\])[:/]/.test(url);
  const open = bucket.publicAddress ? publicUrl(bucket.publicAddress, objectKey) : null;
  return (
    <MnModal title={t("minio.share.title")} onClose={onClose} width={560}>
      <div className="mn-del-what">
        <code>
          {bucket.name}/{objectKey}
        </code>
      </div>
      <div className="mn-share-row">
        <span>{t("minio.share.worksFor")}</span>
        <MnSeg
          label={t("minio.share.how")}
          value={seconds}
          options={EXPIRY.map(([value, label]) => ({ value: value as number, label: t(label) }))}
          onPick={setSeconds}
        />
      </div>
      {error ? <MnMsg bad>{error}</MnMsg> : <pre className="mn-url">{url ?? "…"}</pre>}
      <MnNote tone="warn" icon="link" title={t("minio.share.anyone", { when: when(until) })}>
        {t("minio.share.body")}
      </MnNote>
      {local ? <MnMsg>{t("minio.share.local")}</MnMsg> : null}
      {bucket.access === "public-read" ? (
        <MnMsg icon="public">
          {open ? t("minio.share.publicAt", { url: open }) : t("minio.share.public")}{" "}
          {open ? (
            <button
              type="button"
              className="mn-link"
              onClick={() => copy(open, t("minio.copied.link"))}
            >
              {t("minio.share.copyPublic")}
            </button>
          ) : null}
        </MnMsg>
      ) : null}
      <div className="modal-actions">
        <Btn variant="text" onClick={onClose}>
          {t("common.close")}
        </Btn>
        <Btn
          variant="filled"
          icon="content_copy"
          disabled={!url}
          onClick={() => url && copy(url, t("minio.copied.link"))}
        >
          {t("minio.share.copy")}
        </Btn>
      </div>
    </MnModal>
  );
}
