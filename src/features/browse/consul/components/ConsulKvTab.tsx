// Key-value: the home tab of a Consul workspace. A folder browser, and the
// full-size editor when a key is open.
//
// Consul KV is flat, and this view says so: a folder is the part of a key
// before a slash, derived from the key names. Opening a folder reads the
// values of the keys in it and nothing else.

import { useCallback, useEffect, useMemo, useState } from "react";

import { appErrorMessage } from "../../../../shared/api/error";
import { useT } from "../../../../shared/i18n/useT";
import { Btn } from "../../../../shared/ui/Btn";
import { Icon } from "../../../../shared/ui/Icon";
import { IconBtn } from "../../../../shared/ui/IconBtn";
import { useToast } from "../../../../shared/ui/toastContext";
import { useSettingsStore } from "../../../settings/state";
import { ColumnBrowser } from "../../shared/components/ColumnBrowser";
import { LayoutSwitch } from "../../shared/components/LayoutSwitch";
import { consulKvGet, consulKvSearch, type KvEntry, type SearchResult } from "../api";
import type { KvData } from "../hooks/useKvData";
import {
  dirOf,
  isSecret,
  KIND_ICON,
  KIND_LABEL,
  kvCount,
  kvList,
  kvNameMatches,
  leafOf,
  parentOf,
  valueKind,
} from "../kv";
import { CkvValue } from "./CkvBits";
import { CkvColumns, CkvFolderPanel } from "./CkvColumns";
import {
  CkvDelete,
  CkvExport,
  CkvImport,
  CkvMove,
  CkvNewFolder,
  CkvNewKey,
  type KvCtx,
} from "./CkvDialogs";
import { CkvEditor, type EditorAsk } from "./CkvEditor";

/** How many rows a folder or a search lists. Past this the footer says so. */
const ROW_CAP = 1000;
/** How long typing must pause before values are searched. */
const SEARCH_DELAY_MS = 300;

type Ask =
  | { kind: "new" }
  | { kind: "folder" }
  | { kind: "export" }
  | { kind: "import" }
  | { kind: "move"; key: string; copy: boolean }
  | { kind: "delete"; key: string; recurse: boolean; count: number; session: string | null };

/** The open key: read, missing, or failed. */
type Open =
  | { state: "loading" }
  | { state: "ready"; entry: KvEntry }
  | { state: "missing" }
  | { state: "error"; message: string };

export function ConsulKvTab({
  handleId,
  dc,
  dcName,
  baseUrl,
  kv,
  datacenters,
  path,
  sel,
  onNav,
  readOnlyReason,
  onOpenSessions,
  onDirty,
  newKeyNonce,
  reloadKey,
}: {
  handleId: string;
  /** The datacenter to send; undefined means the agent's own. */
  dc: string | undefined;
  dcName: string;
  baseUrl: string;
  kv: KvData;
  datacenters: readonly string[];
  /** The open folder ("" is the top). */
  path: string;
  /** The open key, or null. */
  sel: string | null;
  onNav: (path: string, key: string | null) => void;
  /** Why nothing can be written here, or null when it can. */
  readOnlyReason: string | null;
  onOpenSessions: () => void;
  onDirty: (dirty: boolean) => void;
  /** Bumped by the sidebar's + button: open New key. */
  newKeyNonce: number;
  /** Bumped when something outside this tab changed keys (the API console). */
  reloadKey: number;
}) {
  const t = useT();
  const toast = useToast();
  const [q, setQ] = useState("");
  const [ask, setAsk] = useState<Ask | null>(null);
  const [open, setOpen] = useState<Open>({ state: "loading" });
  const [found, setFound] = useState<SearchResult | null>(null);
  // With a key open the search field finds inside that key: how many matches
  // on from the first the caret is (Enter and Next step forward, Shift+Enter back).
  const [findStep, setFindStep] = useState(0);

  // Going to another folder (from the tree or the breadcrumb) is a request to
  // see that folder, so a search left in the field is dropped. Going back from
  // a key to its own folder keeps it, and returns to the results.
  const [shownPath, setShownPath] = useState(path);
  if (path !== shownPath) {
    setShownPath(path);
    if (!sel) setQ("");
  }

  const keys = useMemo(() => kv.keys ?? [], [kv.keys]);
  const ctx: KvCtx = useMemo(() => ({ handleId, dc, dcName, keys }), [handleId, dc, dcName, keys]);
  const canWrite = readOnlyReason === null;
  const total = kvCount(keys);
  // The search field does one of two things. On a folder it searches every key
  // and value in the datacenter and lists the results. With a key open it
  // finds inside that key, and the editor stays where it is.
  const searching = !!q.trim() && !sel;
  const layout = useSettingsStore((s) => s.settings.kvLayout);
  const setSetting = useSettingsStore((s) => s.setSetting);
  // Search results are always a list, and so is a failed or unfinished read.
  const columns = layout === "columns" && !searching && !kv.error && kv.keys !== null;

  // -- the open key ----------------------------------------------------------
  const [openNonce, setOpenNonce] = useState(0);
  useEffect(() => {
    if (!sel) return;
    let live = true;
    setOpen((prev) =>
      prev.state === "ready" && prev.entry.key === sel ? prev : { state: "loading" },
    );
    consulKvGet(handleId, dc, sel)
      .then((entry) => {
        if (live) setOpen(entry ? { state: "ready", entry } : { state: "missing" });
      })
      .catch((e: unknown) => {
        if (live) setOpen({ state: "error", message: appErrorMessage(e, t("consul.kv.err.read")) });
      });
    return () => {
      live = false;
    };
  }, [sel, handleId, dc, openNonce, reloadKey, t]);

  /** After anything was written: read the names and the open key again. */
  const afterWrite = useCallback(
    (message?: string) => {
      void kv.refresh();
      setOpenNonce((n) => n + 1);
      if (message) toast(message, "ok");
    },
    [kv, toast],
  );

  // -- the folder ------------------------------------------------------------
  const list = useMemo(() => kvList(keys, path), [keys, path]);
  const shownLeaves = list.leaves.slice(0, ROW_CAP);
  useEffect(() => {
    if (!sel && !searching && !columns) kv.ensureValues(shownLeaves);
    // `shownLeaves` is derived from `list`; `kv.values` changing must not re-ask.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [list, sel, searching, columns, kv.ensureValues]);

  // -- search ----------------------------------------------------------------
  // Names are matched here, from the list already in memory. Values are
  // matched by the backend, which reads the datacenter once per search.
  const nameHits = useMemo(() => kvNameMatches(keys, q), [keys, q]);
  useEffect(() => {
    const text = q.trim();
    // Not while a key is open: the text is then looked for in that key only.
    if (!text || sel) {
      setFound(null);
      return;
    }
    let live = true;
    const timer = window.setTimeout(() => {
      consulKvSearch(handleId, dc, text)
        .then((r) => {
          if (live) setFound(r);
        })
        .catch(() => {
          if (live) setFound({ entries: [], capped: false });
        });
    }, SEARCH_DELAY_MS);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [q, sel, handleId, dc, reloadKey]);
  const valueHits = useMemo(() => new Map((found?.entries ?? []).map((e) => [e.key, e])), [found]);
  const hits = useMemo(
    () => [...new Set([...nameHits, ...valueHits.keys()])].sort((a, b) => a.localeCompare(b)),
    [nameHits, valueHits],
  );
  const shownHits = hits.slice(0, ROW_CAP);
  useEffect(() => {
    if (searching) kv.ensureValues(shownHits.filter((k) => !valueHits.has(k)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hits, searching, kv.ensureValues]);

  // The sidebar's + button.
  useEffect(() => {
    if (newKeyNonce > 0 && canWrite) setAsk({ kind: "new" });
    // Only a new press opens the dialog.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [newKeyNonce]);

  const entryOf = (key: string) => valueHits.get(key) ?? kv.values.get(key);
  const copy = async (text: string, what: "key" | "folder") => {
    try {
      await navigator.clipboard.writeText(text);
      toast(t(`consul.kv.copied.${what}`), "ok");
    } catch {
      toast(t("consul.kv.err.clipboard"), "err");
    }
  };

  const editing = !!sel && !searching;
  const crumbs = path.split("/").filter(Boolean);
  const editorAsk = (a: EditorAsk) =>
    setAsk(
      a.kind === "move"
        ? a
        : { kind: "delete", key: a.key, recurse: false, count: 1, session: a.session },
    );

  const row = (key: string, full: boolean) => {
    const entry = entryOf(key);
    const secret = isSecret(key);
    const lock = !!entry && (!!entry.session || entry.lockIndex > 0);
    const kind = entry && !entry.binary ? valueKind(entry.value) : "text";
    return (
      <div key={key} className={"ckv-row" + (sel === key ? " sel" : "")} role="row">
        <span className="ckv-ic" role="cell">
          <Icon
            name={lock ? "lock" : secret ? "key" : KIND_ICON[kind]}
            size={14}
            style={lock ? { color: "var(--warn)" } : undefined}
          />
        </span>
        <span role="cell" style={{ display: "contents" }}>
          <button
            className="ckv-open ckv-name"
            onClick={() => {
              // From a search result the text stays in the field: the editor
              // opens on its first match, and Back returns to the results.
              setFindStep(0);
              // A result found by its name only has nothing to find inside it.
              if (full && !valueHits.has(key)) setQ("");
              onNav(full ? dirOf(key) : path, key);
            }}
            title={key}
          >
            {full ? <i>{dirOf(key)}</i> : null}
            {leafOf(key)}
          </button>
        </span>
        <span className="ckv-cell-v" role="cell">
          <CkvValue keyName={key} entry={entry} find={full ? q : undefined} />
        </span>
        <span className="ckv-cell-k" role="cell">
          {secret
            ? t("consul.kv.kind.secret")
            : lock
              ? t("consul.kv.kind.lock")
              : entry?.binary
                ? t("consul.kv.kind.binary")
                : entry
                  ? t(KIND_LABEL[kind])
                  : ""}
        </span>
        <span className="ckv-cell-m" role="cell">
          {entry ? entry.modifyIndex : ""}
        </span>
        <span className="ckv-acts" role="cell">
          <button
            onClick={() => void copy(key, "key")}
            title={t("consul.kv.list.copyKey")}
            aria-label={t("consul.kv.list.copyKeyOf", { key })}
          >
            <Icon name="content_copy" size={13} />
          </button>
          {canWrite ? (
            <button
              className="del"
              onClick={() =>
                setAsk({
                  kind: "delete",
                  key,
                  recurse: false,
                  count: 1,
                  session: lock ? "" : null,
                })
              }
              title={t("consul.kv.list.deleteKey")}
              aria-label={t("consul.kv.list.deleteKeyOf", { key })}
            >
              <Icon name="delete" size={13} />
            </button>
          ) : null}
        </span>
      </div>
    );
  };

  const under = list.leaves.length + list.dirs.reduce((n, d) => n + d.keys, 0);
  const hidden = searching
    ? hits.length - shownHits.length
    : list.leaves.length - shownLeaves.length;

  const openKey = !sel ? (
    <CkvFolderPanel
      path={path}
      top={dcName}
      keys={under}
      canWrite={canWrite}
      onNew={() => setAsk({ kind: "new" })}
      onDelete={() =>
        setAsk({ kind: "delete", key: path, recurse: true, count: under, session: null })
      }
    />
  ) : open.state === "ready" && open.entry.key === sel ? (
    <CkvEditor
      key={sel}
      ctx={ctx}
      entry={open.entry}
      find={q}
      findStep={findStep}
      onFindStep={(by) => setFindStep((n) => n + by)}
      onFindEverywhere={() => onNav(path, null)}
      datacenters={datacenters}
      baseUrl={baseUrl}
      readOnlyReason={readOnlyReason}
      onChanged={() => void kv.refresh()}
      onGone={() => afterWrite()}
      onDirty={onDirty}
      onClose={() => onNav(path, null)}
      onAsk={editorAsk}
      onOpenSessions={onOpenSessions}
    />
  ) : open.state === "missing" ? (
    <div className="ckv-empty">
      <Icon name="key_off" size={26} />
      <b>{t("consul.kv.open.missing")}</b>
      <span>{t("consul.kv.open.missingHint", { key: sel })}</span>
      <Btn variant="tonal" onClick={() => onNav(path, null)}>
        {t("consul.kv.open.backToFolder")}
      </Btn>
    </div>
  ) : open.state === "error" ? (
    <div className="ckv-empty">
      <Icon name="error" size={26} style={{ color: "var(--danger)" }} />
      <b>{t("consul.kv.open.failed")}</b>
      <span>{open.message}</span>
      <Btn variant="tonal" onClick={() => setOpenNonce((n) => n + 1)}>
        {t("consul.kv.retry")}
      </Btn>
    </div>
  ) : (
    <div className="ckv-empty">
      <span>{t("consul.kv.loading")}</span>
    </div>
  );

  return (
    <div className="cs-pane ckv" data-screen-label={"Consul key-value: " + dcName}>
      <div className="ckv-bar">
        <nav className="ckv-crumbs" aria-label={t("consul.kv.bar.folder")}>
          <button
            className={!path ? "cur" : ""}
            onClick={() => onNav("", null)}
            title={t("consul.kv.bar.top")}
          >
            <Icon name="key" size={14} /> {dcName}
          </button>
          {crumbs.map((c, i) => (
            <span key={i} style={{ display: "contents" }}>
              <Icon name="chevron_right" size={14} />
              <button
                className={i === crumbs.length - 1 && (!editing || columns) ? "cur" : ""}
                onClick={() => onNav(crumbs.slice(0, i + 1).join("/") + "/", null)}
              >
                {c}
              </button>
            </span>
          ))}
          {/* In columns the open key is named beside this already. */}
          {editing && sel && !columns ? (
            <>
              <Icon name="chevron_right" size={14} />
              <span className="ckv-crumb-key">{leafOf(sel)}</span>
            </>
          ) : null}
          {path && !editing ? (
            <button
              className="ckv-crumb-copy"
              onClick={() => void copy(path, "folder")}
              title={t("consul.kv.bar.copyPath")}
              aria-label={t("consul.kv.bar.copyPath")}
            >
              <Icon name="content_copy" size={12} />
            </button>
          ) : null}
        </nav>
        <label className="cs-search ckv-search">
          <Icon name="search" size={14} style={{ color: "var(--text-dim)" }} />
          <input
            placeholder={
              sel
                ? t("consul.kv.bar.findIn", { key: leafOf(sel) })
                : t("consul.kv.bar.search", { count: total })
            }
            aria-label={
              sel ? t("consul.kv.bar.findIn", { key: leafOf(sel) }) : t("consul.kv.bar.searchLabel")
            }
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              setFindStep(0);
            }}
            onKeyDown={(e) => {
              // In a key, Enter goes to the next match and Shift+Enter back.
              if (e.key === "Enter" && sel) {
                e.preventDefault();
                setFindStep((n) => n + (e.shiftKey ? -1 : 1));
              }
            }}
            spellCheck={false}
          />
          {q ? (
            <IconBtn
              icon="close"
              title={t("consul.kv.bar.clearSearch")}
              onClick={() => setQ("")}
              size={14}
            />
          ) : null}
        </label>
        <div className="ckv-bar-tools">
          <LayoutSwitch
            label={t("consul.kv.layout")}
            value={layout}
            onChange={(v) => setSetting("kvLayout", v)}
            options={[
              {
                value: "list",
                label: t("consul.kv.layout.list"),
                icon: "view_list",
                title: t("consul.kv.layout.listHint"),
              },
              {
                value: "columns",
                label: t("consul.kv.layout.columns"),
                icon: "view_column",
                title: t("consul.kv.layout.columnsHint"),
              },
            ]}
          />
          <IconBtn
            icon="upload"
            size={17}
            title={canWrite ? t("consul.kv.bar.import") : t("consul.kv.ro.short")}
            disabled={!canWrite}
            onClick={() => setAsk({ kind: "import" })}
          />
          <IconBtn
            icon="download"
            size={17}
            title={path ? t("consul.kv.bar.exportFolder", { path }) : t("consul.kv.bar.exportAll")}
            onClick={() => setAsk({ kind: "export" })}
          />
          <IconBtn
            icon="create_new_folder"
            size={17}
            title={canWrite ? t("consul.kv.bar.newFolder") : t("consul.kv.ro.short")}
            disabled={!canWrite}
            onClick={() => setAsk({ kind: "folder" })}
          />
          <Btn
            variant="filled"
            icon="add"
            disabled={!canWrite}
            title={canWrite ? undefined : t("consul.kv.ro.short")}
            onClick={() => setAsk({ kind: "new" })}
          >
            {t("consul.kv.bar.newKey")}
          </Btn>
        </div>
      </div>

      {readOnlyReason !== null && !editing ? (
        <div className="ckv-readonly" role="status">
          <Icon name="edit_off" size={15} />
          <span>{readOnlyReason}</span>
        </div>
      ) : null}

      {editing || columns ? (
        // The open key is in the same place in both layouts, so switching
        // between them keeps an unsaved edit.
        <ColumnBrowser
          at={(columns ? "columns " : "list ") + path + " " + (sel ?? "")}
          columns={
            columns ? (
              <CkvColumns
                keys={keys}
                values={kv.values}
                path={path}
                sel={sel}
                top={dcName}
                onNav={onNav}
              />
            ) : null
          }
          side={openKey}
        />
      ) : (
        <div className="ckv-split">
          <div
            className="ckv-list"
            role="table"
            aria-label={
              searching
                ? t("consul.kv.list.results")
                : t("consul.kv.list.keysIn", { folder: path || dcName })
            }
          >
            <div className="ckv-row ckv-head" role="row">
              <span role="columnheader" />
              <span role="columnheader">
                {t(searching ? "consul.kv.col.key" : "consul.kv.col.name")}
              </span>
              <span role="columnheader">{t("consul.kv.col.value")}</span>
              <span role="columnheader">{t("consul.kv.col.kind")}</span>
              <span role="columnheader" title={t("consul.kv.col.indexTitle")}>
                {t("consul.kv.col.index")}
              </span>
              <span role="columnheader" />
            </div>
            {kv.error ? (
              <div className="ckv-empty">
                <Icon name="error" size={26} style={{ color: "var(--danger)" }} />
                <b>{t("consul.kv.list.failed")}</b>
                <span>{kv.error}</span>
                <Btn variant="tonal" onClick={() => void kv.refresh()}>
                  {t("consul.kv.retry")}
                </Btn>
              </div>
            ) : kv.keys === null ? (
              <div className="ckv-empty">
                <span>{t("consul.kv.loading")}</span>
              </div>
            ) : searching ? (
              shownHits.length ? (
                shownHits.map((k) => row(k, true))
              ) : found === null ? (
                <div className="ckv-empty">
                  <span>{t("consul.kv.list.searching")}</span>
                </div>
              ) : (
                <div className="ckv-empty">
                  <Icon name="search_off" size={26} />
                  <b>{t("consul.kv.list.noMatch", { text: q.trim() })}</b>
                  <span>{t("consul.kv.list.noMatchHint")}</span>
                </div>
              )
            ) : (
              <>
                {path ? (
                  <div className="ckv-row ckv-up" role="row">
                    <span className="ckv-ic" role="cell">
                      <Icon name="arrow_upward" size={14} />
                    </span>
                    <span role="cell" style={{ display: "contents" }}>
                      <button
                        className="ckv-open ckv-name"
                        onClick={() => onNav(parentOf(path), null)}
                      >
                        {t("consul.kv.list.upTo", { folder: parentOf(path) || dcName })}
                      </button>
                    </span>
                    <span role="cell" />
                    <span role="cell" />
                    <span role="cell" />
                    <span role="cell" />
                  </div>
                ) : null}
                {list.dirs.map((d) => (
                  <div key={d.path} className="ckv-row ckv-dirrow" role="row">
                    <span className="ckv-ic" role="cell">
                      <Icon name="folder" size={15} style={{ color: "var(--accent)" }} />
                    </span>
                    <span role="cell" style={{ display: "contents" }}>
                      <button
                        className="ckv-open ckv-name"
                        onClick={() => onNav(d.path, null)}
                        title={t("consul.kv.list.openFolder", { path: d.path })}
                      >
                        {d.name}
                        <i>/</i>
                      </button>
                    </span>
                    <span className="ckv-cell-v" role="cell">
                      <span className="ckv-val dir">
                        {t("consul.kv.count.keys", { count: d.keys })}
                      </span>
                    </span>
                    <span className="ckv-cell-k" role="cell">
                      {t("consul.kv.kind.folder")}
                    </span>
                    <span className="ckv-cell-m" role="cell" />
                    <span className="ckv-acts" role="cell">
                      <button
                        onClick={() => void copy(d.path, "folder")}
                        title={t("consul.kv.list.copyFolder")}
                        aria-label={t("consul.kv.list.copyFolderOf", { path: d.path })}
                      >
                        <Icon name="content_copy" size={13} />
                      </button>
                      {canWrite ? (
                        <button
                          className="del"
                          onClick={() =>
                            setAsk({
                              kind: "delete",
                              key: d.path,
                              recurse: true,
                              count: d.keys,
                              session: null,
                            })
                          }
                          title={t("consul.kv.list.deleteFolder")}
                          aria-label={t("consul.kv.list.deleteFolderOf", { path: d.path })}
                        >
                          <Icon name="delete" size={13} />
                        </button>
                      ) : null}
                    </span>
                  </div>
                ))}
                {shownLeaves.map((k) => row(k, false))}
                {!list.dirs.length && !list.leaves.length ? (
                  <div className="ckv-empty">
                    <Icon name={total ? "folder_open" : "key"} size={26} />
                    <b>
                      {total
                        ? t("consul.kv.list.emptyFolder")
                        : t("consul.kv.list.emptyStore", { dc: dcName })}
                    </b>
                    <span>
                      {t(
                        total ? "consul.kv.list.emptyFolderHint" : "consul.kv.list.emptyStoreHint",
                      )}
                    </span>
                    {canWrite ? (
                      <Btn variant="filled" icon="add" onClick={() => setAsk({ kind: "new" })}>
                        {t("consul.kv.bar.newKey")}
                      </Btn>
                    ) : null}
                  </div>
                ) : null}
              </>
            )}
            {hidden > 0 ? (
              <div className="ckv-more">{t("consul.kv.list.more", { count: hidden })}</div>
            ) : null}
          </div>
        </div>
      )}

      {editing ? null : (
        <div className="ckv-foot">
          {searching ? (
            <span>
              {t("consul.kv.foot.matches", { count: hits.length, dc: dcName })}
              {found?.capped ? " · " + t("consul.kv.foot.capped") : ""}
            </span>
          ) : (
            <span>
              {t("consul.kv.count.keys", { count: list.leaves.length })}
              {list.dirs.length
                ? " · " + t("consul.kv.count.folders", { count: list.dirs.length })
                : ""}{" "}
              {t("consul.kv.foot.in")} <code>{path || "/"}</code>
            </span>
          )}
          <span className="ckv-foot-sep">·</span>
          <span>{t("consul.kv.foot.total", { count: total, dc: dcName })}</span>
          <div style={{ flex: 1 }} />
          <span className="ckv-foot-dim">{t("consul.kv.foot.reminder")}</span>
        </div>
      )}

      {ask?.kind === "new" ? (
        <CkvNewKey
          ctx={ctx}
          path={path}
          onClose={() => setAsk(null)}
          onCreated={(k) => {
            setAsk(null);
            setQ("");
            afterWrite(t("consul.kv.done.created", { key: k }));
            onNav(dirOf(k), k);
          }}
          onExists={(k) => {
            setAsk(null);
            setQ("");
            toast(t("consul.kv.done.existsAlready"), "err");
            afterWrite();
            onNav(dirOf(k), k);
          }}
        />
      ) : null}
      {ask?.kind === "folder" ? (
        <CkvNewFolder
          ctx={ctx}
          path={path}
          onClose={() => setAsk(null)}
          onCreated={(folder) => {
            setAsk(null);
            afterWrite(t("consul.kv.done.folder", { folder }));
            onNav(folder, null);
          }}
        />
      ) : null}
      {ask?.kind === "move" ? (
        <CkvMove
          ctx={ctx}
          from={ask.key}
          copy={ask.copy}
          onClose={() => setAsk(null)}
          onDone={(to) => {
            const copied = ask.copy;
            setAsk(null);
            afterWrite(
              t(copied ? "consul.kv.done.duplicated" : "consul.kv.done.renamed", { key: to }),
            );
            onNav(dirOf(to), to);
          }}
        />
      ) : null}
      {ask?.kind === "delete" ? (
        <CkvDelete
          ctx={ctx}
          target={ask.key}
          recurse={ask.recurse}
          count={ask.count}
          lockHolder={ask.session}
          onClose={() => setAsk(null)}
          onDone={(deleted) => {
            const gone = ask;
            setAsk(null);
            if (sel && (gone.recurse ? sel.startsWith(gone.key) : sel === gone.key)) {
              onNav(path, null);
            }
            // A folder that was open is gone too: step up out of it.
            if (gone.recurse && path.startsWith(gone.key)) onNav(parentOf(gone.key), null);
            afterWrite(t("consul.kv.done.deleted", { count: deleted }));
          }}
        />
      ) : null}
      {ask?.kind === "export" ? (
        <CkvExport ctx={ctx} path={path} onClose={() => setAsk(null)} />
      ) : null}
      {ask?.kind === "import" ? (
        <CkvImport
          ctx={ctx}
          path={path}
          onClose={() => setAsk(null)}
          onDone={(written) => {
            setAsk(null);
            afterWrite(t("consul.kv.done.imported", { count: written }));
          }}
        />
      ) : null}
    </div>
  );
}
