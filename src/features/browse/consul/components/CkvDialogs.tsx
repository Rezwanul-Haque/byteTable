// The key-value dialogs: new key, new folder, rename or duplicate, delete,
// export and import.
//
// Each dialog shows the request it will send before it sends it, and none of
// them writes until its primary button is pressed. Validation here mirrors
// what the backend enforces, so a refusal from Consul is the exception.

import { save } from "@tauri-apps/plugin-dialog";
import { useEffect, useMemo, useRef, useState } from "react";

import { appErrorMessage } from "../../../../shared/api/error";
import { saveTextFileAtomic } from "../../../../shared/api/engine";
import type { StringKey } from "../../../../shared/i18n";
import { useT } from "../../../../shared/i18n/useT";
import { Btn } from "../../../../shared/ui/Btn";
import { Icon } from "../../../../shared/ui/Icon";
import { useToast } from "../../../../shared/ui/toastContext";
import { consulKvExport, consulKvGet, type ExportResult, type KvEntry } from "../api";
import { bytes, freshFolders, isMarker, keyProblem, KV_LIMIT, oneLine } from "../kv";
import {
  exportFileName,
  exportJson,
  importPlan,
  importWrites,
  parseImport,
  type ImportPlan,
  type PlanState,
} from "../kvImport";
import { kvDelete, kvImport, kvMove, kvPut } from "../kvWrites";
import { CkvModal } from "./CkvBits";
import { CkvJson } from "./CkvJson";

/** What every dialog needs to reach Consul. */
export interface KvCtx {
  handleId: string;
  /** The datacenter to send; undefined means the agent's own. */
  dc: string | undefined;
  /** The datacenter's name, for copy. */
  dcName: string;
  /** Every key name in the datacenter. */
  keys: readonly string[];
}

/** A folder of this many keys or more must be named to be deleted. */
const TYPE_TO_CONFIRM = 5;

// ---------------------------------------------------------------------------
// New key
// ---------------------------------------------------------------------------

export function CkvNewKey({
  ctx,
  path,
  onClose,
  onCreated,
  onExists,
}: {
  ctx: KvCtx;
  /** The open folder: the key starts in it. */
  path: string;
  onClose: () => void;
  onCreated: (key: string) => void;
  /** Someone else created the key first: nothing was written. */
  onExists: (key: string) => void;
}) {
  const t = useT();
  const toast = useToast();
  const [key, setKey] = useState(path);
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    ref.current?.setSelectionRange(path.length, path.length);
  }, [path]);

  const k = key.trim();
  const untouched = !k || k === path;
  const problem: StringKey | null = untouched
    ? null
    : isMarker(k)
      ? "consul.kv.new.isFolder"
      : (keyProblem(k) ?? (ctx.keys.includes(k) ? "consul.kv.new.exists" : null));
  const fresh = untouched || problem ? [] : freshFolders(ctx.keys, k);
  const tooBig = bytes(value) > KV_LIMIT;
  const ok = !untouched && !problem && !tooBig && !busy;

  const go = async () => {
    setBusy(true);
    try {
      // cas=0: only if the key does not exist yet.
      const outcome = await kvPut(ctx, k, value, 0);
      if (outcome.written) onCreated(k);
      else onExists(k);
    } catch (e) {
      toast(appErrorMessage(e, t("consul.kv.err.write")), "err");
      setBusy(false);
    }
  };

  return (
    <CkvModal title={t("consul.kv.new.title")} onClose={onClose} width={500} initialFocusRef={ref}>
      <label className="ckv-field">
        <span>{t("consul.kv.new.key")}</span>
        <input
          ref={ref}
          className={"ckv-input" + (problem ? " bad" : "")}
          value={key}
          spellCheck={false}
          onChange={(e) => setKey(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && ok) void go();
          }}
          placeholder="app/config/timeout_ms"
        />
      </label>
      {problem ? (
        <div className="ckv-msg bad" role="alert">
          <Icon name="error" size={13} /> {t(problem)}
        </div>
      ) : fresh.length ? (
        <div className="ckv-msg">
          <Icon name="create_new_folder" size={13} />{" "}
          {t("consul.kv.new.alsoMakes", { count: fresh.length, folders: fresh.join(", ") })}
        </div>
      ) : null}
      <label className="ckv-field">
        <span>
          {t("consul.kv.new.value")} <em>{t("consul.kv.new.valueHint")}</em>
        </span>
        <textarea
          className="ckv-input ckv-area"
          value={value}
          spellCheck={false}
          onChange={(e) => setValue(e.target.value)}
        />
      </label>
      {tooBig ? (
        <div className="ckv-msg bad" role="alert">
          <Icon name="error" size={13} /> {t("consul.kv.tooBig")}
        </div>
      ) : null}
      <div className="modal-actions">
        <code
          className="cs-kv-cmd"
          style={{ marginRight: "auto" }}
          title={t("consul.kv.new.casTitle")}
        >
          PUT /v1/kv/{k || "…"}?cas=0
        </code>
        <Btn variant="text" onClick={onClose}>
          {t("common.cancel")}
        </Btn>
        <Btn variant="filled" icon="add" disabled={!ok} onClick={() => void go()}>
          {t("consul.kv.new.create")}
        </Btn>
      </div>
    </CkvModal>
  );
}

// ---------------------------------------------------------------------------
// New folder
// ---------------------------------------------------------------------------

export function CkvNewFolder({
  ctx,
  path,
  onClose,
  onCreated,
}: {
  ctx: KvCtx;
  path: string;
  onClose: () => void;
  onCreated: (folder: string) => void;
}) {
  const t = useT();
  const toast = useToast();
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLInputElement | null>(null);

  const n = name.trim().replace(/\/+$/, "");
  const full = path + n + "/";
  const problem: StringKey | null = !n
    ? null
    : n.includes("/")
      ? "consul.kv.folder.oneName"
      : (keyProblem(path + n) ??
        (ctx.keys.some((k) => k.startsWith(full)) ? "consul.kv.folder.exists" : null));
  const ok = !!n && !problem && !busy;

  const go = async () => {
    setBusy(true);
    try {
      // The marker: an empty key that ends in a slash.
      await kvPut(ctx, full, "", undefined);
      onCreated(full);
    } catch (e) {
      toast(appErrorMessage(e, t("consul.kv.err.write")), "err");
      setBusy(false);
    }
  };

  return (
    <CkvModal
      title={t("consul.kv.folder.title")}
      onClose={onClose}
      width={440}
      initialFocusRef={ref}
    >
      <label className="ckv-field">
        <span>
          {t("consul.kv.folder.nameIn")} <code>{path || "/"}</code>
        </span>
        <input
          ref={ref}
          className={"ckv-input" + (problem ? " bad" : "")}
          value={name}
          spellCheck={false}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && ok) void go();
          }}
          placeholder="feature"
        />
      </label>
      {problem ? (
        <div className="ckv-msg bad" role="alert">
          <Icon name="error" size={13} /> {t(problem)}
        </div>
      ) : null}
      <p className="cs-modal-p">{t("consul.kv.folder.explain")}</p>
      <div className="modal-actions">
        <code className="cs-kv-cmd" style={{ marginRight: "auto" }}>
          PUT /v1/kv/{n ? full : path + "…/"}
        </code>
        <Btn variant="text" onClick={onClose}>
          {t("common.cancel")}
        </Btn>
        <Btn variant="filled" icon="create_new_folder" disabled={!ok} onClick={() => void go()}>
          {t("consul.kv.folder.create")}
        </Btn>
      </div>
    </CkvModal>
  );
}

// ---------------------------------------------------------------------------
// Rename or move, duplicate
// ---------------------------------------------------------------------------

export function CkvMove({
  ctx,
  from,
  copy,
  onClose,
  onDone,
}: {
  ctx: KvCtx;
  from: string;
  /** Duplicate: write the new key and keep the old one. */
  copy: boolean;
  onClose: () => void;
  onDone: (to: string) => void;
}) {
  const t = useT();
  const toast = useToast();
  const [to, setTo] = useState(copy ? from + "_copy" : from);
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLInputElement | null>(null);

  const target = to.trim();
  const problem: StringKey | null =
    target === from
      ? null
      : isMarker(target)
        ? "consul.kv.move.finishName"
        : (keyProblem(target) ?? (ctx.keys.includes(target) ? "consul.kv.move.exists" : null));
  const ok = !!target && target !== from && !problem && !busy;

  const go = async () => {
    setBusy(true);
    try {
      await kvMove(ctx, from, target, copy);
      onDone(target);
    } catch (e) {
      toast(appErrorMessage(e, t("consul.kv.err.write")), "err");
      setBusy(false);
    }
  };

  return (
    <CkvModal
      title={t(copy ? "consul.kv.move.copyTitle" : "consul.kv.move.title")}
      onClose={onClose}
      width={500}
      initialFocusRef={ref}
    >
      <label className="ckv-field">
        <span>{t(copy ? "consul.kv.move.newKey" : "consul.kv.move.newName")}</span>
        <input
          ref={ref}
          className={"ckv-input" + (problem ? " bad" : "")}
          value={to}
          spellCheck={false}
          onChange={(e) => setTo(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && ok) void go();
          }}
        />
      </label>
      {problem ? (
        <div className="ckv-msg bad" role="alert">
          <Icon name="error" size={13} /> {t(problem)}
        </div>
      ) : null}
      {!copy ? <p className="cs-modal-p">{t("consul.kv.move.explain")}</p> : null}
      <div className="modal-actions">
        <Btn variant="text" onClick={onClose}>
          {t("common.cancel")}
        </Btn>
        <Btn variant="filled" disabled={!ok} onClick={() => void go()}>
          {t(copy ? "consul.kv.move.copy" : "consul.kv.move.rename")}
        </Btn>
      </div>
    </CkvModal>
  );
}

// ---------------------------------------------------------------------------
// Delete
// ---------------------------------------------------------------------------

export function CkvDelete({
  ctx,
  target,
  recurse,
  count,
  lockHolder,
  onClose,
  onDone,
}: {
  ctx: KvCtx;
  /** The key, or the folder with its trailing slash. */
  target: string;
  recurse: boolean;
  /** How many keys go, for a folder. */
  count: number;
  /** The session holding this key as a lock, if any. */
  lockHolder: string | null;
  onClose: () => void;
  onDone: (deleted: number) => void;
}) {
  const t = useT();
  const toast = useToast();
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  // A whole folder of some size: type its name first.
  const big = recurse && count >= TYPE_TO_CONFIRM;
  const name = target.replace(/\/$/, "").split("/").pop() ?? "";
  const ok = !busy && (!big || typed.trim() === name);

  const go = async () => {
    setBusy(true);
    try {
      onDone(await kvDelete(ctx, target, recurse));
    } catch (e) {
      toast(appErrorMessage(e, t("consul.kv.err.delete")), "err");
      setBusy(false);
    }
  };

  return (
    <CkvModal
      title={t(recurse ? "consul.kv.del.folderTitle" : "consul.kv.del.title")}
      onClose={onClose}
      width={460}
    >
      <code className="cs-kv-cmd" style={{ alignSelf: "flex-start" }}>
        DELETE /v1/kv/{target}
        {recurse ? "?recurse=true" : ""}
      </code>
      <p className="cs-modal-p">
        {recurse ? t("consul.kv.del.folderWhat", { count }) : t("consul.kv.del.keyWhat")}{" "}
        {t("consul.kv.del.kept")}
      </p>
      {lockHolder !== null ? (
        <div className="ckv-note warn">
          <Icon name="lock" size={15} />
          <span>
            {lockHolder
              ? t("consul.kv.del.lock", { session: lockHolder })
              : t("consul.kv.del.lockUnnamed")}
          </span>
        </div>
      ) : null}
      {big ? (
        <label className="ckv-field">
          <span>
            {t("consul.kv.del.typeBefore")} <code>{name}</code> {t("consul.kv.del.typeAfter")}
          </span>
          <input
            autoFocus
            className="ckv-input"
            value={typed}
            spellCheck={false}
            onChange={(e) => setTyped(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && ok) void go();
            }}
          />
        </label>
      ) : null}
      <div className="modal-actions">
        <Btn variant="text" onClick={onClose}>
          {t("common.cancel")}
        </Btn>
        <button
          type="button"
          className={"btn btn-danger" + (ok ? "" : " disabled")}
          disabled={!ok}
          onClick={() => void go()}
        >
          <Icon name="delete" size={17} />
          <span>{recurse ? t("consul.kv.del.folderGo", { count }) : t("consul.kv.del.keyGo")}</span>
        </button>
      </div>
    </CkvModal>
  );
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

export function CkvExport({
  ctx,
  path,
  onClose,
}: {
  ctx: KvCtx;
  path: string;
  onClose: () => void;
}) {
  const t = useT();
  const toast = useToast();
  const [result, setResult] = useState<ExportResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    consulKvExport(ctx.handleId, ctx.dc, path)
      .then((r) => {
        if (live) setResult(r);
      })
      .catch((e: unknown) => {
        if (live) setError(appErrorMessage(e, t("consul.kv.err.read")));
      });
    return () => {
      live = false;
    };
  }, [ctx.handleId, ctx.dc, path, t]);

  const json = useMemo(() => (result ? exportJson(result.rows) : ""), [result]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(json);
      toast(t("consul.kv.copied.json"), "ok");
    } catch {
      toast(t("consul.kv.err.clipboard"), "err");
    }
  };

  const saveFile = async () => {
    try {
      const target = await save({
        defaultPath: exportFileName(path, ctx.dcName),
        filters: [{ name: "JSON", extensions: ["json"] }],
      });
      if (!target) return;
      await saveTextFileAtomic(target, json, false);
      toast(t("consul.kv.export.saved", { path: target }), "ok");
      onClose();
    } catch (e) {
      toast(appErrorMessage(e, t("consul.kv.export.needsApp")), "err");
    }
  };

  return (
    <CkvModal title={t("consul.kv.export.title")} onClose={onClose} width={560}>
      {error ? (
        <div className="ckv-msg bad" role="alert">
          <Icon name="error" size={13} /> {error}
        </div>
      ) : !result ? (
        <div className="ckv-msg">{t("consul.kv.loading")}</div>
      ) : (
        <>
          <div className="ckv-msg">
            <Icon name="folder" size={13} />
            <span>
              {t("consul.kv.export.count", { count: result.rows.length })}{" "}
              <code>{path || t("consul.kv.export.wholeStore")}</code>
              {result.skipped
                ? " · " + t("consul.kv.export.skipped", { count: result.skipped })
                : ""}
            </span>
          </div>
          <CkvJson className="ckv-json" text={json} />
        </>
      )}
      <p className="cs-modal-p">{t("consul.kv.export.explain")}</p>
      <div className="modal-actions">
        <Btn variant="text" onClick={onClose}>
          {t("common.close")}
        </Btn>
        <Btn variant="tonal" icon="content_copy" disabled={!result} onClick={() => void copy()}>
          {t("consul.kv.export.copy")}
        </Btn>
        <Btn variant="filled" icon="download" disabled={!result} onClick={() => void saveFile()}>
          {t("consul.kv.export.save")}
        </Btn>
      </div>
    </CkvModal>
  );
}

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

const PLAN_LABEL: Record<PlanState, StringKey> = {
  new: "consul.kv.import.new",
  change: "consul.kv.import.change",
  same: "consul.kv.import.same",
  bad: "consul.kv.import.bad",
};
const PLAN_ICON: Record<PlanState, string> = {
  new: "add_circle",
  change: "edit",
  same: "check",
  bad: "error",
};
const PLAN_ORDER: readonly PlanState[] = ["new", "change", "same", "bad"];
/** How many plan rows are listed before "and N more". */
const PLAN_ROWS = 40;
/** How many keys are read at once to build the plan. */
const PLAN_READS = 8;

type PlanView =
  | { kind: "idle" }
  | { kind: "reading" }
  | { kind: "error"; message: string }
  | { kind: "plan"; plan: ImportPlan };

export function CkvImport({
  ctx,
  path,
  onClose,
  onDone,
}: {
  ctx: KvCtx;
  path: string;
  onClose: () => void;
  onDone: (written: number) => void;
}) {
  const t = useT();
  const toast = useToast();
  const [text, setText] = useState("");
  // Put the keys under the open folder.
  const [into, setInto] = useState(false);
  const [view, setView] = useState<PlanView>({ kind: "idle" });
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLTextAreaElement | null>(null);

  // Build the plan a moment after typing stops: it reads what each target key
  // holds now, so it is not worth doing on every keystroke.
  useEffect(() => {
    if (!text.trim()) {
      setView({ kind: "idle" });
      return;
    }
    const parsed = parseImport(text);
    if (!parsed.ok) {
      setView({
        kind: "error",
        message: t(parsed.error) + (parsed.detail ? " " + parsed.detail : ""),
      });
      return;
    }
    let live = true;
    const prefix = into ? path : "";
    const timer = window.setTimeout(() => {
      setView({ kind: "reading" });
      const targets = parsed.items.map((x) => prefix + x.key);
      const current = new Map<string, KvEntry>();
      let next = 0;
      const worker = async () => {
        while (live && next < targets.length) {
          const key = targets[next++]!;
          const entry = await consulKvGet(ctx.handleId, ctx.dc, key);
          if (entry) current.set(key, entry);
        }
      };
      Promise.all(Array.from({ length: PLAN_READS }, worker))
        .then(() => {
          if (live) setView({ kind: "plan", plan: importPlan(parsed.items, prefix, current) });
        })
        .catch((e: unknown) => {
          if (live) {
            setView({ kind: "error", message: appErrorMessage(e, t("consul.kv.err.read")) });
          }
        });
    }, 300);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [text, into, path, ctx.handleId, ctx.dc, t]);

  const plan = view.kind === "plan" ? view.plan : null;
  const writes = plan ? importWrites(plan) : [];

  const go = async () => {
    setBusy(true);
    try {
      onDone(await kvImport(ctx, writes));
    } catch (e) {
      toast(appErrorMessage(e, t("consul.kv.err.write")), "err");
      setBusy(false);
    }
  };

  return (
    <CkvModal
      title={t("consul.kv.import.title")}
      onClose={onClose}
      width={600}
      initialFocusRef={ref}
    >
      <label className="ckv-field">
        <span>
          {t("consul.kv.import.paste")} <em>{t("consul.kv.import.pasteHint")}</em>
        </span>
        <textarea
          ref={ref}
          className="ckv-input ckv-area tall"
          value={text}
          spellCheck={false}
          onChange={(e) => setText(e.target.value)}
          placeholder={'{\n  "web": { "feature": { "beta": true } }\n}'}
        />
      </label>
      {path ? (
        <label className="ckv-cas">
          <input type="checkbox" checked={into} onChange={(e) => setInto(e.target.checked)} />
          <span>
            {t("consul.kv.import.into")} <code>{path}</code>
          </span>
        </label>
      ) : null}
      {view.kind === "error" ? (
        <div className="ckv-msg bad" role="alert">
          <Icon name="error" size={13} /> {view.message}
        </div>
      ) : null}
      {view.kind === "reading" ? (
        <div className="ckv-msg">{t("consul.kv.import.reading")}</div>
      ) : null}
      {plan ? (
        <>
          <div className="ckv-plan-counts">
            {PLAN_ORDER.map((s) =>
              plan.counts[s] ? (
                <span key={s} className={"s-" + s}>
                  <Icon name={PLAN_ICON[s]} size={13} /> {plan.counts[s]}{" "}
                  {t(PLAN_LABEL[s]).toLowerCase()}
                </span>
              ) : null,
            )}
          </div>
          <div className="ckv-plan">
            {plan.items.slice(0, PLAN_ROWS).map((x) => (
              <div key={x.key} className={"ckv-plan-row s-" + x.state}>
                <Icon name={PLAN_ICON[x.state]} size={13} />
                <code>{x.key}</code>
                <span>
                  {x.state === "bad" && x.why
                    ? t(x.why)
                    : x.state === "change" && x.before !== undefined
                      ? oneLine(x.before, 18) + " → " + oneLine(x.value, 18)
                      : x.state === "change"
                        ? t("consul.kv.val.hidden")
                        : oneLine(x.value, 40)}
                </span>
              </div>
            ))}
            {plan.items.length > PLAN_ROWS ? (
              <div className="ckv-plan-more">
                {t("consul.kv.import.more", { count: plan.items.length - PLAN_ROWS })}
              </div>
            ) : null}
          </div>
        </>
      ) : null}
      <div className="modal-actions">
        <span className="ckv-foot-note">{t("consul.kv.import.nothingYet")}</span>
        <Btn variant="text" onClick={onClose}>
          {t("common.cancel")}
        </Btn>
        <Btn
          variant="filled"
          icon="upload"
          disabled={!writes.length || busy}
          onClick={() => void go()}
        >
          {writes.length
            ? t("consul.kv.import.write", { count: writes.length })
            : t("consul.kv.import.writeNone")}
        </Btn>
      </div>
    </CkvModal>
  );
}
