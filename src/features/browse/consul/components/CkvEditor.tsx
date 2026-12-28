// The open key: a full-size code editor, with the things Consul KV lacks by
// itself around it — a review of what will change, a safe write
// (check-and-set), the earlier values ByteTable kept, and compare.
//
// The editor remembers the key's ModifyIndex when editing starts. With
// check-and-set on (the default) the write sends `?cas=<index>`, and Consul
// refuses it if someone else wrote the key meanwhile. While an edit is
// unsaved the key is also re-read every few seconds, so a conflict shows up
// before Write is pressed, not only after.

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";

import { appErrorMessage } from "../../../../shared/api/error";
import { useT } from "../../../../shared/i18n/useT";
import { Btn } from "../../../../shared/ui/Btn";
import { Icon } from "../../../../shared/ui/Icon";
import { LineDiff } from "../../../../shared/ui/LineDiff";
import { IconBtn } from "../../../../shared/ui/IconBtn";
import { Select } from "../../../../shared/ui/Select";
import { useToast } from "../../../../shared/ui/toastContext";
import type { ConsulEarlier } from "../../../change_history/api";
import { useHistoryStore } from "../../../change_history/state";
import { consulKvGet, consulSessions, type KvEntry, type SessionInfo } from "../api";
import {
  bytes,
  dirOf,
  fmtBytes,
  isSecret,
  KIND_LABEL,
  KV_LIMIT,
  leafOf,
  matchStarts,
  oneLine,
  sameKind,
  shellQuote,
  valueKind,
} from "../kv";
import {
  checkJson,
  foldRanges,
  kvLang,
  LANG_LABEL,
  LANGS,
  sortJsonKeys,
  type KvLang,
} from "../kvText";
import { kvEarlier, kvPut } from "../kvWrites";
import { CkvCode, type CkvCodeHandle } from "./CkvCode";
import { CkvCompare } from "./CkvCompare";
import type { KvCtx } from "./CkvDialogs";
import { jsonToYaml, yamlToJson } from "../kvConvert";

/** How often an unsaved edit re-reads its key, to notice another writer. */
const RECHECK_MS = 8000;
/** How many removed and added lines "What will change" lists before "N more". */
const REVIEW_LINES = 14;
/** How many earlier values the side column lists. */

/** What the editor asks its parent to open a dialog for. */
export type EditorAsk =
  | { kind: "move"; key: string; copy: boolean }
  | { kind: "delete"; key: string; session: string | null };

type LangPick = "auto" | KvLang;

export function CkvEditor({
  ctx,
  entry,
  find,
  findStep,
  onFindStep,
  onFindEverywhere,
  datacenters,
  baseUrl,
  readOnlyReason,
  onChanged,
  onGone,
  onDirty,
  onClose,
  onAsk,
  onOpenSessions,
}: {
  ctx: KvCtx;
  /** The key as it was last read. */
  entry: KvEntry;
  /** The text in the search field: the editor finds it in this value. */
  find: string;
  /** How many matches on from the first to show. May be negative or past the end. */
  findStep: number;
  onFindStep: (by: number) => void;
  /** Search every key for the text instead: leave the key for the results. */
  onFindEverywhere: () => void;
  datacenters: readonly string[];
  /** `http://host:8500`, for "Copy as curl". */
  baseUrl: string;
  /** Why the key cannot be written, or null when it can. */
  readOnlyReason: string | null;
  /** The key was written: read the key list and the change log again. */
  onChanged: () => void;
  /** A reload found the key deleted, with no edit to keep. */
  onGone: () => void;
  /** Whether there is an edit that has not been written. */
  onDirty: (dirty: boolean) => void;
  onClose: () => void;
  onAsk: (ask: EditorAsk) => void;
  onOpenSessions: () => void;
}) {
  const t = useT();
  const toast = useToast();
  const code = useRef<CkvCodeHandle | null>(null);
  // The key as Consul holds it now: the entry it was opened with, replaced by
  // every write and re-read. `null` once someone else deleted it.
  const [cur, setCur] = useState<KvEntry | null>(entry);
  const [draft, setDraft] = useState<string | null>(null);
  // The index this edit started from.
  const [base, setBase] = useState(entry.modifyIndex);
  const [cas, setCas] = useState(true);
  // A secret, revealed.
  const [shown, setShown] = useState(false);
  const [menu, setMenu] = useState(false);
  const [langPick, setLangPick] = useState<LangPick>("auto");
  const [folded, setFolded] = useState(0);
  const [comparing, setComparing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [holder, setHolder] = useState<SessionInfo | null>(null);

  // A fresh read from the parent (after an undo, a console write, a refresh).
  useEffect(() => {
    setCur(entry);
  }, [entry]);

  const key = entry.key;
  const live = cur ?? entry;
  const secret = isSecret(key);
  const stored = cur?.value ?? "";
  const value = draft ?? stored;
  const dirty = draft !== null && draft !== stored;
  // With no edit in progress the base follows the key.
  useEffect(() => {
    if (draft === null && cur) setBase(cur.modifyIndex);
  }, [draft, cur]);
  // Also in a ref, so a reload that lands late sees an edit begun meanwhile.
  const dirtyNow = useRef(dirty);
  useEffect(() => {
    dirtyNow.current = dirty;
    onDirty(dirty);
  }, [dirty, onDirty]);
  useEffect(() => () => onDirty(false), [onDirty]);

  const gone = cur === null;
  // Someone else wrote (or deleted) the key since this edit started.
  const stale = dirty && (gone ? base !== 0 : cur.modifyIndex !== base);
  const kind = valueKind(stored);
  const nowKind = valueKind(value);
  const lang: KvLang = langPick === "auto" ? kvLang(value) : langPick;
  const size = bytes(value);
  const tooBig = size > KV_LIMIT;
  const check = useMemo(
    () => (lang === "json" ? checkJson(value) : ({ ok: true, value: undefined } as const)),
    [lang, value],
  );
  const kindLost = dirty && check.ok && !sameKind(kind, nowKind);
  const lineCount = value.split("\n").length;
  const canRead = !live.binary && (!secret || shown);
  const canEdit = canRead && readOnlyReason === null;
  const isBool = canEdit && kind === "bool" && nowKind === "bool";
  const canFold = canRead && foldRanges(value.split("\n"), lang).size > 0;
  // The values ByteTable replaced for this key, from the change history, for
  // Compare's "an earlier value" side. Read again whenever that history
  // changes (a write here, an undo in its tab).
  const historyVersion = useHistoryStore((st) => st.version);
  const [history, setHistory] = useState<ConsulEarlier[]>([]);
  useEffect(() => {
    // A secret's values are never kept, so there is nothing to ask for.
    if (secret) return;
    let alive = true;
    kvEarlier(ctx.handleId, ctx.dcName, key)
      .then((list) => {
        if (alive) setHistory(list);
      })
      .catch(() => {
        // The history is a convenience; the editor works without it.
      });
    return () => {
      alive = false;
    };
  }, [ctx.handleId, ctx.dcName, key, secret, historyVersion]);
  // The right column is for an edit in progress: what will change, and the
  // check-and-set choice. With nothing to save it is gone and the value has
  // the whole width. Earlier values are in Compare and in Change history.
  const hasSide = dirty;
  const findStarts = useMemo(
    () => (canRead && find ? matchStarts(value, find) : []),
    [canRead, find, value],
  );
  // Stepping wraps both ways.
  const findIndex = findStarts.length
    ? ((findStep % findStarts.length) + findStarts.length) % findStarts.length
    : 0;
  const findPos = findStarts[findIndex];
  const findLen = find.trim().length;

  // Who holds the key, when it is a lock.
  const sessionId = live.session;
  useEffect(() => {
    if (!sessionId) {
      setHolder(null);
      return;
    }
    let alive = true;
    consulSessions(ctx.handleId, ctx.dc)
      .then((list) => {
        if (alive) setHolder(list.find((s) => s.id === sessionId) ?? null);
      })
      .catch(() => {
        // The token may not read sessions: the lock is still shown, unnamed.
      });
    return () => {
      alive = false;
    };
  }, [sessionId, ctx.handleId, ctx.dc]);

  // Re-read the key while an edit is unsaved, so another writer is noticed.
  useEffect(() => {
    if (!dirty || busy) return;
    const timer = window.setInterval(() => {
      consulKvGet(ctx.handleId, ctx.dc, key)
        .then(setCur)
        .catch(() => {
          // A failed re-read changes nothing: the write itself is still checked.
        });
    }, RECHECK_MS);
    return () => window.clearInterval(timer);
  }, [dirty, busy, ctx.handleId, ctx.dc, key]);

  const edit = (next: string) => {
    if (draft === null && cur) setBase(cur.modifyIndex);
    setDraft(next);
  };

  const save = useCallback(async () => {
    if (draft === null) return;
    setBusy(true);
    try {
      const outcome = await kvPut(ctx, key, draft, cas ? base : undefined);
      setCur(outcome.entry);
      // Refused: the notice above the editor explains, with the other value.
      if (!outcome.written || !outcome.entry) return;
      setDraft(null);
      setBase(outcome.entry.modifyIndex);
      onChanged();
      toast(t("consul.kv.ed.wrote", { key: leafOf(key), index: outcome.entry.modifyIndex }), "ok");
    } catch (e) {
      toast(appErrorMessage(e, t("consul.kv.err.write")), "err");
    } finally {
      setBusy(false);
    }
  }, [draft, ctx, key, cas, base, onChanged, toast, t]);

  /** Read the key again now. An unsaved edit is kept: if the key changed
   *  underneath it, the conflict notice offers the choice. */
  const reload = async () => {
    setReloading(true);
    try {
      const next = await consulKvGet(ctx.handleId, ctx.dc, key);
      if (!next && !dirtyNow.current) {
        onGone();
        return;
      }
      setCur(next);
      // The lists show this key's value too.
      if (next?.modifyIndex !== cur?.modifyIndex) onChanged();
      if (next) {
        toast(t("consul.kv.ed.reloaded", { key: leafOf(key), index: next.modifyIndex }), "ok");
      }
    } catch (e) {
      toast(appErrorMessage(e, t("consul.kv.err.read")), "err");
    } finally {
      setReloading(false);
    }
  };

  // Not during a reload: its older answer could land after the write's.
  const canSave = canEdit && dirty && !stale && !tooBig && !busy && !reloading;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        // Never let the webview's own Save dialog open over the editor.
        e.preventDefault();
        if (canSave) void save();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [canSave, save]);

  // Close the ⋮ menu on a click elsewhere, or Escape. Opening it puts the
  // focus on its first item, so it can be worked by keyboard.
  const menuWrap = useRef<HTMLSpanElement | null>(null);
  useEffect(() => {
    if (!menu) return;
    menuWrap.current?.querySelector<HTMLElement>("[role='menuitem']")?.focus();
    const onDown = (e: MouseEvent) => {
      if (!menuWrap.current?.contains(e.target as Node)) setMenu(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenu(false);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [menu]);

  /** Replace the text with a reshaped copy of the JSON. One undo step. */
  const reshape = (fn: (parsed: unknown) => string) => {
    if (!check.ok || lang !== "json") return;
    code.current?.unfoldAll();
    edit(fn(check.value));
  };
  /** Rewrite the text in the other format. Only the editor changes: the
   *  result is reviewed and saved like any edit. The picker goes back to Auto
   *  so it follows the new format. */
  const convert = async (to: "yaml" | "json") => {
    const r = to === "yaml" ? await jsonToYaml(value) : await yamlToJson(value);
    const format = to === "yaml" ? "JSON" : "YAML";
    if (!r.ok) {
      toast(t(`consul.kv.convert.fail.${r.reason}`, { format, detail: r.detail ?? "" }), "err");
      return;
    }
    code.current?.unfoldAll();
    edit(r.text);
    setLangPick("auto");
    const lost = r.notes.map((n) => t(`consul.kv.convert.lost.${n}`)).join(" ");
    toast(
      t(to === "yaml" ? "consul.kv.convert.toYamlDone" : "consul.kv.convert.toJsonDone") +
        (lost ? " " + lost : ""),
      "ok",
    );
  };
  const act = (fn: () => void) => () => {
    setMenu(false);
    fn();
  };
  const copy = async (text: string, what: "key" | "value" | "curl" | "cli") => {
    try {
      await navigator.clipboard.writeText(text);
      toast(t(`consul.kv.copied.${what}`), "ok");
    } catch {
      toast(t("consul.kv.err.clipboard"), "err");
    }
  };

  const dcQuery = ctx.dc ? "dc=" + ctx.dc : "";
  const request = dirty
    ? "PUT /v1/kv/" + key + query(cas ? "cas=" + base : "", dcQuery)
    : "GET /v1/kv/" + key + query(dcQuery);
  // Beside the columns there is room for the key's own name only.
  const shortRequest = dirOf(key) ? request.replace("/v1/kv/" + dirOf(key), "…/") : request;
  const isLock = !!live.session || live.lockIndex > 0;

  return (
    <section className="ckv-edv" aria-label={t("consul.kv.ed.label", { key })}>
      <div className="ckv-edv-h">
        <button
          className="ckv-back"
          onClick={onClose}
          title={t("consul.kv.ed.backTo", { folder: dirOf(key) || ctx.dcName })}
          aria-label={t("consul.kv.ed.back")}
        >
          <Icon name="arrow_back" size={17} />
        </button>
        <div className="ckv-ed-t">
          <h3>
            <span className="ckv-ed-name">{leafOf(key)}</span>
            <span className={"cs-kv-kind k-" + nowKind}>
              {secret
                ? t("consul.kv.kind.secret")
                : live.binary
                  ? t("consul.kv.kind.binary")
                  : t(KIND_LABEL[nowKind])}
            </span>
            {dirty ? <span className="ckv-dot" title={t("consul.kv.ed.notWritten")} /> : null}
          </h3>
          <div className="ckv-facts">
            {canRead ? <span>{t("consul.kv.ed.lines", { count: lineCount })}</span> : null}
            <span title={t("consul.kv.ed.sizeTitle")} className={tooBig ? "bad" : ""}>
              {fmtBytes(canRead ? size : live.size)}
            </span>
            <span
              title={t("consul.kv.ed.indexTitle", {
                create: live.createIndex,
                modify: live.modifyIndex,
              })}
            >
              {t("consul.kv.ed.index", { index: live.modifyIndex })}
            </span>
            {live.flags ? <span>{t("consul.kv.ed.flags", { flags: live.flags })}</span> : null}
          </div>
        </div>
        {canRead ? (
          // No visible label: the picker's own value ("Auto · JSON") says what it
          // is, and its tooltip and accessible name say it only changes the view.
          <label className="ckv-lang" title={t("consul.kv.ed.shownAsTitle")}>
            <Select<LangPick>
              value={langPick}
              mono={false}
              aria-label={t("consul.kv.ed.shownAs")}
              options={[
                {
                  value: "auto",
                  label: t("consul.kv.ed.auto", { lang: t(LANG_LABEL[kvLang(value)]) }),
                },
                ...LANGS.map((l) => ({ value: l, label: t(LANG_LABEL[l]) })),
              ]}
              onChange={setLangPick}
            />
          </label>
        ) : null}
        {canFold && !comparing ? (
          <span className="ckv-foldbtns">
            <IconBtn
              icon="unfold_less"
              size={17}
              title={t("consul.kv.ed.foldAll")}
              onClick={() => code.current?.foldAll()}
            />
            <IconBtn
              icon="unfold_more"
              size={17}
              title={t("consul.kv.ed.unfoldAll")}
              onClick={() => code.current?.unfoldAll()}
            />
          </span>
        ) : null}
        {canEdit && lang === "json" && !comparing ? (
          // Icon only, with the SQL tab's format icon; the tooltip names it.
          <IconBtn
            className="ckv-format"
            icon="auto_fix_high"
            size={16}
            disabled={!check.ok}
            onClick={() => reshape((v) => JSON.stringify(v, null, 2))}
            title={t("consul.kv.ed.formatTitle")}
          />
        ) : null}
        <IconBtn
          className={"ckv-reload" + (reloading ? " sidebar-sync-spinning" : "")}
          icon="refresh"
          size={17}
          disabled={busy || reloading}
          onClick={() => void reload()}
          title={t("consul.kv.ed.reloadTitle")}
        />
        {canRead ? (
          <Btn
            small
            className="ckv-compare"
            variant={comparing ? "filled" : "tonal"}
            icon="compare_arrows"
            aria-pressed={comparing}
            onClick={() => setComparing(!comparing)}
            title={t("consul.kv.ed.compareTitle")}
          >
            <span>{t("consul.kv.ed.compare")}</span>
          </Btn>
        ) : null}
        <IconBtn
          className="ckv-copy"
          icon="content_copy"
          size={16}
          title={t("consul.kv.ed.copyKey")}
          onClick={() => void copy(key, "key")}
        />
        <span className="ckv-menu-wrap" ref={menuWrap}>
          <IconBtn
            icon="more_vert"
            size={17}
            title={t("consul.kv.ed.more")}
            aria-haspopup="menu"
            aria-expanded={menu}
            onClick={() => setMenu(!menu)}
            active={menu}
          />
          {menu ? (
            <div
              className="ctx-menu ckv-menu"
              role="menu"
              aria-label={t("consul.kv.ed.more")}
              onKeyDown={onMenuKeyDown}
            >
              {!secret && !live.binary ? (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    className="ctx-item"
                    onClick={act(() => void copy(stored, "value"))}
                  >
                    <Icon name="content_paste" size={15} /> {t("consul.kv.ed.copyValue")}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="ctx-item"
                    onClick={act(
                      () =>
                        void copy(
                          "curl -X PUT -d " +
                            shellQuote(stored) +
                            " " +
                            baseUrl +
                            "/v1/kv/" +
                            key +
                            query(dcQuery),
                          "curl",
                        ),
                    )}
                  >
                    <Icon name="terminal" size={15} /> {t("consul.kv.ed.copyCurl")}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="ctx-item"
                    onClick={act(
                      () => void copy("consul kv put " + key + " " + shellQuote(stored), "cli"),
                    )}
                  >
                    <Icon name="terminal" size={15} /> {t("consul.kv.ed.copyCli")}
                  </button>
                </>
              ) : null}
              {canEdit && lang === "json" && check.ok ? (
                <>
                  <div className="ctx-sep" role="separator" />
                  <button
                    type="button"
                    role="menuitem"
                    className="ctx-item"
                    onClick={act(() => void convert("yaml"))}
                  >
                    <Icon name="swap_horiz" size={15} /> {t("consul.kv.convert.toYaml")}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="ctx-item"
                    onClick={act(() => reshape((v) => JSON.stringify(sortJsonKeys(v), null, 2)))}
                  >
                    <Icon name="sort_by_alpha" size={15} /> {t("consul.kv.ed.sortKeys")}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="ctx-item"
                    onClick={act(() => reshape((v) => JSON.stringify(v)))}
                  >
                    <Icon name="compress" size={15} /> {t("consul.kv.ed.minify")}
                  </button>
                </>
              ) : null}
              {canEdit && lang === "yaml" && value.trim() ? (
                <>
                  <div className="ctx-sep" role="separator" />
                  <button
                    type="button"
                    role="menuitem"
                    className="ctx-item"
                    onClick={act(() => void convert("json"))}
                  >
                    <Icon name="swap_horiz" size={15} /> {t("consul.kv.convert.toJson")}
                  </button>
                </>
              ) : null}
              {readOnlyReason === null ? (
                <>
                  <div className="ctx-sep" role="separator" />
                  {!live.binary ? (
                    <>
                      <button
                        type="button"
                        role="menuitem"
                        className="ctx-item"
                        onClick={act(() => onAsk({ kind: "move", key, copy: false }))}
                      >
                        <Icon name="drive_file_rename_outline" size={15} />{" "}
                        {t("consul.kv.ed.rename")}
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="ctx-item"
                        onClick={act(() => onAsk({ kind: "move", key, copy: true }))}
                      >
                        <Icon name="file_copy" size={15} /> {t("consul.kv.ed.duplicate")}
                      </button>
                    </>
                  ) : null}
                  <button
                    type="button"
                    role="menuitem"
                    className="ctx-item danger"
                    onClick={act(() =>
                      onAsk({
                        kind: "delete",
                        key,
                        session: isLock ? (holder?.name ?? "") : null,
                      }),
                    )}
                  >
                    <Icon name="delete" size={15} /> {t("consul.kv.ed.delete")}
                  </button>
                </>
              ) : null}
            </div>
          ) : null}
        </span>
      </div>

      {readOnlyReason !== null ? (
        <div className="ckv-note warn">
          <Icon name="edit_off" size={15} />
          <span>{readOnlyReason}</span>
        </div>
      ) : null}
      {isLock ? (
        <div className="ckv-note warn">
          <Icon name="lock" size={15} />
          <span>
            <b>{t("consul.kv.ed.lock")}</b>{" "}
            {holder
              ? t("consul.kv.ed.lockHeld", { session: holder.name || holder.id, node: holder.node })
              : live.session
                ? t("consul.kv.ed.lockHeldUnnamed")
                : t("consul.kv.ed.lockFree")}{" "}
            {t("consul.kv.ed.lockWarn")}
            <button onClick={onOpenSessions}>{t("consul.kv.ed.seeSessions")}</button>
          </span>
        </div>
      ) : null}
      {stale ? (
        <div className="ckv-note bad" role="alert">
          <Icon name="sync_problem" size={15} />
          <span>
            {gone ? (
              <>
                <b>{t("consul.kv.ed.goneTitle")}</b> {t("consul.kv.ed.goneBody")}
              </>
            ) : (
              <>
                <b>{t("consul.kv.ed.staleTitle")}</b> {t("consul.kv.ed.staleNow")}{" "}
                <code>{secret ? t("consul.kv.val.hidden") : oneLine(cur.value, 40)}</code>{" "}
                {t("consul.kv.ed.staleIndex", { from: base, to: cur.modifyIndex })}{" "}
                {t("consul.kv.ed.staleNotWritten")}
              </>
            )}
            <span className="ckv-note-acts">
              {gone ? (
                <button onClick={onClose}>{t("consul.kv.ed.goneClose")}</button>
              ) : (
                <button onClick={() => setDraft(null)}>{t("consul.kv.ed.useTheirs")}</button>
              )}
              <button onClick={() => setBase(gone ? 0 : cur.modifyIndex)}>
                {t(gone ? "consul.kv.ed.goneKeep" : "consul.kv.ed.keepMine")}
              </button>
            </span>
          </span>
        </div>
      ) : null}
      {kindLost ? (
        <div className="ckv-note warn">
          <Icon name="warning" size={15} />
          <span>
            {t("consul.kv.ed.kindChanged", {
              was: t(KIND_LABEL[kind]).toLowerCase(),
              now: t(KIND_LABEL[nowKind]).toLowerCase(),
            })}
          </span>
        </div>
      ) : null}

      {comparing && canRead ? (
        <CkvCompare
          ctx={ctx}
          entry={live}
          value={value}
          edited={dirty}
          datacenters={datacenters}
          history={history}
          canUse={canEdit}
          onClose={() => setComparing(false)}
          onUse={(text) => {
            code.current?.unfoldAll();
            edit(text);
            setComparing(false);
          }}
        />
      ) : null}
      <div
        className={"ckv-edv-body" + (hasSide ? " has-side" : "")}
        style={comparing && canRead ? { display: "none" } : undefined}
      >
        <div className="ckv-edv-main">
          {live.binary ? (
            <div className="ckv-secret">
              <Icon name="memory" size={18} />
              <b>{t("consul.kv.ed.binaryTitle")}</b>
              <span>{t("consul.kv.ed.binaryBody", { size: fmtBytes(live.size) })}</span>
            </div>
          ) : secret && !shown ? (
            <div className="ckv-secret">
              <Icon name="visibility_off" size={18} />
              <b>{t("consul.kv.ed.hiddenTitle")}</b>
              <span>{t("consul.kv.ed.hiddenBody")}</span>
              <Btn small variant="tonal" icon="visibility" onClick={() => setShown(true)}>
                {t(readOnlyReason === null ? "consul.kv.ed.reveal" : "consul.kv.ed.revealRead")}
              </Btn>
            </div>
          ) : (
            <>
              {isBool ? (
                <div className="ckv-bool" role="group" aria-label={t("consul.kv.ed.valueLabel")}>
                  {(["true", "false"] as const).map((b) => {
                    const on = value.trim().toLowerCase() === b;
                    return (
                      <button
                        key={b}
                        className={on ? "on" : ""}
                        aria-pressed={on}
                        onClick={() => edit(b)}
                      >
                        {b}
                      </button>
                    );
                  })}
                </div>
              ) : null}
              <CkvCode
                ref={code}
                value={value}
                onChange={edit}
                lang={lang}
                errLine={check.ok ? null : check.line}
                readOnly={!canEdit}
                label={t("consul.kv.ed.valueOf", { key })}
                onFoldCount={setFolded}
                reveal={findPos === undefined ? null : { from: findPos, to: findPos + findLen }}
                revealKey={find.trim().toLowerCase() + "#" + findIndex}
              />
            </>
          )}
        </div>

        {hasSide ? (
          <aside className="ckv-edv-side">
            {/* Only the edit in progress. Earlier values are one step away, in
                Compare ("an earlier value of this key") and the Change history
                tab, so they don't compete with the review here. */}
            {dirty ? (
              <div className="ckv-review">
                <div className="ckv-review-h">{t("consul.kv.ed.review")}</div>
                <LineDiff before={stored} after={value} cap={REVIEW_LINES} />
                <label className="ckv-cas" title={t("consul.kv.ed.casTitle")}>
                  <input type="checkbox" checked={cas} onChange={(e) => setCas(e.target.checked)} />
                  <span>{t("consul.kv.ed.cas")}</span>
                </label>
              </div>
            ) : null}
          </aside>
        ) : null}
      </div>

      {canRead && !comparing ? (
        <div className="ckv-edv-foot">
          {find.trim() ? (
            <span className="ckv-ok ckv-find" role="status">
              <Icon name="search" size={14} />
              {findStarts.length
                ? t("consul.kv.ed.found", {
                    text: find.trim(),
                    at: findIndex + 1,
                    total: findStarts.length,
                  })
                : t("consul.kv.ed.foundNone", { text: find.trim() })}
              {findStarts.length > 1 ? (
                <>
                  <button onClick={() => onFindStep(-1)} title="Shift+Enter">
                    {t("consul.kv.ed.foundPrev")}
                  </button>
                  <button onClick={() => onFindStep(1)} title="Enter">
                    {t("consul.kv.ed.foundNext")}
                  </button>
                </>
              ) : null}
              <button onClick={onFindEverywhere}>{t("consul.kv.ed.foundEverywhere")}</button>
            </span>
          ) : null}
          {folded ? (
            <span className="ckv-ok">
              <Icon name="unfold_less" size={14} /> {t("consul.kv.ed.folded", { count: folded })}
            </span>
          ) : null}
          {lang === "json" ? (
            check.ok ? (
              <span className="ckv-ok">
                <Icon name="check_circle" size={14} /> {t("consul.kv.ed.validJson")}
              </span>
            ) : (
              <span className="ckv-bad" role="status">
                <Icon name="error" size={14} /> {t("consul.kv.ed.line", { line: check.line })}{" "}
                {t(check.message, check.vars)}
              </span>
            )
          ) : null}
          {tooBig ? (
            <span className="ckv-bad" role="alert">
              <Icon name="error" size={14} /> {t("consul.kv.ed.tooBig", { size: fmtBytes(size) })}
            </span>
          ) : null}
          <code className="cs-kv-cmd" title={request}>
            <span className="ckv-cmd-full">{request}</span>
            <span className="ckv-cmd-short">{shortRequest}</span>
          </code>
          {/* Takes the free space and gives it up first: the note shortens to an
              ellipsis (full text on hover) so Save never wraps to a line of its own. */}
          {!dirty && !find.trim() ? (
            <span className="ckv-foot-dim ckv-edv-note" title={t("consul.kv.ed.noHistoryYet")}>
              {t("consul.kv.ed.noHistoryYet")}
            </span>
          ) : (
            <span className="ckv-edv-note" />
          )}
          {dirty ? (
            <Btn variant="text" onClick={() => setDraft(null)} disabled={busy}>
              {t("consul.kv.ed.discard")}
            </Btn>
          ) : null}
          {canEdit ? (
            <Btn
              icon="save"
              variant="filled"
              disabled={!canSave}
              onClick={() => void save()}
              title={t("consul.kv.ed.writeTitle")}
            >
              {t("consul.kv.ed.write")}
            </Btn>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

/** Arrow keys, Home and End move through a menu's items, as in the sidebar's
 *  menus. */
function onMenuKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
  const { key } = event;
  if (key !== "ArrowDown" && key !== "ArrowUp" && key !== "Home" && key !== "End") return;
  const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("[role='menuitem']"));
  if (items.length === 0) return;
  event.preventDefault();
  const current = items.indexOf(document.activeElement as HTMLElement);
  let next: number;
  if (key === "Home") next = 0;
  else if (key === "End") next = items.length - 1;
  else if (key === "ArrowDown") next = current < 0 ? 0 : (current + 1) % items.length;
  else next = current <= 0 ? items.length - 1 : current - 1;
  items[next]?.focus();
}

/** `?a&b` from the parts that are not empty. */
function query(...parts: string[]): string {
  const present = parts.filter(Boolean);
  return present.length ? "?" + present.join("&") : "";
}
