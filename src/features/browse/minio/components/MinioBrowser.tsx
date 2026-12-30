// The object browser: the home tab. One bar, one footer and one set of dialogs
// over three ways to lay out the open folder.

import { useEffect, useState } from "react";

import { hasDesktopShell } from "../../../data_file/dialog";
import { fmtNumber } from "../../../../shared/i18n";
import { useT } from "../../../../shared/i18n/useT";
import { Btn } from "../../../../shared/ui/Btn";
import { Icon } from "../../../../shared/ui/Icon";
import { IconBtn } from "../../../../shared/ui/IconBtn";
import { useToast } from "../../../../shared/ui/toastContext";
import { useSettingsStore } from "../../../settings/state";
import { minioDownload, type Bucket, type Restore } from "../api";
import { useMn } from "../context";
import { pickDestination } from "../dialog";
import { useBucketStat, useSummary } from "../hooks/useCounts";
import { useFind } from "../hooks/useFind";
import { useFolder } from "../hooks/useFolder";
import { dirOf, fmtBytes, isArchived, s3uri } from "../objects";
import { MnBucketIcon, MnNote } from "./MnBits";
import { MnDetail } from "./MnDetail";
import {
  MnClass,
  MnDelete,
  MnMove,
  MnNewFolder,
  MnRestore,
  MnShare,
  MnUpload,
  MnVersionDelete,
  type Ask,
} from "./MnDialogs";
import { MnList } from "./MnList";
import { MnResults } from "./MnResults";
import { MnColumns, MnFolderInfo, MnLayoutSwitch, MnMap } from "./MnViews";

/** A text that settles: the listing is asked once typing pauses. */
function useSettled(text: string, ms = 200): string {
  const [settled, setSettled] = useState(text);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(text), text ? ms : 0);
    return () => clearTimeout(timer);
  }, [text, ms]);
  return settled;
}

export function MinioBrowser({
  bucket,
  folder,
  sel,
  showing,
  onNav,
  onOpenSettings,
  onTransfers,
}: {
  bucket: Bucket;
  folder: string;
  sel: string | null;
  /** This tab is the one in view, so it takes files dropped on the window. */
  showing: boolean;
  onNav: (folder: string, key: string | null) => void;
  onOpenSettings: (bucket: string) => void;
  onTransfers: () => void;
}) {
  const t = useT();
  const toast = useToast();
  const { handleId, store, blocked: blockedIn, touch, failed, copy } = useMn();
  const blocked = blockedIn(bucket.name);
  const layout = useSettingsStore((s) => s.settings.objectLayout);
  const setSetting = useSettingsStore((s) => s.setSetting);
  const [q, setQ] = useState("");
  /** The search looks through the whole bucket and not at this folder. */
  const [whole, setWhole] = useState(false);
  const [showDeleted, setShowDeleted] = useState(false);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [ask, setAsk] = useState<Ask | null>(null);
  const [dropping, setDropping] = useState(false);

  useEffect(() => {
    setQ("");
    setWhole(false);
    setPicked(new Set());
  }, [bucket.name, folder, layout]);

  const versioned = bucket.versioning === "on" || bucket.versioning === "paused";
  const withDeleted = showDeleted && versioned;
  const typed = useSettled(q.trim(), whole ? 400 : 200);
  // One letter is in nearly every name, so it is not worth reading them all.
  const finding = whole && typed.length > 1 ? typed : "";
  const startsWith = whole ? "" : typed;
  const view = useFolder(bucket.name, folder, startsWith, withDeleted);
  const counts = useSummary(bucket.name, folder);
  const stat = useBucketStat(bucket.name);
  const find = useFind(bucket.name, finding);

  // Files dropped anywhere on the window open the upload dialog with them. The
  // webview reports paths, which the page itself never could.
  const takesDrops = showing && blocked === null;
  useEffect(() => {
    if (!takesDrops || !hasDesktopShell()) return;
    let stop: (() => void) | undefined;
    let gone = false;
    void (async () => {
      const { getCurrentWebview } = await import("@tauri-apps/api/webview");
      const un = await getCurrentWebview().onDragDropEvent(({ payload }) => {
        if (payload.type === "enter") setDropping(payload.paths.length > 0);
        else if (payload.type === "leave") setDropping(false);
        else if (payload.type === "drop") {
          setDropping(false);
          const paths = payload.paths;
          if (paths.length) {
            setAsk((cur) =>
              cur === null || cur.kind === "upload" ? { kind: "upload", paths } : cur,
            );
          }
        }
      });
      if (gone) un();
      else stop = un;
    })().catch(() => {});
    return () => {
      gone = true;
      stop?.();
      setDropping(false);
    };
  }, [takesDrops]);

  const download = async (
    wanted: { key: string; size: number; storageClass?: string; restore?: Restore | null }[],
  ) => {
    // An archived object has nothing to download until it is restored.
    const objects = wanted.filter(
      ({ storageClass = "", restore = null }) =>
        !isArchived(store.archived, { storageClass, restore }),
    );
    if (objects.length < wanted.length) {
      toast(t("objstore.s3.skipped", { count: wanted.length - objects.length }), "info");
    }
    if (!objects.length) return;
    try {
      const to = await pickDestination(objects.map((o) => o.key));
      if (!to) return;
      await minioDownload(
        handleId,
        bucket.name,
        objects.map(({ key, size }) => ({ key, size })),
        to,
      );
      setPicked(new Set());
      onTransfers();
    } catch (e) {
      failed(bucket.name, e, false);
    }
  };

  const pickedObjects = view.objects.filter((o) => picked.has(o.key) && !o.deleted);
  const crumbs = folder.split("/").filter(Boolean);
  const uploads = stat?.uploads ?? [];
  const uploadBytes = uploads.reduce((a, u) => a + u.size, 0);
  const uri = s3uri(bucket.name, folder);

  const empty = view.error ? (
    <div className="ckv-empty">
      <Icon name="error" size={28} style={{ color: "var(--danger)" }} />
      <b>{t("minio.err.list")}</b>
      <span>{view.error}</span>
    </div>
  ) : startsWith ? (
    <div className="ckv-empty">
      <Icon name="search_off" size={28} />
      <b>{t("minio.empty.noMatch", { q: startsWith })}</b>
      <span>{t("minio.empty.noMatchWhy")}</span>
      <Btn icon="manage_search" onClick={() => setSearch(q, true)}>
        {t("minio.bar.whole")}
      </Btn>
    </div>
  ) : (
    <div className="ckv-empty">
      <Icon name="cloud_upload" size={28} />
      <b>{t(folder ? "minio.empty.folder" : "minio.empty.bucket")}</b>
      <span>{blocked ?? t(layout === "list" ? "minio.empty.drop" : "minio.empty.use")}</span>
      <Btn
        variant="filled"
        icon="upload"
        disabled={blocked !== null}
        onClick={() => setAsk({ kind: "upload" })}
      >
        {t("minio.upload")}
      </Btn>
    </div>
  );

  const detail = sel ? (
    <MnDetail
      key={bucket.name + "/" + sel}
      bucket={bucket}
      objectKey={sel}
      onClose={() => onNav(folder, null)}
      onAsk={setAsk}
      onDownload={(o) => void download(o)}
    />
  ) : null;
  const side = detail ?? (
    <MnFolderInfo
      bucket={bucket}
      folder={folder}
      counts={counts}
      stat={stat}
      onAsk={setAsk}
      onOpenSettings={onOpenSettings}
    />
  );
  const close = () => setAsk(null);
  const setSearch = (text: string, all = whole) => {
    setQ(text);
    setWhole(all);
    // An object opened from the results may be in another folder. Once they are
    // gone, it would sit beside a folder it is not in.
    if ((!text || !all) && sel && dirOf(sel) !== folder) onNav(folder, null);
  };

  return (
    <div className="cs-pane mn" data-screen-label={store.name + " objects: " + layout}>
      <div className="ckv-bar mn-bar">
        <nav className="ckv-crumbs" aria-label={t("minio.bar.folder")}>
          <button
            type="button"
            className={folder ? "" : "cur"}
            onClick={() => onNav("", null)}
            title={bucket.name + " · " + t(`minio.access.${bucket.access}`)}
          >
            <MnBucketIcon bucket={bucket} size={14} /> <span>{bucket.name}</span>
          </button>
          {crumbs.map((c, i) => {
            const last = i === crumbs.length - 1;
            return (
              <span key={i} className="mn-crumb">
                <Icon name="chevron_right" size={14} />
                <button
                  type="button"
                  className={last ? "cur" : ""}
                  aria-current={last ? "location" : undefined}
                  aria-label={c}
                  onClick={() => onNav(crumbs.slice(0, i + 1).join("/") + "/", null)}
                  title={c}
                >
                  {/* A parent is its first letter, so a deep path stays short. */}
                  {last ? c : Array.from(c)[0]}
                </button>
              </span>
            );
          })}
          <button
            type="button"
            className="ckv-crumb-copy"
            onClick={() => copy(uri, t("minio.copied.uri"))}
            title={t("minio.bar.copy")}
            aria-label={t("minio.bar.copy")}
          >
            <Icon name="content_copy" size={12} />
          </button>
        </nav>
        <label
          className="cs-search ckv-search"
          title={t(whole ? "minio.bar.wholeTitle" : "minio.bar.searchTitle")}
        >
          <Icon name="search" size={14} style={{ color: "var(--text-dim)" }} />
          <input
            placeholder={t(whole ? "minio.bar.searchWhole" : "minio.bar.search")}
            aria-label={t(whole ? "minio.bar.whole" : "minio.bar.searchAria")}
            value={q}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && q) setSearch("");
            }}
            spellCheck={false}
          />
          {q ? (
            <IconBtn
              icon="close"
              title={t("minio.bar.clear")}
              onClick={() => setSearch("")}
              size={14}
            />
          ) : null}
          <IconBtn
            icon="manage_search"
            size={16}
            active={whole}
            aria-pressed={whole}
            aria-label={t("minio.bar.whole")}
            title={t("minio.bar.wholeTitle")}
            onClick={() => setSearch(q, !whole)}
          />
        </label>
        <div className="mn-bar-tools">
          <MnLayoutSwitch value={layout} onChange={(v) => setSetting("objectLayout", v)} />
          {versioned ? (
            <IconBtn
              icon="restore_from_trash"
              size={17}
              active={showDeleted}
              aria-pressed={showDeleted}
              aria-label={t("minio.bar.deleted")}
              title={t("minio.bar.deletedTitle")}
              onClick={() => setShowDeleted(!showDeleted)}
            />
          ) : null}
          <IconBtn
            icon="tune"
            size={17}
            title={t("minio.bar.settings", { bucket: bucket.name })}
            onClick={() => onOpenSettings(bucket.name)}
          />
          <IconBtn
            icon="create_new_folder"
            size={17}
            title={blocked ?? t("minio.bar.newFolder")}
            disabled={blocked !== null}
            onClick={() => setAsk({ kind: "folder" })}
          />
          <Btn
            variant="filled"
            icon="upload"
            disabled={blocked !== null}
            title={blocked ?? undefined}
            onClick={() => setAsk({ kind: "upload" })}
          >
            {t("minio.upload")}
          </Btn>
        </div>
      </div>

      {layout === "list" && !finding && pickedObjects.length ? (
        <div className="mn-bulk" role="status">
          <b>{t("minio.bulk.selected", { count: pickedObjects.length })}</b>
          <span>{fmtBytes(pickedObjects.reduce((a, o) => a + o.size, 0))}</span>
          <div style={{ flex: 1 }} />
          <Btn small variant="tonal" icon="download" onClick={() => void download(pickedObjects)}>
            {t("minio.obj.download")}
          </Btn>
          <Btn
            small
            variant="tonal"
            icon="delete"
            disabled={blocked !== null}
            title={blocked ?? undefined}
            onClick={() => setAsk({ kind: "delete", objects: pickedObjects })}
          >
            {t("common.delete")}
          </Btn>
          <IconBtn
            icon="close"
            size={15}
            title={t("minio.bulk.clear")}
            onClick={() => setPicked(new Set())}
          />
        </div>
      ) : null}

      {/* A later page that failed: what is listed stays. */}
      {view.error && view.pages.length ? (
        <MnNote tone="bad" icon="error" title={view.error}>
          <button type="button" onClick={view.loadMore}>
            {t("minio.retry")}
          </button>
        </MnNote>
      ) : null}

      {finding ? (
        <div className={"mn-split" + (detail ? " has-d" : "")}>
          <MnResults
            bucket={bucket.name}
            text={finding}
            view={find}
            sel={sel}
            onOpen={(key) => onNav(folder, key)}
            onGoTo={(key) => {
              setSearch("", false);
              onNav(dirOf(key), key);
            }}
            onDownload={(o) => void download(o)}
          />
          {detail}
        </div>
      ) : layout === "columns" ? (
        <MnColumns
          bucket={bucket.name}
          folder={folder}
          sel={sel}
          startsWith={startsWith}
          withDeleted={withDeleted}
          onNav={onNav}
          side={side}
        />
      ) : layout === "map" ? (
        <div className="mn-split has-d">
          <MnMap
            bucket={bucket}
            folder={folder}
            sel={sel}
            startsWith={startsWith}
            view={view}
            counts={counts}
            stat={stat}
            empty={empty}
            onNav={onNav}
            onOpenSettings={onOpenSettings}
          />
          {side}
        </div>
      ) : (
        <div className={"mn-split" + (detail ? " has-d" : "")}>
          <MnList
            bucket={bucket}
            folder={folder}
            sel={sel}
            view={view}
            counts={counts}
            picked={picked}
            dropping={dropping}
            empty={empty}
            onPicked={setPicked}
            onNav={onNav}
            onAsk={setAsk}
            onDownload={(o) => void download(o)}
          />
          {detail}
        </div>
      )}

      <div className="ckv-foot">
        <span>
          {t("minio.count.objects", { count: view.objects.length })}
          {view.hasMore ? "+" : ""}
          {view.folders.length
            ? " · " + t("minio.count.folders", { count: view.folders.length })
            : ""}{" "}
          {t("minio.foot.in")}{" "}
          <code>
            {bucket.name}/{folder}
          </code>
        </span>
        {stat ? (
          <>
            <span className="ckv-foot-sep">·</span>
            <span>
              {t("minio.foot.bucket", {
                objects: fmtNumber(stat.objects),
                size: fmtBytes(stat.size),
              })}
              {stat.hidden ? " · " + t("minio.foot.hidden", { size: fmtBytes(stat.hidden) }) : ""}
              {stat.done ? "" : " " + t("minio.counting")}
            </span>
          </>
        ) : null}
        {uploads.length ? (
          <button
            type="button"
            className="mn-foot-warn"
            onClick={() => onOpenSettings(bucket.name)}
            title={t("minio.foot.uploadsTitle")}
          >
            <Icon name="warning" size={12} />{" "}
            {t("minio.count.unfinished", { count: uploads.length })} · {fmtBytes(uploadBytes)}
          </button>
        ) : null}
        <div style={{ flex: 1 }} />
        <span className="ckv-foot-dim">{t("minio.foot.paging")}</span>
      </div>

      {ask?.kind === "upload" ? (
        <MnUpload
          bucket={bucket}
          folder={folder}
          dropped={ask.paths}
          onClose={close}
          onStarted={() => {
            close();
            onTransfers();
          }}
        />
      ) : null}
      {ask?.kind === "folder" ? (
        <MnNewFolder
          bucket={bucket.name}
          folder={folder}
          onClose={close}
          onDone={(full) => {
            close();
            touch(bucket.name);
            toast(t("minio.dir.done", { name: full }), "ok");
            onNav(full, null);
          }}
        />
      ) : null}
      {ask?.kind === "move" ? (
        <MnMove
          bucket={bucket.name}
          ask={ask}
          onClose={close}
          onDone={(key) => {
            const keep = ask.keep;
            close();
            touch(bucket.name);
            toast(t(keep ? "minio.move.duplicated" : "minio.move.renamed", { name: key }), "ok");
            onNav(dirOf(key), key);
          }}
        />
      ) : null}
      {ask?.kind === "delete" || ask?.kind === "deleteFolder" ? (
        <MnDelete
          bucket={bucket}
          ask={ask}
          onClose={close}
          onDone={(count, bad, why) => {
            const gone =
              ask.kind === "delete"
                ? ask.objects.some((o) => o.key === sel)
                : !!sel?.startsWith(ask.folder);
            // The open folder itself went: show the one it was in.
            const up =
              ask.kind === "deleteFolder" && folder.startsWith(ask.folder)
                ? dirOf(ask.folder)
                : folder;
            close();
            setPicked(new Set());
            if (up !== folder || gone) onNav(up, null);
            touch(bucket.name);
            if (bad) {
              toast(t("minio.del.someFailed", { done: count, failed: bad, why: why ?? "" }), "err");
            } else {
              toast(
                t("minio.del.done", { count }) +
                  (bucket.versioning === "on" ? " " + t("minio.del.doneKept") : ""),
                "ok",
              );
            }
          }}
        />
      ) : null}
      {ask?.kind === "version" ? (
        <MnVersionDelete
          bucket={bucket}
          version={ask.version}
          onClose={close}
          onDone={() => {
            toast(t(ask.version.marker ? "minio.vdel.markerDone" : "minio.vdel.done"), "ok");
            close();
            touch(bucket.name);
          }}
        />
      ) : null}
      {ask?.kind === "class" ? (
        <MnClass
          bucket={bucket}
          ask={ask}
          onClose={close}
          onDone={(name) => {
            close();
            touch(bucket.name);
            toast(t("minio.class.done", { name }), "ok");
          }}
        />
      ) : null}
      {ask?.kind === "restore" ? (
        <MnRestore
          bucket={bucket}
          ask={ask}
          onClose={close}
          onDone={() => {
            close();
            touch(bucket.name);
            toast(t("objstore.s3.restore.started"), "ok");
          }}
        />
      ) : null}
      {ask?.kind === "share" ? (
        <MnShare bucket={bucket} objectKey={ask.key} onClose={close} />
      ) : null}
    </div>
  );
}
