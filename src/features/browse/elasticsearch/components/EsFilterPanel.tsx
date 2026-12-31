// The filter builder of an Elasticsearch data view: the SQL view's panel
// (`browse/sql/components/FilterPanel`) with Elasticsearch's operators. Same
// markup and class names; full-text search is a condition on "any field", and
// the raw mode is Query DSL.
//
// Editing a row changes the draft only. Unticking or removing one applies at
// once; everything else waits for Apply or Enter.

import { useEffect, useRef, useState } from "react";

import { useT } from "../../../../shared/i18n/useT";
import { Btn } from "../../../../shared/ui/Btn";
import { Icon } from "../../../../shared/ui/Icon";
import { Select } from "../../../../shared/ui/Select";
import { highlightJSON } from "../../shared/jsonCell";
import type { FieldInfo, JsonObject } from "../api";
import { ANY, condReady, newCond, opLabel, opNeedsValue, opsFor, withCol } from "../filter";
import type { Cond, Op } from "../filter";
import type { DocsState } from "../workspaceTabs";

export function EsFilterPanel({
  fields,
  state,
  problem,
  dirty,
  path,
  body,
  onChange,
  onApply,
  onClear,
  onCopy,
}: {
  fields: FieldInfo[];
  state: DocsState;
  /** Why the Query DSL cannot be applied, or null. */
  problem: string | null;
  /** The draft differs from what is applied. */
  dirty: boolean;
  /** Where the request goes, for the preview. */
  path: string;
  /** The request Apply would send. */
  body: JsonObject;
  onChange: (patch: Partial<DocsState>) => void;
  /** Apply the draft; with a list, those conditions instead. */
  onApply: (conds?: Cond[]) => void;
  onClear: () => void;
  /** Copy the request as curl. */
  onCopy: () => void;
}) {
  const t = useT();
  const { conds, mode, raw, pendingSort: sort, filtersOpen: open } = state;
  const [peek, setPeek] = useState(false);
  const leaf = fields.filter((f) => !f.group);
  const builder = mode === "builder";

  const update = (id: string, change: (c: Cond) => Cond) =>
    conds.map((c) => (c.id === id ? change(c) : c));
  const remove = (id: string) => {
    const rest = conds.filter((c) => c.id !== id);
    onApply(rest.length ? rest : [newCond()]);
  };
  const add = () => {
    const first = leaf[0];
    const over = first ? { col: first.path, op: opsFor(first.path, fields)[0]! } : {};
    onChange({ conds: [...conds, newCond(over)] });
  };

  // Put the caret where the user came to type, each time the panel opens and
  // not when a tab left open is shown again. As in the SQL panel.
  const root = useRef<HTMLDivElement>(null);
  const wasOpen = useRef(open);
  useEffect(() => {
    const opened = open && !wasOpen.current;
    wasOpen.current = open;
    if (!opened) return;
    const target = root.current?.querySelector<HTMLElement>(".where-input, .filter-value");
    target?.focus();
    if (target instanceof HTMLInputElement && target.value !== "") target.select();
  }, [open]);

  return (
    <div className={"filter-panel" + (open ? "" : " hidden")} ref={root}>
      {builder ? (
        <div className="filter-rows">
          {conds.map((c, i) => (
            <div className={"filter-row" + (c.enabled ? "" : " disabled")} key={c.id}>
              <span className="filter-and">{i === 0 ? "WHERE" : "AND"}</span>
              <label
                className="filter-check"
                title={t(c.enabled ? "flt.condActive" : "flt.condSkipped")}
              >
                <input
                  type="checkbox"
                  checked={c.enabled}
                  onChange={(e) =>
                    onApply(update(c.id, (x) => ({ ...x, enabled: e.target.checked })))
                  }
                />
                <span className={"filter-checkbox" + (c.enabled ? " on" : "")}>
                  {c.enabled ? <Icon name="check" size={12} /> : null}
                </span>
              </label>
              <Select
                className="filter-select"
                aria-label={t("elastic.flt.field")}
                value={c.col}
                options={[
                  { value: ANY, label: t("elastic.flt.any") },
                  ...leaf.map((f) => ({ value: f.path, label: f.path })),
                ]}
                onChange={(v) => onChange({ conds: update(c.id, (x) => withCol(x, v, fields)) })}
              />
              <Select
                className="filter-select filter-op"
                aria-label={t("flt.opAria")}
                value={c.op}
                options={opsFor(c.col, fields).map((o) => ({ value: o, label: opLabel(o) }))}
                onChange={(v) =>
                  onChange({ conds: update(c.id, (x) => ({ ...x, op: v as Op, zoom: false })) })
                }
              />
              {opNeedsValue(c.op) ? (
                <input
                  className={
                    "filter-value" +
                    (c.enabled && c.value.trim() !== "" && !condReady(c) ? " error" : "")
                  }
                  aria-label={t("flt.valueAria")}
                  aria-invalid={c.value.trim() !== "" && c.enabled && !condReady(c)}
                  spellCheck={false}
                  value={c.value}
                  placeholder={
                    c.col === ANY
                      ? t("elastic.flt.anyPlaceholder")
                      : c.op === "in"
                        ? t("flt.listPlaceholder")
                        : c.op === "last"
                          ? "15m, 24h, 7d"
                          : t("flt.valuePlaceholder")
                  }
                  onChange={(e) => {
                    const value = e.target.value;
                    onChange({ conds: update(c.id, (x) => ({ ...x, value, zoom: false })) });
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") onApply();
                  }}
                />
              ) : (
                <span className="filter-novalue" />
              )}
              <button
                type="button"
                className="saved-del"
                title={t("flt.removeCond")}
                aria-label={t("flt.removeCond")}
                onClick={() => remove(c.id)}
              >
                <Icon name="close" size={13} />
              </button>
            </div>
          ))}
        </div>
      ) : (
        <div className="filter-raw-row es-raw-row">
          <span className="where-label">QUERY</span>
          <textarea
            className={"where-input es-raw" + (problem ? " error" : "")}
            aria-label="Query DSL"
            aria-invalid={problem !== null}
            spellCheck={false}
            value={raw}
            placeholder={'{ "bool": { "filter": [ { "term": { "status": "pending" } } ] } }'}
            onChange={(e) => onChange({ raw: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                onApply();
              }
            }}
          />
        </div>
      )}

      <div className="filter-foot">
        {builder ? (
          <button type="button" className="filter-add" onClick={add}>
            <Icon name="add" size={14} /> {t("flt.addCondition")}
          </button>
        ) : null}
        <button
          type="button"
          className="filter-rawtoggle"
          onClick={() =>
            onChange(
              builder
                ? {
                    mode: "raw",
                    raw: JSON.stringify(body.query ?? { match_all: {} }, null, 2),
                  }
                : { mode: "builder" },
            )
          }
        >
          <Icon name={builder ? "code" : "tune"} size={13} />
          {t(builder ? "elastic.flt.editDsl" : "flt.useBuilder")}
        </button>
        <button
          type="button"
          className={"filter-rawtoggle" + (peek ? " on" : "")}
          aria-expanded={peek}
          onClick={() => setPeek((p) => !p)}
          title={t("elastic.flt.previewTitle")}
        >
          <Icon name="preview" size={13} />
          {t(peek ? "flt.hideQuery" : "flt.showQuery")}
        </button>
        <div className="filter-orderlimit">
          <Icon name="swap_vert" size={13} style={{ color: "var(--text-faint)" }} />
          <Select
            className="filter-select filter-ol-col"
            aria-label={t("elastic.flt.orderBy")}
            value={sort?.path ?? ""}
            options={[
              { value: "", label: t("flt.noOrder") },
              ...leaf.filter((f) => f.sortable).map((f) => ({ value: f.path, label: f.path })),
            ]}
            onChange={(path) =>
              onChange({ pendingSort: path ? { path, dir: sort?.dir ?? "asc" } : null })
            }
          />
          <button
            type="button"
            className="filter-ol-dir"
            disabled={!sort}
            title={t("flt.toggleDir")}
            onClick={() =>
              sort &&
              onChange({ pendingSort: { ...sort, dir: sort.dir === "desc" ? "asc" : "desc" } })
            }
          >
            {sort?.dir === "desc" ? "DESC" : "ASC"}
          </button>
        </div>
        <div style={{ flex: 1 }} />
        {problem ? (
          <span className="filter-err-inline" role="alert">
            <Icon name="error" size={13} /> {problem}
          </span>
        ) : builder ? (
          <span className="filter-count-note">
            {t("flt.activeNote", { active: conds.filter(condReady).length, total: conds.length })}
          </span>
        ) : null}
        <Btn variant="text" small onClick={onClear}>
          {t("elastic.clear")}
        </Btn>
        <Btn
          variant={dirty ? "filled" : "tonal"}
          icon="check"
          small
          disabled={problem !== null}
          onClick={() => onApply()}
        >
          {t("common.apply")}
        </Btn>
      </div>

      {peek ? (
        <div className="filter-sqlpeek">
          <span className="filter-sqlpeek-label">
            {t("elastic.flt.generated")} · POST {path}
          </span>
          <pre
            className="filter-sqlpeek-code"
            // `highlightJSON` escapes the text before it adds its spans.
            dangerouslySetInnerHTML={{ __html: highlightJSON(JSON.stringify(body, null, 2)) }}
          />
          <button
            type="button"
            className="filter-sqlpeek-copy"
            title={t("elastic.flt.copyCurl")}
            aria-label={t("elastic.flt.copyCurl")}
            onClick={onCopy}
          >
            <Icon name="content_copy" size={13} />
          </button>
        </div>
      ) : null}
    </div>
  );
}
