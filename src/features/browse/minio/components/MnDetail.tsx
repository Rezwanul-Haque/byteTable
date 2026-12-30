// The object panel: what it looks like, what it is, and what can be done to it.

import { useEffect, useState } from "react";

import { appErrorMessage } from "../../../../shared/api/error";
import { fmtDate, fmtNumber } from "../../../../shared/i18n";
import { useT } from "../../../../shared/i18n/useT";
import { Btn } from "../../../../shared/ui/Btn";
import { Icon } from "../../../../shared/ui/Icon";
import { IconBtn } from "../../../../shared/ui/IconBtn";
import { useToast } from "../../../../shared/ui/toastContext";
import { highlightJSON } from "../../shared/jsonCell";
import {
  minioMakeCurrent,
  minioObjectSrc,
  minioReadText,
  minioSetMetadata,
  minioSetTags,
  minioUndelete,
  type Bucket,
  type ObjectHead,
  type ObjectVersion,
  type TextPreview,
} from "../api";
import { ago, inFuture, useMn, when } from "../context";
import { useObject } from "../hooks/useObject";
import {
  AUTO_IMAGE,
  classLabel,
  csvRows,
  dirOf,
  fmtBytes,
  isArchived,
  isTable,
  KIND_ICON,
  KIND_LABEL,
  kindOf,
  leaf,
  MAX_TAGS,
  s3uri,
} from "../objects";
import { useMnStore } from "../workspaceTabs";
import { MnMenu, MnMsg, MnNote, MnPairs } from "./MnBits";
import type { Ask } from "./MnDialogs";

/** Rows of a CSV a preview shows, header included. */
const CSV_ROWS = 30;

function Placeholder({
  icon,
  title,
  sub,
  onLoad,
}: {
  icon: string;
  title: string;
  sub: string;
  onLoad?: () => void;
}) {
  const t = useT();
  return (
    <div className="mn-prev ph">
      <Icon name={icon} size={30} />
      <b>{title}</b>
      <span>{sub}</span>
      {onLoad ? (
        <Btn small variant="tonal" onClick={onLoad}>
          {t("minio.prev.load")}
        </Btn>
      ) : null}
    </div>
  );
}

function MnPreview({ bucket, head }: { bucket: string; head: ObjectHead }) {
  const t = useT();
  const { handleId } = useMn();
  const kind = kindOf(head.key, head.contentType);
  const [wanted, setWanted] = useState(head.size <= AUTO_IMAGE);
  const [broken, setBroken] = useState(false);
  const [text, setText] = useState<TextPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const isText = kind === "text" || kind === "json" || kind === "csv";
  useEffect(() => {
    if (!isText) return;
    let live = true;
    minioReadText(handleId, bucket, head.key)
      .then((p) => live && setText(p))
      .catch((e: unknown) => live && setError(appErrorMessage(e, t("minio.prev.failed"))));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [handleId, bucket, head.key, head.etag, isText]);

  const sub = t(KIND_LABEL[kind]) + " · " + fmtBytes(head.size);
  const none = (title: string) => <Placeholder icon={KIND_ICON[kind]} title={title} sub={sub} />;
  const src = minioObjectSrc(handleId, bucket, head.key, head.etag);
  if (head.size === 0) return none(t("minio.prev.empty"));
  // WebKit draws the first page of a PDF as a picture; elsewhere it fails and
  // the placeholder shows.
  if (kind === "image" || kind === "pdf") {
    if (broken) return none(t(kind === "pdf" ? "minio.prev.none" : "minio.prev.failed"));
    if (!wanted) {
      return (
        <Placeholder
          icon={KIND_ICON[kind]}
          title={t("minio.prev.large")}
          sub={sub}
          onLoad={() => setWanted(true)}
        />
      );
    }
    return (
      <div className="mn-prev img">
        <img
          alt={t("minio.prev.alt", { name: leaf(head.key) })}
          src={src}
          onError={() => setBroken(true)}
        />
      </div>
    );
  }
  if (kind === "video" || kind === "audio") {
    if (broken) return none(t("minio.prev.cannotPlay"));
    return kind === "video" ? (
      <video
        className="mn-prev media"
        controls
        preload="metadata"
        src={src}
        aria-label={leaf(head.key)}
        onError={() => setBroken(true)}
      />
    ) : (
      <audio
        className="mn-audio"
        controls
        preload="metadata"
        src={src}
        aria-label={leaf(head.key)}
        onError={() => setBroken(true)}
      />
    );
  }
  if (!isText) return none(t("minio.prev.none"));
  if (error) return none(error);
  if (!text) return none(t("minio.loading"));
  if (text.binary) return none(t("minio.prev.binary"));
  const note = text.partial ? <div className="mn-prev-note">{t("minio.prev.partial")}</div> : null;
  if (kind === "csv") {
    const [header = [], ...rows] = csvRows(text.text, CSV_ROWS, text.partial);
    return (
      <>
        <div className="mn-prev tbl" tabIndex={0} role="region" aria-label={leaf(head.key)}>
          <table>
            <thead>
              <tr>
                {header.map((h, i) => (
                  <th key={i}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={i}>
                  {r.map((c, j) => (
                    <td key={j}>{c}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {note}
      </>
    );
  }
  return (
    <>
      {kind === "json" ? (
        <pre
          className="mn-prev code"
          tabIndex={0}
          // `highlightJSON` escapes the text before it adds its spans.
          dangerouslySetInnerHTML={{ __html: highlightJSON(text.text) }}
        />
      ) : (
        <pre className="mn-prev code" tabIndex={0}>
          {text.text}
        </pre>
      )}
      {note}
    </>
  );
}

function Versions({
  bucket,
  versions,
  blocked,
  onAsk,
}: {
  bucket: Bucket;
  versions: ObjectVersion[];
  blocked: string | null;
  onAsk: (ask: Ask) => void;
}) {
  const t = useT();
  const toast = useToast();
  const { handleId, store, touch, failed } = useMn();
  const [busy, setBusy] = useState(false);
  const makeCurrent = async (v: ObjectVersion) => {
    setBusy(true);
    try {
      await minioMakeCurrent(handleId, bucket.name, v.key, v.id);
      toast(t("minio.ver.madeCurrent"), "ok");
      touch(bucket.name);
    } catch (e) {
      failed(bucket.name, e);
    }
    setBusy(false);
  };
  return (
    <div className="mn-sec">
      <div className="mn-sec-h">
        {t("minio.ver.title")}
        <span>{fmtNumber(versions.length)}</span>
      </div>
      {versions.map((v) => (
        <div key={v.id} className={"mn-ver" + (v.marker ? " marker" : "")}>
          <div>
            <b>{v.marker ? t("minio.ver.marker") : fmtBytes(v.size)}</b>
            {v.latest ? <em>{t("minio.ver.current")}</em> : null}
            <span title={when(v.modified)}>
              {ago(v.modified)} · <code>{v.id}</code>
            </span>
          </div>
          {!v.latest && !v.marker ? (
            <button
              type="button"
              disabled={busy || blocked !== null || isArchived(store.archived, v)}
              onClick={() => void makeCurrent(v)}
              title={
                blocked ??
                t(
                  isArchived(store.archived, v)
                    ? "objstore.s3.frozen"
                    : "minio.ver.makeCurrentTitle",
                )
              }
            >
              {t("minio.ver.makeCurrent")}
            </button>
          ) : null}
          {!v.latest || v.marker ? (
            <button
              type="button"
              className="del"
              disabled={busy || blocked !== null}
              onClick={() => onAsk({ kind: "version", version: v })}
              title={blocked ?? t("minio.ver.removeTitle")}
            >
              {t("minio.ver.remove")}
            </button>
          ) : null}
        </div>
      ))}
    </div>
  );
}

export function MnDetail({
  bucket,
  objectKey,
  onClose,
  onAsk,
  onDownload,
}: {
  bucket: Bucket;
  objectKey: string;
  onClose: () => void;
  onAsk: (ask: Ask) => void;
  onDownload: (objects: { key: string; size: number }[]) => void;
}) {
  const t = useT();
  const toast = useToast();
  const { workspaceId, handleId, store, blocked: blockedIn, touch, failed, copy } = useMn();
  const view = useObject(bucket.name, objectKey, bucket.versioning !== "off");
  const blocked = blockedIn(bucket.name);
  const name = leaf(objectKey);
  const kind = kindOf(objectKey, view.state === "ready" ? view.head?.contentType : "");
  const head = view.state === "ready" ? view.head : null;
  const asked = useMnStore(
    (s) => s.byWorkspace[workspaceId]?.restores[bucket.name + "/" + objectKey],
  );
  const archived = !!head && isArchived(store.archived, head);
  const restoring = archived && !!head.restore?.ongoing;
  // S3 changes an object by copying it, and an archived one cannot be copied.
  const frozen = blocked ?? (archived ? t("objstore.s3.frozen") : null);

  const write = async (call: Promise<void>, said: string | null): Promise<boolean> => {
    try {
      await call;
      if (said) toast(said, "ok");
      touch(bucket.name);
      return true;
    } catch (e) {
      failed(bucket.name, e);
      return false;
    }
  };
  const locked = head?.legalHold || inFuture(head?.lockUntil ?? null);

  return (
    <aside className="mn-detail" aria-label={t("minio.obj.aria", { name: objectKey })}>
      <div className="mn-d-h">
        <div className="mn-d-t">
          <span className="mn-d-dir">
            {bucket.name}/{dirOf(objectKey)}
          </span>
          <h3>{name}</h3>
        </div>
        <MnMenu
          label={t("minio.obj.more")}
          items={[
            {
              icon: "content_copy",
              label: t("minio.obj.copyUri"),
              run: () => copy(s3uri(bucket.name, objectKey), t("minio.copied.uri")),
            },
            {
              icon: "content_copy",
              label: t("minio.obj.copyKey"),
              run: () => copy(objectKey, t("minio.copied.key")),
            },
            ...(head
              ? [
                  ...(store.classes.length > 1 && !archived
                    ? [
                        {
                          icon: "layers",
                          label: t("minio.class.change"),
                          run: () =>
                            onAsk({
                              kind: "class",
                              key: objectKey,
                              size: head.size,
                              storageClass: head.storageClass,
                            }),
                          disabled: blocked,
                        },
                      ]
                    : []),
                  {
                    icon: "drive_file_rename_outline",
                    label: t("minio.obj.rename"),
                    run: () =>
                      onAsk({ kind: "move", key: objectKey, size: head.size, keep: false }),
                    disabled: frozen,
                  },
                  {
                    icon: "file_copy",
                    label: t("minio.obj.duplicate"),
                    run: () => onAsk({ kind: "move", key: objectKey, size: head.size, keep: true }),
                    disabled: frozen,
                  },
                  {
                    icon: "delete",
                    label: t("common.delete"),
                    danger: true,
                    run: () =>
                      onAsk({ kind: "delete", objects: [{ key: objectKey, size: head.size }] }),
                    disabled: blocked,
                  },
                ]
              : []),
          ]}
        />
        <IconBtn icon="close" size={17} title={t("common.close")} onClick={onClose} />
      </div>

      {view.state === "loading" ? <div className="cs-loading">{t("minio.loading")}</div> : null}
      {view.state === "error" ? <MnNote tone="bad" icon="error" title={view.message} /> : null}

      {view.state === "ready" && view.deletedAt !== null ? (
        <MnNote
          tone="warn"
          icon="auto_delete"
          title={t("minio.obj.deleted", { when: ago(view.deletedAt) })}
        >
          {view.versions.some((v) => !v.marker) ? (
            <>
              {t("minio.obj.deletedBody")}
              <button
                type="button"
                disabled={blocked !== null}
                title={blocked ?? undefined}
                onClick={() =>
                  void write(
                    minioUndelete(handleId, bucket.name, objectKey),
                    t("minio.obj.broughtBack", { name }),
                  )
                }
              >
                {t("minio.obj.bringBack")}
              </button>
            </>
          ) : (
            t("minio.obj.deletedGone")
          )}
        </MnNote>
      ) : null}

      {head ? (
        <>
          {archived ? (
            <Placeholder
              icon="ac_unit"
              title={t("objstore.s3.prev")}
              sub={
                t(classLabel(head.storageClass) ?? "minio.kind.other") +
                " · " +
                fmtBytes(head.size) +
                " · " +
                t("objstore.s3.prevSub")
              }
            />
          ) : (
            <MnPreview key={head.key + head.etag} bucket={bucket.name} head={head} />
          )}
          {restoring ? (
            <MnNote tone="warn" icon="hourglass_top" title={t("objstore.s3.restoring")}>
              {asked
                ? t("objstore.s3.askedAt", {
                    when: ago(asked.at),
                    speed: t(`objstore.s3.speed.${asked.speed}`),
                  }) + " "
                : ""}
              {t("objstore.s3.noProgress")}
            </MnNote>
          ) : archived ? (
            <MnNote tone="warn" icon="ac_unit" title={t("objstore.s3.archived")}>
              {t("objstore.s3.archivedBody")}
            </MnNote>
          ) : head.restore?.until ? (
            <MnMsg icon="check_circle">
              {t("objstore.s3.restored", { date: fmtDate(head.restore.until) })}
            </MnMsg>
          ) : null}
          {archived ? (
            <div className="mn-d-acts">
              <Btn
                small
                variant="filled"
                icon="unarchive"
                disabled={restoring || blocked !== null}
                title={blocked ?? undefined}
                onClick={() =>
                  onAsk({
                    kind: "restore",
                    key: objectKey,
                    size: head.size,
                    storageClass: head.storageClass,
                  })
                }
              >
                {t(restoring ? "objstore.s3.restoringBtn" : "objstore.s3.restoreBtn")}
              </Btn>
            </div>
          ) : (
            <div className="mn-d-acts">
              <Btn
                small
                variant="filled"
                icon="download"
                onClick={() => onDownload([{ key: head.key, size: head.size }])}
              >
                {t("minio.obj.download")}
              </Btn>
              <Btn
                small
                variant="tonal"
                icon="link"
                onClick={() => onAsk({ kind: "share", key: objectKey })}
              >
                {t("minio.obj.share")}
              </Btn>
              {isTable(kind) ? (
                <Btn
                  small
                  variant="tonal"
                  icon="table_view"
                  title={t("minio.obj.asTableTitle")}
                  onClick={() => toast(t("minio.obj.asTableSoon"), "info")}
                >
                  {t("minio.obj.asTable")}
                </Btn>
              ) : null}
            </div>
          )}

          <div className="mn-sec">
            <div className="mn-sec-h">{t("minio.obj.details")}</div>
            <dl className="mn-facts">
              <dt>{t("minio.fact.size")}</dt>
              <dd>
                {fmtBytes(head.size)} <i>{t("minio.fact.bytes", { count: head.size })}</i>
              </dd>
              <dt>{t("minio.fact.type")}</dt>
              <dd>{head.contentType}</dd>
              <dt>{t("minio.fact.changed")}</dt>
              <dd>{when(head.modified)}</dd>
              <dt>ETag</dt>
              <dd className="mono">{head.etag}</dd>
              <dt>{t("minio.fact.class")}</dt>
              <dd>
                {store.classes.length > 1 && classLabel(head.storageClass) ? (
                  <>
                    {t(classLabel(head.storageClass)!)}{" "}
                    {head.storageClass === store.classes[0] ? null : <i>{head.storageClass}</i>}
                  </>
                ) : (
                  head.storageClass
                )}
              </dd>
              {locked ? (
                <>
                  <dt>{t("minio.fact.locked")}</dt>
                  <dd>
                    {head.legalHold
                      ? t("minio.fact.legalHold")
                      : t("minio.fact.until", { date: fmtDate(head.lockUntil ?? 0) })}{" "}
                    {head.lockMode ? <i>{head.lockMode}</i> : null}
                  </dd>
                </>
              ) : null}
            </dl>
          </div>

          <div className="mn-sec">
            <div className="mn-sec-h">
              {t("minio.meta.title")}
              <span>{t("minio.meta.hint")}</span>
            </div>
            <MnPairs
              pairs={head.metadata}
              disabled={frozen}
              namePlaceholder={t("minio.meta.name")}
              nameLabel={t("minio.meta.nameLabel")}
              valueLabel={t("minio.meta.valueLabel")}
              addLabel={t("minio.meta.add")}
              onChange={(next) =>
                write(
                  minioSetMetadata(handleId, bucket.name, objectKey, next),
                  t("minio.meta.saved"),
                )
              }
            />
          </div>

          {store.tags ? (
            <div className="mn-sec">
              <div className="mn-sec-h">
                {t("minio.tags.title")}
                <span>
                  {head.tagsKnown
                    ? t("minio.tags.count", { n: Object.keys(head.tags).length, max: MAX_TAGS })
                    : t("minio.tags.unknown")}
                </span>
              </div>
              {head.tagsKnown ? (
                <MnPairs
                  chips
                  max={MAX_TAGS}
                  pairs={head.tags}
                  disabled={blocked}
                  namePlaceholder={t("minio.tags.tag")}
                  nameLabel={t("minio.tags.nameLabel")}
                  valueLabel={t("minio.tags.valueLabel")}
                  addLabel={t("minio.tags.add")}
                  onChange={(next) =>
                    write(minioSetTags(handleId, bucket.name, objectKey, next), null)
                  }
                />
              ) : null}
            </div>
          ) : null}
        </>
      ) : null}

      {view.state === "ready" && bucket.versioning !== "off" && view.versions.length ? (
        <Versions bucket={bucket} versions={view.versions} blocked={blocked} onAsk={onAsk} />
      ) : null}
    </aside>
  );
}
