// Compare the open value with another one: another key, the same key in
// another datacenter, or an earlier value ByteTable kept.
//
// The left side is the editor's text, unsaved edits included. Comparing reads
// both values and never writes; "Use the other value" only fills the editor.

import { useEffect, useMemo, useState } from "react";

import { appErrorMessage } from "../../../../shared/api/error";
import type { StringKey } from "../../../../shared/i18n";
import { useT } from "../../../../shared/i18n/useT";
import { Btn } from "../../../../shared/ui/Btn";
import { Icon } from "../../../../shared/ui/Icon";
import { SegSwitch } from "../../../../shared/ui/SegSwitch";
import { Select } from "../../../../shared/ui/Select";
import { highlightJSON } from "../../shared/jsonCell";
import type { ConsulEarlier } from "../../../change_history/api";
import { consulKvGet, isUnsupported, type KvEntry } from "../api";
import { dirOf, isMarker, isSecret, leafOf } from "../kv";
import { collapseSame, compare, type FieldDiff } from "../kvDiff";
import { changeWhen } from "../kvFormat";
import { kvLang } from "../kvText";
import type { KvCtx } from "./CkvDialogs";

type Source = "key" | "dc" | "old";
type View = "lines" | "fields";

const FIELD_TAG: Record<FieldDiff["t"], StringKey> = {
  chg: "consul.kv.cmp.different",
  del: "consul.kv.cmp.onlyThis",
  add: "consul.kv.cmp.onlyOther",
};

/** The other side: its text, or why there is none. */
type Other =
  | { kind: "loading" }
  | { kind: "value"; text: string }
  | { kind: "missing"; message: string };

export function CkvCompare({
  ctx,
  entry,
  value,
  edited,
  datacenters,
  history,
  canUse,
  onUse,
  onClose,
}: {
  ctx: KvCtx;
  entry: KvEntry;
  /** The editor's text, unsaved edits included. */
  value: string;
  edited: boolean;
  /** Every datacenter the agent knows, this one included. */
  datacenters: readonly string[];
  /** Earlier values of this key, newest first. */
  history: readonly ConsulEarlier[];
  /** False when the key cannot be edited: comparing still works. */
  canUse: boolean;
  onUse: (text: string) => void;
  onClose: () => void;
}) {
  const t = useT();
  const otherDcs = useMemo(
    () => datacenters.filter((d) => d !== ctx.dcName),
    [datacenters, ctx.dcName],
  );
  // Keys worth offering first: the same folder, or the same name elsewhere.
  const keyOptions = useMemo(() => {
    const all = ctx.keys.filter((k) => k !== entry.key && !isMarker(k) && !isSecret(k));
    const isNear = (k: string) => dirOf(k) === dirOf(entry.key) || leafOf(k) === leafOf(entry.key);
    const sorted = (list: string[]) => list.sort((a, b) => a.localeCompare(b));
    return [...sorted(all.filter(isNear)), ...sorted(all.filter((k) => !isNear(k)))];
  }, [ctx.keys, entry.key]);

  const [src, setSrc] = useState<Source>("key");
  const [otherDc, setOtherDc] = useState(otherDcs[0] ?? "");
  const [otherKey, setOtherKey] = useState(keyOptions[0] ?? "");
  const [oldId, setOldId] = useState(history[0]?.entryId ?? "");
  const [mode, setMode] = useState<View>("lines");
  const [whole, setWhole] = useState(false);
  const [other, setOther] = useState<Other>({ kind: "loading" });

  // The same key in another datacenter is the comparison people most often
  // want, so it is the default whenever one has the key.
  useEffect(() => {
    let live = true;
    void (async () => {
      for (const d of otherDcs) {
        try {
          if (await consulKvGet(ctx.handleId, d, entry.key)) {
            if (live) {
              setOtherDc(d);
              setSrc("dc");
            }
            return;
          }
        } catch {
          // A datacenter the token cannot read is not a default.
        }
      }
    })();
    return () => {
      live = false;
    };
    // Decided once, when Compare opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Read the other side.
  useEffect(() => {
    if (src === "old") {
      const h = history.find((x) => x.entryId === oldId);
      setOther(
        h
          ? { kind: "value", text: h.value }
          : { kind: "missing", message: t("consul.kv.cmp.noEarlier") },
      );
      return;
    }
    const dc = src === "dc" ? otherDc : ctx.dc;
    const key = src === "dc" ? entry.key : otherKey;
    if (src === "dc" && !otherDc) {
      setOther({ kind: "missing", message: t("consul.kv.cmp.noOtherDc") });
      return;
    }
    if (src === "key" && !otherKey) {
      setOther({ kind: "missing", message: t("consul.kv.cmp.chooseKey") });
      return;
    }
    let live = true;
    setOther({ kind: "loading" });
    consulKvGet(ctx.handleId, dc, key)
      .then((found) => {
        if (!live) return;
        if (!found) {
          setOther({
            kind: "missing",
            message:
              src === "dc"
                ? t("consul.kv.cmp.notInDc", { dc: otherDc })
                : t("consul.kv.cmp.keyGone"),
          });
        } else if (found.binary) {
          setOther({ kind: "missing", message: t("consul.kv.cmp.binary") });
        } else setOther({ kind: "value", text: found.value });
      })
      .catch((e: unknown) => {
        if (!live) return;
        setOther({
          kind: "missing",
          message:
            src === "dc" && isUnsupported(e)
              ? t("consul.kv.cmp.dcRefused", { dc: otherDc })
              : appErrorMessage(e, t("consul.kv.err.read")),
        });
      });
    return () => {
      live = false;
    };
  }, [src, otherDc, otherKey, oldId, history, entry.key, ctx.handleId, ctx.dc, t]);

  const otherText = other.kind === "value" ? other.text : null;
  const result = useMemo(
    () => (otherText === null ? null : compare(value, otherText)),
    [value, otherText],
  );
  const view: View = mode === "fields" && result?.bothJson ? "fields" : "lines";
  const same = result?.verdict.kind === "same" || result?.verdict.kind === "sameSettings";
  const shown = useMemo(
    () => (result ? (whole ? result.rows : collapseSame(result.rows)) : []),
    [result, whole],
  );

  const oldEntry = history.find((x) => x.entryId === oldId);
  const otherName =
    src === "dc"
      ? t("consul.kv.cmp.nameInDc", { key: entry.key, dc: otherDc })
      : src === "old"
        ? oldEntry
          ? t("consul.kv.cmp.nameOld", { when: changeWhen(oldEntry.at) })
          : ""
        : otherKey;
  const otherHead =
    src === "dc"
      ? otherDc
      : src === "old"
        ? t("consul.kv.cmp.earlier")
        : t("consul.kv.cmp.otherKey");

  const lang = kvLang(value);
  const line = (text: string | undefined) =>
    text === undefined
      ? { __html: "" }
      : { __html: (lang === "json" ? highlightJSON(text) : escapeHtml(text)) || " " };

  const verdict = (): string => {
    if (!result) return "";
    const v = result.verdict;
    switch (v.kind) {
      case "same":
        return t("consul.kv.cmp.same");
      case "sameSettings":
        return t("consul.kv.cmp.sameSettings");
      case "settings":
        return t("consul.kv.cmp.settingsDiffer", { count: v.count });
      case "lines":
        return t("consul.kv.cmp.linesDiffer", { count: v.count });
    }
  };

  return (
    <div className="ckv-cmp">
      <div className="ckv-cmp-bar">
        <span className="ckv-cmp-l">{t("consul.kv.cmp.with")}</span>
        <Select<Source>
          value={src}
          mono={false}
          aria-label={t("consul.kv.cmp.whatWith")}
          options={[
            { value: "key", label: t("consul.kv.cmp.srcKey") },
            { value: "dc", label: t("consul.kv.cmp.srcDc") },
            { value: "old", label: t("consul.kv.cmp.srcOld") },
          ]}
          onChange={setSrc}
        />
        {src === "key" ? (
          <Select
            className="ckv-cmp-key"
            value={otherKey}
            aria-label={t("consul.kv.cmp.keyLabel")}
            disabled={!keyOptions.length}
            options={keyOptions.map((k) => ({ value: k, label: k }))}
            onChange={setOtherKey}
          />
        ) : src === "dc" ? (
          <Select
            value={otherDc}
            aria-label={t("consul.kv.cmp.dcLabel")}
            disabled={!otherDcs.length}
            options={
              otherDcs.length
                ? otherDcs.map((d) => ({ value: d, label: d }))
                : [{ value: "", label: t("consul.kv.cmp.noDcOption") }]
            }
            onChange={setOtherDc}
          />
        ) : (
          <Select
            value={oldId}
            mono={false}
            aria-label={t("consul.kv.cmp.oldLabel")}
            disabled={!history.length}
            options={
              history.length
                ? history.map((h) => ({ value: h.entryId, label: changeWhen(h.at) }))
                : [{ value: "", label: t("consul.kv.cmp.noneKept") }]
            }
            onChange={setOldId}
          />
        )}
        <div style={{ flex: 1 }} />
        {result?.bothJson ? (
          <SegSwitch<View>
            ariaLabel={t("consul.kv.cmp.how")}
            value={view}
            onChange={setMode}
            options={[
              { value: "lines", label: t("consul.kv.cmp.lines") },
              { value: "fields", label: t("consul.kv.cmp.settings") },
            ]}
          />
        ) : null}
      </div>

      {other.kind === "loading" ? (
        <div className="ckv-empty">
          <span>{t("consul.kv.loading")}</span>
        </div>
      ) : other.kind === "missing" || !result ? (
        <div className="ckv-empty">
          <Icon name="compare_arrows" size={26} />
          <b>{t("consul.kv.cmp.nothing")}</b>
          <span>{other.kind === "missing" ? other.message : ""}</span>
        </div>
      ) : (
        <>
          <div className={"ckv-cmp-verdict" + (same ? " same" : "")} role="status">
            <Icon name={same ? "check_circle" : "difference"} size={16} />
            <b>{verdict()}</b>
            <span>
              {result.verdict.kind === "settings"
                ? t("consul.kv.cmp.lineCount", { count: result.verdict.lines }) + " · "
                : ""}
              {t(edited ? "consul.kv.cmp.thisEdited" : "consul.kv.cmp.this")}{" "}
              <code>{otherName}</code>
            </span>
            <div style={{ flex: 1 }} />
            {view === "lines" && result.lineDiffs && !whole && result.rows.length > shown.length ? (
              <button onClick={() => setWhole(true)}>{t("consul.kv.cmp.showAll")}</button>
            ) : null}
            {view === "lines" && whole ? (
              <button onClick={() => setWhole(false)}>{t("consul.kv.cmp.showDiffs")}</button>
            ) : null}
          </div>

          {view === "fields" ? (
            result.fields.length ? (
              <div
                className="ckv-cmp-fields"
                role="table"
                aria-label={t("consul.kv.cmp.fieldsLabel")}
              >
                <div className="ckv-cmp-frow head" role="row">
                  <span role="columnheader">{t("consul.kv.cmp.setting")}</span>
                  <span role="columnheader">{t("consul.kv.cmp.thisKey")}</span>
                  <span role="columnheader">{otherHead}</span>
                  <span role="columnheader" />
                </div>
                {result.fields.map((f) => (
                  <div key={f.path} className={"ckv-cmp-frow t-" + f.t} role="row">
                    <code className="path" role="cell">
                      {f.path}
                    </code>
                    <code className="a" role="cell">
                      {"a" in f ? f.a : <em>{t("consul.kv.cmp.notSet")}</em>}
                    </code>
                    <code className="b" role="cell">
                      {"b" in f ? f.b : <em>{t("consul.kv.cmp.notSet")}</em>}
                    </code>
                    <span className="tag" role="cell">
                      {t(FIELD_TAG[f.t])}
                    </span>
                  </div>
                ))}
              </div>
            ) : (
              <div className="ckv-empty small">
                <Icon name="check_circle" size={24} />
                <b>{t("consul.kv.cmp.allMatch")}</b>
                <span>{t("consul.kv.cmp.allMatchHint")}</span>
              </div>
            )
          ) : (
            <div className="ckv-cmp-lines" role="table" aria-label={t("consul.kv.cmp.linesLabel")}>
              <div className="ckv-cmp-row head" role="row">
                <span />
                <span role="columnheader">{t("consul.kv.cmp.thisKey")}</span>
                <span />
                <span role="columnheader">{otherName}</span>
              </div>
              {shown.map((r, i) =>
                r.t === "gap" ? (
                  <button key={i} className="ckv-cmp-gap" onClick={() => setWhole(true)}>
                    {t("consul.kv.cmp.unchanged", { count: r.n })}
                  </button>
                ) : (
                  <div key={i} className={"ckv-cmp-row t-" + r.t} role="row">
                    <i>{"an" in r ? r.an : ""}</i>
                    <pre
                      className="a"
                      role="cell"
                      dangerouslySetInnerHTML={line("a" in r ? r.a : undefined)}
                    />
                    <i>{"bn" in r ? r.bn : ""}</i>
                    <pre
                      className="b"
                      role="cell"
                      dangerouslySetInnerHTML={line("b" in r ? r.b : undefined)}
                    />
                  </div>
                ),
              )}
            </div>
          )}
        </>
      )}

      <div className="ckv-edv-foot">
        <span className="ckv-foot-dim">{t("consul.kv.cmp.readsOnly")}</span>
        <div style={{ flex: 1 }} />
        <Btn variant="text" onClick={onClose}>
          {t("consul.kv.cmp.back")}
        </Btn>
        <Btn
          variant="tonal"
          icon="input"
          disabled={otherText === null || same || !canUse}
          onClick={() => otherText !== null && onUse(otherText)}
          title={t("consul.kv.cmp.useTitle")}
        >
          {t("consul.kv.cmp.use")}
        </Btn>
      </div>
    </div>
  );
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
