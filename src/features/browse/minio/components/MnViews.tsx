// Two more ways to lay out the open folder.
//   Columns: one column per folder level, the panel last. The buckets
//            themselves are in the sidebar.
//   Map:     every folder and file as a block sized by the space it takes.
// Both share the List's bar, panel, dialogs and footer.

import { useVirtualizer } from "@tanstack/react-virtual";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";

import { useT } from "../../../../shared/i18n/useT";
import { Btn } from "../../../../shared/ui/Btn";
import { Icon } from "../../../../shared/ui/Icon";
import type { ObjectLayout } from "../../../settings/api";
import type { Bucket, BucketStat, S3Object, Summary } from "../api";
import { ago, useMn } from "../context";
import { useSummary, type FolderCount } from "../hooks/useCounts";
import { useFolder, type FolderView } from "../hooks/useFolder";
import {
  capBlocks,
  fmtBytes,
  GROUP_LABEL,
  groupOf,
  GROUPS,
  KIND_LABEL,
  kindOf,
  leaf,
  levelsOf,
  s3uri,
  treemap,
  type Group,
} from "../objects";
import { MnBucketIcon, MnGroupBar, MnKindIcon, MnSeg } from "./MnBits";
import type { Ask } from "./MnDialogs";

export function MnLayoutSwitch({
  value,
  onChange,
}: {
  value: ObjectLayout;
  onChange: (v: ObjectLayout) => void;
}) {
  const t = useT();
  return (
    <MnSeg
      className="mn-lay"
      label={t("minio.layout")}
      value={value}
      onPick={onChange}
      options={[
        {
          value: "list",
          label: t("minio.layout.list"),
          icon: "view_list",
          title: t("minio.layout.listHint"),
        },
        {
          value: "columns",
          label: t("minio.layout.columns"),
          icon: "view_column",
          title: t("minio.layout.columnsHint"),
        },
        {
          value: "map",
          label: t("minio.layout.map"),
          icon: "space_dashboard",
          title: t("minio.layout.mapHint"),
        },
      ]}
    />
  );
}

/** What the open folder holds. Shown where the object panel goes when no object
 *  is open. */
export function MnFolderInfo({
  bucket,
  folder,
  counts,
  stat,
  onAsk,
  onOpenSettings,
}: {
  bucket: Bucket;
  folder: string;
  counts: FolderCount;
  stat: BucketStat | null;
  onAsk: (ask: Ask) => void;
  onOpenSettings: (bucket: string) => void;
}) {
  const t = useT();
  const { blocked: blockedIn, copy } = useMn();
  const blocked = blockedIn(bucket.name);
  const s = counts.total;
  const uri = s3uri(bucket.name, folder);
  const uploads = stat?.uploads.reduce((a, u) => a + u.size, 0) ?? 0;
  return (
    <aside
      className="mn-finfo"
      aria-label={t("minio.finfo.aria", { where: bucket.name + "/" + folder })}
    >
      <div className="mn-finfo-h">
        {folder ? (
          <Icon name="folder_open" size={22} style={{ color: "var(--accent)" }} />
        ) : (
          <MnBucketIcon access={bucket.access} size={22} />
        )}
        <div>
          <h3>{folder ? leaf(folder) + "/" : bucket.name}</h3>
          <span role="status">
            {s
              ? t("minio.count.objects", { count: s.count }) +
                " · " +
                fmtBytes(s.size) +
                (s.newest ? " · " + t("minio.finfo.changed", { when: ago(s.newest) }) : "")
              : ""}
            {counts.done ? "" : " " + t("minio.counting")}
          </span>
        </div>
      </div>
      <button
        type="button"
        className="mn-finfo-uri"
        onClick={() => copy(uri, t("minio.copied.uri"))}
        title={t("minio.finfo.copy")}
      >
        <code>{uri}</code>
        <Icon name="content_copy" size={12} />
      </button>

      {s?.groups.length ? (
        <div className="mn-sec">
          <div className="mn-sec-h">{t("minio.finfo.space")}</div>
          <MnGroupBar groups={s.groups} total={s.size} />
          {s.groups.map((g) => (
            <div key={g.group} className="mn-grow">
              <i className={"g-" + g.group} />
              <span>{t(GROUP_LABEL[g.group])}</span>
              <em>{t("minio.count.plain", { n: g.count })}</em>
              <b>{fmtBytes(g.size)}</b>
              <em>{Math.round((g.size / Math.max(1, s.size)) * 100)}%</em>
            </div>
          ))}
        </div>
      ) : counts.done ? (
        <p className="mn-card-note">{t("minio.finfo.nothing")}</p>
      ) : null}

      {!folder && stat && (stat.hidden || stat.uploads.length) ? (
        <div className="mn-sec">
          <div className="mn-sec-h">{t("minio.finfo.unseen")}</div>
          {stat.hidden ? (
            <div className="mn-grow">
              <i className="g-old" />
              <span>{t("minio.earlier")}</span>
              <em />
              <b>{fmtBytes(stat.hidden)}</b>
              <em />
            </div>
          ) : null}
          {stat.uploads.length ? (
            <div className="mn-grow">
              <i className="g-up" />
              <span>{t("minio.unfinished")}</span>
              <em>{stat.uploads.length}</em>
              <b>{fmtBytes(uploads)}</b>
              <em />
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="mn-d-acts">
        <Btn
          small
          variant="filled"
          icon="upload"
          disabled={blocked !== null}
          title={blocked ?? undefined}
          onClick={() => onAsk({ kind: "upload" })}
        >
          {t("minio.finfo.upload")}
        </Btn>
        <Btn
          small
          variant="tonal"
          icon="create_new_folder"
          disabled={blocked !== null}
          title={blocked ?? undefined}
          onClick={() => onAsk({ kind: "folder" })}
        >
          {t("minio.dir.title")}
        </Btn>
        {folder ? (
          <Btn
            small
            variant="tonal"
            icon="delete"
            disabled={blocked !== null}
            title={blocked ?? undefined}
            onClick={() => onAsk({ kind: "deleteFolder", folder })}
          >
            {t("minio.del.folderTitle")}
          </Btn>
        ) : (
          <Btn small variant="tonal" icon="tune" onClick={() => onOpenSettings(bucket.name)}>
            {t("minio.finfo.settings")}
          </Btn>
        )}
      </div>
    </aside>
  );
}

// ---------------------------------------------------------------- Columns

const ITEM = 31;

/** Move focus to a column's current item, or its first. */
function focusColumn(columns: HTMLElement | null, at: number) {
  const col = columns?.querySelectorAll<HTMLElement>(".mn-col")[at];
  (
    col?.querySelector<HTMLElement>(".mn-ci.on") ?? col?.querySelector<HTMLElement>(".mn-ci")
  )?.focus();
}

function Column({
  bucket,
  prefix,
  next,
  sel,
  startsWith,
  withDeleted,
  onNav,
}: {
  bucket: string;
  prefix: string;
  /** The folder open in the next column. */
  next: string | undefined;
  sel: string | null;
  startsWith: string;
  withDeleted: boolean;
  onNav: (folder: string, key: string | null) => void;
}) {
  const t = useT();
  const view = useFolder(bucket, prefix, startsWith, withDeleted);
  const counts = useSummary(bucket, prefix);
  const scroller = useRef<HTMLDivElement>(null);
  const rows = useMemo<({ folder: string } | { object: S3Object })[]>(
    () =>
      view.pages.flatMap((p) => [
        ...p.folders.map((f) => ({ folder: f })),
        ...p.objects.map((o) => ({ object: o })),
      ]),
    [view.pages],
  );
  // The compiler leaves this component unmemoized, which is what the virtualizer
  // needs. What it returns is used in this render only, never by a memoized child.
  // eslint-disable-next-line react-hooks/incompatible-library
  const virtual = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => ITEM,
    overscan: 10,
  });
  const items = virtual.getVirtualItems();
  const last = items[items.length - 1]?.index ?? 0;
  const { loading, loadMore } = view;
  const hasMore = view.hasMore && !view.error;
  useEffect(() => {
    if (hasMore && !loading && last >= rows.length - 40) loadMore();
  }, [hasMore, loading, loadMore, last, rows.length]);

  // Rows outside the view are not in the page, so moving to one scrolls first.
  const onKey = (e: KeyboardEvent) => {
    const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
    const at = Number((e.target as HTMLElement).dataset.at ?? NaN);
    if (!step || Number.isNaN(at)) return;
    e.preventDefault();
    const to = Math.min(rows.length - 1, Math.max(0, at + step));
    virtual.scrollToIndex(to);
    requestAnimationFrame(() =>
      scroller.current?.querySelector<HTMLElement>('[data-at="' + to + '"]')?.focus(),
    );
  };
  return (
    <div
      className="mn-col"
      role="group"
      aria-label={bucket + "/" + prefix}
      ref={scroller}
      onKeyDown={onKey}
    >
      <div className="mn-col-h">
        <span>{prefix ? leaf(prefix) + "/" : bucket}</span>
        <em>
          {rows.length}
          {view.hasMore ? "+" : ""}
        </em>
      </div>
      <div className="mn-rows" style={{ height: virtual.getTotalSize() }}>
        {items.map((v) => {
          const row = rows[v.index]!;
          const place = { transform: "translateY(" + v.start + "px)" };
          if ("folder" in row) {
            const s = counts.folders.get(row.folder);
            const on = row.folder === next;
            return (
              <button
                key={v.key}
                type="button"
                data-at={v.index}
                style={place}
                className={"mn-ci" + (on ? " on" : "")}
                aria-current={on ? "true" : undefined}
                onClick={() => onNav(row.folder, null)}
                title={row.folder}
              >
                <Icon name="folder" size={15} style={{ color: "var(--accent)" }} />
                <span>{leaf(row.folder)}</span>
                <em>{s ? fmtBytes(s.size) : counts.done ? fmtBytes(0) : "…"}</em>
                <Icon name="chevron_right" size={14} />
              </button>
            );
          }
          const o = row.object;
          const on = sel === o.key;
          return (
            <button
              key={v.key}
              type="button"
              data-at={v.index}
              style={place}
              className={"mn-ci" + (on ? " on sel" : "") + (o.deleted ? " gone" : "")}
              aria-current={on ? "true" : undefined}
              onClick={() => onNav(prefix, o.key)}
              title={o.key}
            >
              <MnKindIcon name={o.key} />
              <span>{leaf(o.key)}</span>
              <em>{o.deleted ? t("minio.list.deleted") : fmtBytes(o.size)}</em>
            </button>
          );
        })}
      </div>
      {view.error ? <div className="mn-col-none">{view.error}</div> : null}
      {view.ready && !view.error && !rows.length ? (
        <div className="mn-col-none">
          {startsWith ? t("minio.empty.noMatch", { q: startsWith }) : t("minio.col.empty")}
        </div>
      ) : null}
    </div>
  );
}

export function MnColumns({
  bucket,
  folder,
  sel,
  startsWith,
  withDeleted,
  onNav,
  side,
}: {
  bucket: string;
  folder: string;
  sel: string | null;
  startsWith: string;
  withDeleted: boolean;
  onNav: (folder: string, key: string | null) => void;
  side: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const levels = levelsOf(folder);
  // Keep the newest column in view.
  useEffect(() => {
    if (ref.current) ref.current.scrollLeft = ref.current.scrollWidth;
  }, [bucket, folder, sel]);
  // And through a resize, unless the user has scrolled back to an earlier one.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let atEnd = true;
    const onScroll = () => {
      atEnd = el.scrollLeft + el.clientWidth >= el.scrollWidth - 8;
    };
    const ro = new ResizeObserver(() => {
      if (atEnd) el.scrollLeft = el.scrollWidth;
    });
    ro.observe(el);
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      ro.disconnect();
      el.removeEventListener("scroll", onScroll);
    };
  }, []);

  const onKey = (e: KeyboardEvent) => {
    const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    const all = Array.from(ref.current?.querySelectorAll<HTMLElement>(".mn-col") ?? []);
    const at = all.findIndex((c) => c.contains(e.target as Node));
    if (at < 0) return;
    e.preventDefault();
    if (at + step >= 0 && at + step < all.length) focusColumn(ref.current, at + step);
  };
  return (
    <div className="mn-cols" ref={ref} onKeyDown={onKey}>
      {levels.map((p, i) => (
        <Column
          key={bucket + "/" + p}
          bucket={bucket}
          prefix={p}
          next={levels[i + 1]}
          sel={sel}
          startsWith={i === levels.length - 1 ? startsWith : ""}
          withDeleted={withDeleted}
          onNav={onNav}
        />
      ))}
      <div className="mn-col-side">{side}</div>
    </div>
  );
}

// ---------------------------------------------------------------- Map

interface Block {
  id: string;
  name: string;
  meta: string;
  size: number;
  icon: ReactNode;
  tone: string;
  /** A folder's mix of kinds. */
  mix?: Summary;
  open: () => void;
  selected?: boolean;
  /** Its size is not known yet, so it is drawn at a neutral one. */
  counting?: boolean;
}

/** Pages read ahead for the Map: the largest file may be on a later one. */
const MAP_PAGES = 10;
/** The least share of the view a block is drawn at, so it can be clicked. */
const FLOOR = 0.006;

export function MnMap({
  bucket,
  folder,
  sel,
  startsWith,
  view,
  counts,
  stat,
  empty,
  onNav,
  onOpenSettings,
}: {
  bucket: Bucket;
  folder: string;
  sel: string | null;
  startsWith: string;
  view: FolderView;
  counts: FolderCount;
  stat: BucketStat | null;
  empty: ReactNode;
  onNav: (folder: string, key: string | null) => void;
  onOpenSettings: (bucket: string) => void;
}) {
  const t = useT();
  const box = useRef<HTMLDivElement>(null);
  const [area, setArea] = useState({ w: 900, h: 520 });
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => {
      const r = e?.contentRect;
      if (r && r.width > 40 && r.height > 40) {
        setArea({ w: Math.round(r.width), h: Math.round(r.height) });
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const { loading, loadMore, pages } = view;
  const hasMore = view.hasMore && !view.error;
  useEffect(() => {
    if (hasMore && !loading && pages.length < MAP_PAGES) loadMore();
  }, [hasMore, loading, loadMore, pages.length]);

  const { blocks, rest, groups, total } = useMemo(() => {
    const all: Block[] = [];
    const groups = new Set<Group>();
    for (const f of view.folders) {
      const s = counts.folders.get(f);
      s?.groups.forEach((g) => groups.add(g.group));
      all.push({
        id: f,
        name: leaf(f) + "/",
        meta:
          s || counts.done
            ? t("minio.count.objects", { count: s?.count ?? 0 })
            : t("minio.counting"),
        size: s?.size ?? 0,
        icon: <Icon name="folder" size={14} />,
        tone: "dir g-" + (s?.groups[0]?.group ?? "other"),
        ...(s ? { mix: s } : {}),
        counting: !s && !counts.done,
        open: () => onNav(f, null),
      });
    }
    for (const o of view.objects) {
      if (o.deleted) continue;
      const g = groupOf(o.key);
      groups.add(g);
      all.push({
        id: o.key,
        name: leaf(o.key),
        meta: t(KIND_LABEL[kindOf(o.key)]),
        size: o.size,
        icon: <MnKindIcon name={o.key} size={14} />,
        tone: "g-" + g,
        selected: sel === o.key,
        open: () => onNav(folder, o.key),
      });
    }
    // At the top of a bucket, also the space a listing never shows.
    if (!folder && !startsWith && stat) {
      const uploads = stat.uploads.reduce((a, u) => a + u.size, 0);
      const ghost = (id: string, name: string, size: number, icon: string) =>
        size > 0 &&
        all.push({
          id: "~" + id,
          name,
          meta: t("minio.map.unlisted"),
          size,
          icon: <Icon name={icon} size={14} />,
          tone: "ghost g-" + id,
          open: () => onOpenSettings(bucket.name),
        });
      ghost("old", t("minio.earlier"), stat.hidden, "history");
      ghost("up", t("minio.unfinished"), uploads, "upload_file");
    }
    const { shown, rest } = capBlocks(all);
    return { blocks: shown, rest, groups, total: all.reduce((a, b) => a + b.size, 0) };
  }, [
    view.folders,
    view.objects,
    counts,
    stat,
    folder,
    startsWith,
    sel,
    bucket.name,
    onNav,
    onOpenSettings,
    t,
  ]);

  const restSize = rest.reduce((a, b) => a + b.size, 0);
  const floor = Math.max(total * FLOOR, 1);
  // Until a folder is counted it is drawn as an average block.
  const known = blocks.filter((b) => !b.counting);
  const neutral = known.length ? Math.max(floor, total / known.length) : 1;
  const weights = [
    ...blocks.map((b) => (b.counting ? neutral : Math.max(b.size, floor))),
    ...(rest.length ? [Math.max(restSize, floor)] : []),
  ];
  const rects = treemap(weights, area.w, area.h);
  const floored = blocks.some((b) => !b.counting && b.size < floor);
  const share = (n: number) => (total ? Math.round((n / total) * 100) : 0);
  const restRect = rest.length ? rects[blocks.length] : undefined;

  return (
    <div className="mn-map-wrap">
      <div
        className="mn-map"
        ref={box}
        role="group"
        aria-label={t("minio.map.aria", { where: bucket.name + "/" + folder })}
      >
        {!view.ready ? <div className="cs-loading">{t("minio.loading")}</div> : null}
        {view.ready && !blocks.length ? empty : null}
        {blocks.map((b, i) => {
          const r = rects[i]!;
          const big = r.w >= 96 && r.h >= 56;
          const mid = r.w >= 62 && r.h >= 30;
          const tiny = r.w < 26 || r.h < 22;
          const size = b.counting ? t("minio.counting") : fmtBytes(b.size);
          return (
            <button
              key={b.id}
              type="button"
              className={"mn-tile " + b.tone + (b.selected ? " sel" : "")}
              aria-current={b.selected ? "true" : undefined}
              style={{ left: r.x, top: r.y, width: r.w, height: r.h }}
              title={
                b.name +
                " · " +
                size +
                (b.counting ? "" : " · " + t("minio.map.share", { n: share(b.size) }))
              }
              aria-label={[
                b.name,
                b.meta,
                ...(b.counting ? [] : [size, t("minio.map.share", { n: share(b.size) })]),
              ].join(", ")}
              onClick={b.open}
            >
              <span className="mn-tile-in">
                {tiny ? null : (
                  <span className="mn-tile-top">
                    {b.icon}
                    {mid ? <b>{b.name}</b> : null}
                  </span>
                )}
                {big && !b.counting ? <span className="mn-tile-size">{size}</span> : null}
                {big ? (
                  <span className="mn-tile-meta">
                    {b.meta}
                    {!b.counting && share(b.size) >= 1 ? " · " + share(b.size) + "%" : ""}
                  </span>
                ) : null}
                {big && b.mix && r.h >= 84 ? (
                  <MnGroupBar groups={b.mix.groups} total={b.mix.size} />
                ) : null}
              </span>
            </button>
          );
        })}
        {restRect ? (
          <div
            className="mn-tile rest"
            style={{ left: restRect.x, top: restRect.y, width: restRect.w, height: restRect.h }}
            title={t("minio.map.smaller", { count: rest.length }) + " · " + fmtBytes(restSize)}
          >
            <span className="mn-tile-in">
              <span className="mn-tile-meta">{t("minio.map.smaller", { count: rest.length })}</span>
              <span className="mn-tile-meta">{fmtBytes(restSize)}</span>
            </span>
          </div>
        ) : null}
      </div>
      <div className="mn-map-key">
        {GROUPS.filter((g) => groups.has(g)).map((g) => (
          <span key={g}>
            <i className={"g-" + g} />
            {t(GROUP_LABEL[g])}
          </span>
        ))}
        {blocks.some((b) => b.tone.startsWith("ghost")) ? (
          <span>
            <i className="g-old" />
            {t("minio.map.hidden")}
          </span>
        ) : null}
        <div style={{ flex: 1 }} />
        <span className="mn-map-note">
          {t("minio.map.note")}
          {floored ? " " + t("minio.map.floor") : ""}
          {view.hasMore && pages.length >= MAP_PAGES ? " " + t("minio.map.some") : ""}
        </span>
      </div>
    </div>
  );
}
