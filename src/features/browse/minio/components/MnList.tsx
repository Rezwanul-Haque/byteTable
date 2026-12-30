// The List layout: a table. The only one with multi-select and drop-to-upload.
// Only the rows in view are in the page, and the next thousand names are asked
// for near the end.

import { useVirtualizer } from "@tanstack/react-virtual";
import { useEffect, useMemo, useRef, type ReactNode } from "react";

import { useT } from "../../../../shared/i18n/useT";
import { Checkbox } from "../../../../shared/ui/Checkbox";
import { Icon } from "../../../../shared/ui/Icon";
import type { Bucket, S3Object } from "../api";
import { ago, useMn } from "../context";
import type { FolderCount } from "../hooks/useCounts";
import type { FolderView } from "../hooks/useFolder";
import {
  classLabel,
  classMark,
  dirOf,
  fmtBytes,
  isArchived,
  KIND_LABEL,
  kindOf,
  leaf,
} from "../objects";
import { MnKindIcon } from "./MnBits";
import type { Ask } from "./MnDialogs";

const ROW = 34;

type Row = { up: string } | { folder: string } | { object: S3Object };

export function MnList({
  bucket,
  folder,
  sel,
  view,
  counts,
  picked,
  dropping,
  empty,
  onPicked,
  onNav,
  onAsk,
  onDownload,
}: {
  bucket: Bucket;
  folder: string;
  sel: string | null;
  view: FolderView;
  counts: FolderCount;
  picked: ReadonlySet<string>;
  /** Files are being dragged over the window. */
  dropping: boolean;
  empty: ReactNode;
  onPicked: (next: Set<string>) => void;
  onNav: (folder: string, key: string | null) => void;
  onAsk: (ask: Ask) => void;
  onDownload: (objects: { key: string; size: number }[]) => void;
}) {
  const t = useT();
  const { store, blocked: blockedIn } = useMn();
  const blocked = blockedIn(bucket.name);
  const scroller = useRef<HTMLDivElement>(null);

  const rows = useMemo<Row[]>(
    () => [
      ...(folder ? [{ up: dirOf(folder) }] : []),
      ...view.pages.flatMap((p) => [
        ...p.folders.map((f) => ({ folder: f })),
        ...p.objects.map((o) => ({ object: o })),
      ]),
    ],
    [folder, view.pages],
  );
  const live = view.objects.filter((o) => !o.deleted);
  const all = live.length > 0 && live.every((o) => picked.has(o.key));

  // The compiler leaves this component unmemoized, which is what the virtualizer
  // needs. What it returns is used in this render only, never by a memoized child.
  // eslint-disable-next-line react-hooks/incompatible-library
  const virtual = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => ROW,
    overscan: 12,
  });
  const items = virtual.getVirtualItems();
  const last = items[items.length - 1]?.index ?? 0;
  const { loading, loadMore } = view;
  // A page that failed waits for the user to ask again.
  const hasMore = view.hasMore && !view.error;
  useEffect(() => {
    if (hasMore && !loading && last >= rows.length - 60) loadMore();
  }, [hasMore, loading, loadMore, last, rows.length]);
  useEffect(() => {
    if (scroller.current) scroller.current.scrollTop = 0;
  }, [bucket.name, folder]);

  const toggle = (key: string) => {
    const next = new Set(picked);
    if (!next.delete(key)) next.add(key);
    onPicked(next);
  };

  const cells = (row: Row): { className: string; body: ReactNode } => {
    if ("up" in row) {
      return {
        className: " mn-up",
        body: (
          <>
            <span role="cell" />
            <span role="cell" className="ckv-ic">
              <Icon name="arrow_upward" size={14} />
            </span>
            <span role="cell" className="mn-name">
              <button
                type="button"
                className="ckv-open ckv-name"
                onClick={() => onNav(row.up, null)}
              >
                {t("minio.list.up", { folder: row.up || bucket.name })}
              </button>
            </span>
            <span role="cell" />
            <span role="cell" />
            <span role="cell" />
            <span role="cell" />
          </>
        ),
      };
    }
    if ("folder" in row) {
      const s = counts.folders.get(row.folder);
      // Counted in order, so a folder with nothing under it is never reported.
      const none = !s && counts.done;
      return {
        className: "",
        body: (
          <>
            <span role="cell" />
            <span role="cell" className="ckv-ic">
              <Icon name="folder" size={16} style={{ color: "var(--accent)" }} />
            </span>
            <span role="cell" className="mn-name">
              <button
                type="button"
                className="ckv-open ckv-name"
                onClick={() => onNav(row.folder, null)}
                title={row.folder}
              >
                {leaf(row.folder)}
                <i>/</i>
              </button>
            </span>
            <span role="cell" className="mn-c">
              {s ? fmtBytes(s.size) : none ? fmtBytes(0) : "…"}
            </span>
            <span role="cell" className="mn-c dim">
              {s || none ? t("minio.count.objects", { count: s?.count ?? 0 }) : ""}
            </span>
            <span role="cell" className="mn-c dim">
              {s?.newest ? ago(s.newest) : ""}
            </span>
            <span role="cell" className="ckv-acts">
              <button
                type="button"
                className="del"
                disabled={blocked !== null}
                onClick={() => onAsk({ kind: "deleteFolder", folder: row.folder })}
                title={blocked ?? t("minio.list.deleteFolder")}
                aria-label={t("minio.list.deleteFolderAria", { name: row.folder })}
              >
                <Icon name="delete" size={13} />
              </button>
            </span>
          </>
        ),
      };
    }
    const o = row.object;
    const name = leaf(o.key);
    const archived = isArchived(store.archived, o);
    const mark = archived ? t("objstore.s3.archivedMark") : classMark(o.storageClass);
    const label = classLabel(o.storageClass);
    return {
      className: (sel === o.key ? " sel" : "") + (o.deleted ? " gone" : ""),
      body: (
        <>
          <span role="cell">
            <Checkbox
              aria-label={t("minio.list.select", { name })}
              checked={picked.has(o.key)}
              onChange={() => toggle(o.key)}
              disabled={o.deleted}
            />
          </span>
          <span role="cell" className="ckv-ic">
            <MnKindIcon name={o.key} />
          </span>
          <span role="cell" className="mn-name">
            <button
              type="button"
              className="ckv-open ckv-name"
              aria-current={sel === o.key ? "true" : undefined}
              onClick={() => onNav(folder, o.key)}
              title={o.key}
            >
              {name}
            </button>
          </span>
          <span role="cell" className="mn-c">
            {fmtBytes(o.size)}
          </span>
          <span role="cell" className="mn-c dim">
            {/* The mark needs the room, and the icon says the kind as well. */}
            {o.deleted ? t("minio.list.deleted") : archived ? null : t(KIND_LABEL[kindOf(o.key)])}
            {mark && !o.deleted ? (
              <em
                className={archived ? "cold" : undefined}
                title={
                  (label ? t(label) : o.storageClass) +
                  (archived ? " · " + t("objstore.s3.archivedHint") : "")
                }
              >
                {mark}
              </em>
            ) : null}
            {o.versions > 1 && !o.deleted ? (
              <em title={t("minio.list.versions", { count: o.versions })}>{o.versions}</em>
            ) : null}
          </span>
          <span role="cell" className="mn-c dim">
            {ago(o.modified)}
          </span>
          <span role="cell" className="ckv-acts">
            {o.deleted ? null : (
              <>
                {archived ? null : (
                  <>
                    <button
                      type="button"
                      onClick={() => onDownload([o])}
                      title={t("minio.obj.download")}
                      aria-label={t("minio.list.download", { name })}
                    >
                      <Icon name="download" size={13} />
                    </button>
                    <button
                      type="button"
                      onClick={() => onAsk({ kind: "share", key: o.key })}
                      title={t("minio.share.title")}
                      aria-label={t("minio.list.share", { name })}
                    >
                      <Icon name="link" size={13} />
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className="del"
                  disabled={blocked !== null}
                  onClick={() => onAsk({ kind: "delete", objects: [o] })}
                  title={blocked ?? t("common.delete")}
                  aria-label={t("minio.list.delete", { name })}
                >
                  <Icon name="delete" size={13} />
                </button>
              </>
            )}
          </span>
        </>
      ),
    };
  };

  const nothing = view.ready && !view.folders.length && !view.objects.length;
  return (
    <div
      ref={scroller}
      className={"mn-list" + (dropping && blocked === null ? " drop" : "")}
      role="table"
      aria-label={t("minio.list.aria", { where: bucket.name + "/" + folder })}
      aria-rowcount={view.hasMore ? -1 : rows.length + 1}
      aria-busy={view.loading}
    >
      <div className="mn-row mn-head" role="row" aria-rowindex={1}>
        <span role="columnheader">
          <Checkbox
            aria-label={t("minio.list.selectAll")}
            checked={all}
            indeterminate={!all && picked.size > 0}
            onChange={() => onPicked(all ? new Set() : new Set(live.map((o) => o.key)))}
            disabled={!live.length}
          />
        </span>
        <span role="columnheader" aria-label={t("minio.col.kind")} />
        <span role="columnheader">{t("minio.col.name")}</span>
        <span role="columnheader">{t("minio.col.size")}</span>
        <span role="columnheader">{t("minio.col.kind")}</span>
        <span role="columnheader">{t("minio.col.changed")}</span>
        <span role="columnheader" aria-label={t("minio.col.actions")} />
      </div>
      <div className="mn-rows" style={{ height: virtual.getTotalSize() }} role="rowgroup">
        {items.map((v) => {
          const { className, body } = cells(rows[v.index]!);
          return (
            <div
              key={v.key}
              className={"mn-row" + className}
              role="row"
              aria-rowindex={v.index + 2}
              style={{ transform: "translateY(" + v.start + "px)" }}
            >
              {body}
            </div>
          );
        })}
      </div>
      {!view.ready ? <div className="cs-loading">{t("minio.loading")}</div> : null}
      {nothing ? empty : null}
    </div>
  );
}
