// Copy to local: pick a few rows, see which others must come with them, replace
// sensitive values, and write the result into a database on the user's side.
// The rules that matter are enforced in the backend; this shows them.

import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { appErrorMessage } from "../../../shared/api/error";
import { fmtNumber, type StringKey } from "../../../shared/i18n";
import { useT } from "../../../shared/i18n/useT";
import { Btn } from "../../../shared/ui/Btn";
import { ENGINE_META } from "../../../shared/ui/engineMeta";
import { EnvTag } from "../../../shared/ui/EnvTag";
import { Icon } from "../../../shared/ui/Icon";
import { Select } from "../../../shared/ui/Select";
import { useToast } from "../../../shared/ui/toastContext";
import { maskText, useMask } from "../../masking/state";
import { useConnectionsStore } from "../../connections/state";
import type { Tab, Workspace } from "../../workspaces/types";
import {
  subsetDestination,
  subsetDestinations,
  subsetPlan,
  subsetTables,
  type Destination,
  type DestinationView,
  type Kind,
  type PlanColumn,
  type PlanView,
  type Role,
  type Rule,
  type TableChoice,
} from "../api";
import {
  afterOf,
  BIG_READ,
  columnId,
  firstRoot,
  PER_TABLE,
  ruleOf,
  selectionOf,
  shownKinds,
  summarise,
  TAKE,
} from "../model";
import { EMPTY, useSubsetStore } from "../state";
import { NewDatabase } from "./NewDatabase";
import "../../change_history/components/ChangeHistoryTab.css"; // .ul-head
import "../../settings/components/SettingsModal.css"; // .set-seg / .set-switch
import "./SubsetTab.css";

type SubsetTabModel = Extract<Tab, { kind: "subset" }>;

const ROLE: Record<Role, { key: StringKey; icon: string }> = {
  root: { key: "subset.role.root", icon: "flag" },
  parent: { key: "subset.role.parent", icon: "link" },
  child: { key: "subset.role.child", icon: "subdirectory_arrow_right" },
  table: { key: "subset.role.table", icon: "table" },
};

const KIND: Record<Kind, StringKey> = {
  email: "subset.kind.email",
  phone: "subset.kind.phone",
  secret: "subset.kind.secret",
  person: "subset.kind.person",
  custom: "subset.kind.custom",
};

/** The dropdown entry that makes a destination instead of naming one. */
const NEW = "new-database";

/** Typing in the condition box waits this long before asking the database. */
const DEBOUNCE_MS = 350;

const show = (v: string | null): string => (v === null ? "NULL" : v);

function Step({
  n,
  title,
  sub,
  right,
  children,
}: {
  n: ReactNode;
  title: string;
  sub: string;
  right?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="sb-step">
      <div className="sb-step-h">
        <span className="sb-num">{n}</span>
        <div>
          <b>{title}</b>
          <span>{sub}</span>
        </div>
        {right ? <div className="sb-step-r">{right}</div> : null}
      </div>
      <div className="sb-step-b">{children}</div>
    </section>
  );
}

function Seg<T extends string | number>({
  value,
  options,
  label,
  onChange,
}: {
  value: T;
  options: readonly { value: T; label: string }[];
  label: string;
  onChange: (v: T) => void;
}) {
  return (
    <div className="set-seg" role="group" aria-label={label}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          className={"set-seg-btn" + (value === o.value ? " active" : "")}
          aria-pressed={value === o.value}
          onClick={() => onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function SubsetTab({ workspace, tab }: { workspace: Workspace; tab: SubsetTabModel }) {
  const t = useT();
  const toast = useToast();
  // On-screen masking applies to the samples and the written rows too.
  useMask();
  const { handleId, saved } = workspace;
  const { schema } = tab;
  const s = useSubsetStore((state) => state.sessions[tab.id]) ?? EMPTY;
  const store = useSubsetStore.getState();
  const change = (p: Partial<typeof s>) => store.change(tab.id, p);

  const [tables, setTables] = useState<TableChoice[] | null>(null);
  const [dests, setDests] = useState<Destination[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [plan, setPlan] = useState<PlanView | null>(null);
  const [planError, setPlanError] = useState<string | null>(null);
  const [planning, setPlanning] = useState(false);
  const [there, setThere] = useState<DestinationView | null>(null);
  const [thereError, setThereError] = useState<string | null>(null);
  const [making, setMaking] = useState(false);
  const [peek, setPeek] = useState<string | null>(null);

  // The tables, read again each time the tab opens, asks for another table or
  // moves to another schema.
  useEffect(() => {
    let live = true;
    setLoadError(null);
    Promise.all([subsetTables(handleId, schema), subsetDestinations(handleId, schema)])
      .then(([list, to]) => {
        if (!live) return;
        setTables(list);
        setDests(to);
        const { sessions, patch, change: reset } = useSubsetStore.getState();
        const now = sessions[tab.id] ?? EMPTY;
        const names = list.map((x) => x.name);
        if (!now.run && !names.includes(now.root)) {
          reset(tab.id, {
            root: firstRoot(names, tab.table),
            skip: [],
            rules: {},
            ack: false,
            asked: tab.nonce,
          });
        }
        if (!to.some((d) => d.id === now.destId)) patch(tab.id, { destId: to[0]?.id ?? "" });
      })
      .catch((err: unknown) => {
        if (live) setLoadError(appErrorMessage(err, t("subset.loadFailed")));
      });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [handleId, schema, tab.id, tab.nonce]);

  // "Copy schema to local…", and "Copy rows to local…" on a table while the tab
  // is already open. Handled
  // once per request, or coming back to the tab would undo a later choice.
  const nonce = tab.nonce;
  useEffect(() => {
    const now = useSubsetStore.getState().sessions[tab.id];
    if (now?.run || (now && now.asked === nonce)) return;
    if (tab.whole) {
      const from = now?.mode === "whole" ? null : { skip: [] };
      useSubsetStore
        .getState()
        .change(tab.id, { mode: "whole", ...from, ack: false, bulk: false, asked: nonce });
      return;
    }
    if (!tab.table || !now?.root) return;
    useSubsetStore.getState().change(tab.id, {
      root: tab.table,
      ...(now.mode === "whole" ? { mode: "latest" } : null),
      skip: [],
      rules: {},
      ack: false,
      bulk: false,
      asked: nonce,
    });
  }, [nonce, tab.id, tab.table, tab.whole]);

  const selection = useMemo(
    () =>
      selectionOf({
        root: s.root,
        mode: s.mode,
        take: s.take,
        where: s.where,
        skip: s.skip,
        perTable: s.perTable,
      }),
    [s.root, s.mode, s.take, s.where, s.skip, s.perTable],
  );
  useEffect(() => {
    setPlanError(null);
    if (!selection || !tables) {
      setPlan(null);
      setPlanning(false);
      return;
    }
    let live = true;
    setPlanning(true);
    const timer = setTimeout(
      () => {
        subsetPlan(handleId, schema, selection)
          .then((p) => {
            if (live) setPlan(p);
          })
          .catch((err: unknown) => {
            if (!live) return;
            setPlan(null);
            setPlanError(appErrorMessage(err, t("subset.planFailed")));
          })
          .finally(() => {
            if (live) setPlanning(false);
          });
      },
      selection.filter ? DEBOUNCE_MS : 0,
    );
    return () => {
      live = false;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [handleId, schema, selection, tables]);

  const ok = plan !== null && !plan.error;
  const names = ok ? plan.tables.map((x) => x.table).join("\n") : "";
  const doneAt = s.done;
  useEffect(() => {
    setThere(null);
    setThereError(null);
    if (!names || !s.destId) return;
    let live = true;
    subsetDestination(handleId, schema, s.destId, names.split("\n"))
      .then((v) => {
        if (live) setThere(v);
      })
      .catch((err: unknown) => {
        if (live) setThereError(appErrorMessage(err, t("subset.dest.failed")));
      });
    return () => {
      live = false;
    };
    // Read again after a copy: what is there has changed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [handleId, schema, s.destId, names, doneAt]);

  const columns = ok ? plan.columns : [];
  const { changed, kept, sensitive } = summarise(columns, s.rules);
  const shown = s.allCols ? columns : sensitive;
  const dest = dests?.find((d) => d.id === s.destId) ?? null;
  const full = there?.tables.filter((x) => x.rows > 0) ?? [];
  const lost = full.reduce((n, x) => n + x.rows, 0);
  const created = there?.tables.filter((x) => !x.exists) ?? [];
  const blockers = s.writeMode === "replace" ? (there?.blockers ?? []) : [];
  const needAck = saved.env === "production" && kept.length > 0;
  const whole = s.mode === "whole";
  const needBulk = ok && whole && s.perTable === 0 && plan.total > BIG_READ;
  const running = s.run !== null;
  const ready =
    ok &&
    !planning &&
    plan.total > 0 &&
    selection !== null &&
    dest !== null &&
    !making &&
    there !== null &&
    blockers.length === 0 &&
    (!needAck || s.ack) &&
    (!needBulk || s.bulk) &&
    !running;

  const rows = (count: number) => t("subset.rows", { count });
  const engine = (e: Destination["engine"]) => ENGINE_META[e].label;

  const error: string | null = !plan?.error
    ? planError
    : plan.error.code === "statement"
      ? t("subset.err.statement")
      : plan.error.code === "condition"
        ? plan.error.message
        : t(plan.error.partial ? "subset.err.tooBigPartial" : "subset.err.tooBig", {
            total: fmtNumber(plan.error.total),
            max: fmtNumber(plan.error.max),
          });

  /** A count, marked when it is the engine's estimate. */
  const about = (count: number) =>
    ok && plan.approximate ? t("subset.about", { rows: rows(count) }) : rows(count);

  const taken = s.perTable
    ? t("subset.why.some", { n: fmtNumber(s.perTable) })
    : t("subset.why.every");
  const why = (x: { role: Role; via: string }) =>
    x.role === "table"
      ? x.via
        ? taken + " · " + t("subset.why.locked", { via: x.via })
        : taken
      : x.role === "root"
        ? t(s.mode === "where" ? "subset.why.match" : "subset.why.newest")
        : x.role === "parent"
          ? t("subset.why.parent", { via: x.via })
          : t("subset.why.child", { via: x.via, root: s.root });

  const start = async () => {
    if (!ready || !selection || !dest) return;
    setPeek(null);
    const result = await store.copy(tab.id, {
      handleId,
      schema,
      destination: dest,
      selection,
      choices: {
        mode: s.writeMode,
        rules: s.rules,
        kinds: shownKinds(columns),
        acknowledged: s.ack,
      },
    });
    if (result) toast(t("subset.toast", { rows: rows(result.total), name: dest.name }), "ok");
  };

  const made = (d: Destination) => {
    setMaking(false);
    setDests((list) => [...(list ?? []), d]);
    change({ destId: d.id });
    // It is a saved connection like any other: the connect screen shows it.
    void useConnectionsStore.getState().load();
    toast(t("subset.new.done", { name: d.name }), "ok");
  };

  // The progress appears under step 4, often below the fold: show it when the
  // copy starts, and the outcome when it ends.
  const report = useRef<HTMLDivElement | null>(null);
  const runId = s.run?.id;
  const ended = s.done !== null || s.failed !== null;
  const watched = useRef(false);
  useEffect(() => {
    // Not for a result that was already there when the tab was opened again.
    if (runId) watched.current = true;
    if (!watched.current || (!runId && !ended)) return;
    if (ended) watched.current = false;
    report.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [runId, ended]);

  const setRule = (c: PlanColumn, rule: Rule) =>
    change({ rules: { ...s.rules, [columnId(c)]: rule }, ack: false });

  const toggle = (table: string, on: boolean) =>
    change({
      skip: on ? s.skip.filter((x) => x !== table) : [...s.skip, table],
      ack: false,
      bulk: false,
    });

  const left = plan?.offered.filter((o) => !o.on) ?? [];
  const progress = s.run?.tables ?? {};
  const resultTables = s.done
    ? s.done.tables.map((x) => x.table)
    : ok
      ? plan.tables.map((x) => x.table)
      : Object.keys(progress);
  const writing = Object.values(progress).find((p) => p.stage === "writing");

  return (
    <div className="sb">
      <div className="ul-head">
        <Icon name="move_down" size={18} style={{ color: "var(--accent)" }} />
        <div className="ul-head-t">
          <b>{t("subset.title")}</b>
          <span title={saved.name}>{t("subset.sub", { name: saved.name })}</span>
        </div>
        <div style={{ flex: 1 }} />
        <span className="sb-ro" title={t("subset.readsOnly.hint")}>
          <Icon name="lock" size={13} /> {t("subset.readsOnly")} <EnvTag env={saved.env} />
        </span>
      </div>

      <div className="sb-body">
        <div className="sb-col">
          <fieldset className="sb-lockable" disabled={running}>
            <Step n="1" title={t("subset.s1.title")} sub={t("subset.s1.sub")}>
              {loadError ? (
                <div className="sb-err" role="alert">
                  <Icon name="error" size={14} /> {loadError}
                </div>
              ) : tables && tables.length === 0 && !whole ? (
                <div className="sb-none">{t("subset.s1.noTables")}</div>
              ) : (
                <>
                  <div className="sb-start">
                    {whole ? null : (
                      <Select
                        className="sb-root"
                        value={s.root}
                        disabled={running || !tables}
                        aria-label={t("subset.s1.table")}
                        options={(tables ?? []).map((x) => ({
                          value: x.name,
                          label: x.rows === null ? x.name : x.name + " · " + rows(x.rows),
                        }))}
                        onChange={(root) =>
                          change({ root, skip: [], rules: {}, ack: false, bulk: false })
                        }
                      />
                    )}
                    <Seg
                      value={s.mode}
                      label={t("subset.s1.how")}
                      options={[
                        { value: "latest", label: t("subset.s1.newest") },
                        { value: "where", label: t("subset.s1.match") },
                        { value: "whole", label: t("subset.s1.whole") },
                      ]}
                      onChange={(mode) =>
                        change({
                          mode,
                          ack: false,
                          bulk: false,
                          // A table left out of one is not left out of the other.
                          ...(whole !== (mode === "whole") ? { skip: [] } : null),
                        })
                      }
                    />
                    {s.mode === "latest" ? (
                      <Seg
                        value={s.take}
                        label={t("subset.s1.many")}
                        options={TAKE.map((n) => ({ value: n as number, label: String(n) }))}
                        onChange={(take) => change({ take, ack: false })}
                      />
                    ) : null}
                    {whole ? (
                      <Seg
                        value={s.perTable}
                        label={t("subset.s1.perTable")}
                        options={PER_TABLE.map((n) => ({
                          value: n as number,
                          label: n ? fmtNumber(n) : t("subset.s1.all"),
                        }))}
                        onChange={(perTable) => change({ perTable, ack: false, bulk: false })}
                      />
                    ) : null}
                  </div>
                  {whole ? (
                    <div className="sb-hint">
                      <Icon name="info" size={13} />{" "}
                      {t(s.perTable ? "subset.s1.wholeSome" : "subset.s1.wholeAll")}
                    </div>
                  ) : null}
                  {s.mode === "where" ? (
                    <label className={"sb-where" + (error ? " bad" : "")}>
                      <span>WHERE</span>
                      <input
                        value={s.where}
                        spellCheck={false}
                        autoCapitalize="off"
                        autoComplete="off"
                        placeholder="status = 'pending'"
                        aria-label={t("subset.s1.condition")}
                        aria-invalid={!!error}
                        onChange={(e) => change({ where: e.target.value, ack: false })}
                      />
                      {ok && !planning ? (
                        <em>{t("subset.s1.matches", { count: plan.matched })}</em>
                      ) : null}
                    </label>
                  ) : null}
                  {error ? (
                    <div className="sb-err" role="alert">
                      <Icon name="error" size={14} /> {error}
                    </div>
                  ) : s.mode === "where" && !s.where.trim() ? (
                    <div className="sb-hint">
                      <Icon name="info" size={13} /> {t("subset.s1.write")}
                    </div>
                  ) : null}
                </>
              )}
            </Step>

            <Step
              n="2"
              title={t("subset.s2.title")}
              sub={t("subset.s2.sub")}
              right={
                ok ? (
                  <span className="sb-total">
                    {about(plan.total)} · {t("subset.tables", { count: plan.tables.length })}
                  </span>
                ) : null
              }
            >
              {ok || left.length || plan?.error?.code === "tooBig" ? (
                <div
                  className={"sb-tables" + (planning ? " stale" : "")}
                  role="table"
                  aria-label={t("subset.s2.title")}
                  aria-busy={planning}
                >
                  {/* Over the limit there is no plan, but its related tables
                      are still offered: leaving one out is the way back. */}
                  {(ok
                    ? plan.tables
                    : (plan?.offered ?? [])
                        .filter((o) => o.on && o.count > 0)
                        .map((o) => ({
                          ...o,
                          role: whole ? ("table" as const) : ("child" as const),
                        }))
                  ).map((x) => (
                    <div key={x.table} className={"sb-table r-" + x.role} role="row">
                      <span className="sb-role" role="cell">
                        <Icon name={ROLE[x.role].icon} size={13} /> {t(ROLE[x.role].key)}
                      </span>
                      <span className="sb-table-n" role="rowheader">
                        {x.table}
                      </span>
                      <span className="sb-table-why" role="cell" title={why(x)}>
                        {why(x)}
                      </span>
                      <span className="sb-table-c" role="cell">
                        {fmtNumber(x.count)}
                      </span>
                      <span className="sb-end" role="cell">
                        {x.role === "child" || (x.role === "table" && !x.via) ? (
                          <button
                            type="button"
                            className="set-switch on"
                            role="switch"
                            aria-checked="true"
                            aria-label={t("subset.include", { table: x.table })}
                            title={t(whole ? "subset.canLeaveTable" : "subset.canLeave")}
                            onClick={() => toggle(x.table, false)}
                          >
                            <span className="set-switch-knob" />
                          </button>
                        ) : (
                          <span
                            className="sb-lock"
                            title={t(x.role === "root" ? "subset.lock.root" : "subset.lock.parent")}
                          >
                            <Icon name="lock" size={13} />
                          </span>
                        )}
                      </span>
                    </div>
                  ))}
                  {left.map((o) => (
                    <div key={"off:" + o.table} className="sb-table off" role="row">
                      <span className="sb-role" role="cell">
                        <Icon name={whole ? "table" : "subdirectory_arrow_right"} size={13} />{" "}
                        {t("subset.role.off")}
                      </span>
                      <span className="sb-table-n" role="rowheader">
                        {o.table}
                      </span>
                      <span className="sb-table-why" role="cell">
                        {whole ? "" : t("subset.why.child", { via: o.via, root: s.root })}
                      </span>
                      <span className="sb-table-c" role="cell">
                        {fmtNumber(o.count)}
                      </span>
                      <span className="sb-end" role="cell">
                        <button
                          type="button"
                          className="set-switch"
                          role="switch"
                          aria-checked="false"
                          aria-label={t("subset.include", { table: o.table })}
                          onClick={() => toggle(o.table, true)}
                        >
                          <span className="set-switch-knob" />
                        </button>
                      </span>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="sb-none">
                  {planning ? (
                    <>
                      <span className="spinner" /> {t("subset.planning")}
                    </>
                  ) : (
                    t("subset.first")
                  )}
                </div>
              )}
              {needBulk ? (
                <div className="sb-keepwarn">
                  <Icon name="warning" size={15} />
                  <span>
                    {t("subset.bulk", { rows: about(plan.total), name: saved.name })}
                    <label>
                      <input
                        type="checkbox"
                        checked={s.bulk}
                        onChange={(e) => store.patch(tab.id, { bulk: e.target.checked })}
                      />{" "}
                      {t("subset.bulk.ok")}
                    </label>
                  </span>
                </div>
              ) : null}
              {ok && plan.unkeyed.length ? (
                <div className="sb-hint">
                  <Icon name="warning" size={13} />{" "}
                  {t("subset.unkeyed", { tables: plan.unkeyed.join(", ") })}
                </div>
              ) : null}
              {ok ? (
                <div className="sb-hint">
                  <Icon name="info" size={13} />{" "}
                  {t(whole ? "subset.s2.wholeHint" : "subset.s2.hint")}
                </div>
              ) : null}
            </Step>
          </fieldset>
        </div>

        <div className="sb-col">
          <fieldset className="sb-lockable" disabled={running}>
            <Step
              n="3"
              title={t("subset.s3.title")}
              sub={t("subset.s3.sub")}
              right={
                <label className="sb-all">
                  <input
                    type="checkbox"
                    checked={s.allCols}
                    onChange={(e) => store.patch(tab.id, { allCols: e.target.checked })}
                  />{" "}
                  {t("subset.s3.all")}
                </label>
              }
            >
              {shown.length ? (
                <div className="sb-cols" role="table" aria-label={t("subset.s3.table")}>
                  {shown.map((c) => {
                    const id = columnId(c);
                    const rule = ruleOf(c, s.rules);
                    const before = c.sample === null ? "NULL" : maskText(c.sample, c.col);
                    return (
                      <div
                        key={id}
                        className={
                          "sb-colrow" + (rule === "keep" ? (c.kind ? " warn" : " plain") : "")
                        }
                        role="row"
                      >
                        <span className="sb-colname" role="rowheader">
                          <i>{c.table}.</i>
                          {c.col}
                          {c.kind ? <em>{t(KIND[c.kind])}</em> : null}
                        </span>
                        <span className="sb-sample" role="cell">
                          <s title={before}>{before}</s>
                          {rule !== "keep" ? (
                            <>
                              <Icon name="arrow_forward" size={12} />
                              <b title={show(afterOf(c, rule))}>{show(afterOf(c, rule))}</b>
                            </>
                          ) : null}
                        </span>
                        <span className="sb-rule" role="cell">
                          <Select<Rule>
                            className="sel-block"
                            mono={false}
                            value={rule}
                            disabled={running}
                            aria-label={t("subset.s3.rule", { column: id })}
                            options={[
                              {
                                value: "fake",
                                label: t(c.fakeable ? "subset.rule.fake" : "subset.rule.fakeNot"),
                                disabled: !c.fakeable,
                              },
                              {
                                value: "blank",
                                label: t(c.required ? "subset.rule.blankNot" : "subset.rule.blank"),
                                disabled: c.required,
                              },
                              { value: "keep", label: t("subset.rule.keep") },
                            ]}
                            onChange={(v) => setRule(c, v)}
                          />
                        </span>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="sb-none">
                  {ok ? t("subset.s3.none") : planning ? t("subset.planning") : t("subset.first")}
                </div>
              )}
              {kept.length ? (
                <div className="sb-keepwarn">
                  <Icon name="warning" size={15} />
                  <span>
                    <b>{kept.map(columnId).join(", ")}</b> {t("subset.kept")}
                    {needAck ? (
                      <label>
                        <input
                          type="checkbox"
                          checked={s.ack}
                          onChange={(e) => store.patch(tab.id, { ack: e.target.checked })}
                        />{" "}
                        {t("subset.ack")}
                      </label>
                    ) : null}
                  </span>
                </div>
              ) : null}
              <div className="sb-hint">
                <Icon name="info" size={13} /> {t("subset.s3.hint")}
              </div>
            </Step>

            <Step n="4" title={t("subset.s4.title")} sub={t("subset.s4.sub")}>
              {making ? (
                <NewDatabase
                  handleId={handleId}
                  schema={schema}
                  sourceEngine={saved.engine}
                  onCreated={made}
                  onCancel={() => setMaking(false)}
                />
              ) : dests && dests.length === 0 ? (
                <div className="sb-none sb-none-act">
                  <span>{t("subset.s4.none")}</span>
                  <Btn small icon="add" onClick={() => setMaking(true)}>
                    {t("subset.new.item")}
                  </Btn>
                </div>
              ) : (
                <>
                  <div className="sb-dest">
                    <Select
                      className="sb-root"
                      value={s.destId}
                      disabled={running || !dests}
                      aria-label={t("subset.s4.dest")}
                      options={[
                        // Not before the list is in, or it would read as the choice.
                        ...(dests ? [{ value: NEW, label: "+ " + t("subset.new.item") }] : []),
                        ...(dests ?? []).map((d) => ({
                          value: d.id,
                          label: [d.name, engine(d.engine), d.env, d.schema].join(" · "),
                        })),
                      ]}
                      onChange={(v) => (v === NEW ? setMaking(true) : change({ destId: v }))}
                    />
                    <Seg
                      value={s.writeMode}
                      label={t("subset.s4.how")}
                      options={[
                        { value: "replace", label: t("subset.s4.replace") },
                        { value: "add", label: t("subset.s4.add") },
                      ]}
                      onChange={(writeMode) => change({ writeMode })}
                    />
                  </div>
                  {thereError ? (
                    <div className="sb-err" role="alert">
                      <Icon name="error" size={14} /> {thereError}
                    </div>
                  ) : null}
                  {ok && dest && !there && !thereError ? (
                    <div className="sb-destnote">
                      <span>
                        <i className="spinner" /> {t("subset.s4.looking", { name: dest.name })}
                      </span>
                    </div>
                  ) : null}
                  {ok && dest && there ? (
                    <div className="sb-destnote">
                      {blockers.map((b) => (
                        <span key={b.table + b.pointsAt} className="bad" role="alert">
                          <Icon name="block" size={13} />{" "}
                          {t("subset.s4.blocked", {
                            rows: rows(b.rows),
                            table: b.table,
                            target: b.pointsAt,
                          })}
                        </span>
                      ))}
                      {s.writeMode === "add" ? (
                        <span>
                          <Icon name="info" size={13} /> {t("subset.s4.skips", { name: dest.name })}
                        </span>
                      ) : lost ? (
                        <span className="warn">
                          <Icon name="warning" size={13} />{" "}
                          {t("subset.s4.empties", {
                            tables: full.map((x) => x.table).join(", "),
                            name: dest.name,
                            rows: rows(lost),
                          })}
                        </span>
                      ) : (
                        <span>
                          <Icon name="check" size={13} />{" "}
                          {t("subset.s4.empty", { name: dest.name })}
                        </span>
                      )}
                      {created.length ? (
                        <span>
                          <Icon name="add_box" size={13} />{" "}
                          {t("subset.s4.creates", {
                            tables: created.map((x) => x.table).join(", "),
                          })}
                        </span>
                      ) : null}
                      {there.missing.length ? (
                        <span className="warn">
                          <Icon name="warning" size={13} />{" "}
                          {t("subset.s4.missing", {
                            columns: there.missing.join(", "),
                            name: dest.name,
                          })}
                        </span>
                      ) : null}
                      {dest.engine !== saved.engine ? (
                        <span>
                          <Icon name="swap_horiz" size={13} />{" "}
                          {t("subset.s4.converts", {
                            from: engine(saved.engine),
                            to: engine(dest.engine),
                          })}
                        </span>
                      ) : null}
                    </div>
                  ) : null}
                </>
              )}
            </Step>
          </fieldset>

          <div className="sb-report" ref={report}>
            {s.failed ? (
              <div className="sb-verdict bad" role="alert">
                <Icon name="error" size={15} /> {s.failed}
              </div>
            ) : null}

            {running || s.done ? (
              <Step
                n={s.done ? <Icon name="check" size={13} /> : "…"}
                title={
                  s.done ? t("subset.done", { name: s.done.destination }) : t("subset.copyingTitle")
                }
                sub={
                  s.done
                    ? t("subset.done.sub", {
                        rows: rows(s.done.total),
                        columns: t("subset.columns", { count: s.done.masked }),
                      })
                    : t("subset.copyingSub")
                }
              >
                <div className="sb-prog">
                  {resultTables.map((name) => {
                    const p = progress[name];
                    const r = s.done?.tables.find((x) => x.table === name);
                    const done = r ?? (p?.stage === "done" ? p : null);
                    const active = !done && p !== undefined;
                    const open = r !== undefined && peek === name;
                    return (
                      <Fragment key={name}>
                        <button
                          type="button"
                          className={
                            "sb-prog-row" +
                            (done ? " ok" : active ? " on" : "") +
                            (open ? " open" : "")
                          }
                          disabled={!r}
                          aria-expanded={open}
                          title={r ? t("subset.peek") : undefined}
                          onClick={() => setPeek(open ? null : name)}
                        >
                          {done ? (
                            <Icon name="check_circle" size={15} />
                          ) : active ? (
                            <span className="spinner" />
                          ) : (
                            <Icon name="radio_button_unchecked" size={15} />
                          )}
                          <span className="sb-table-n">{name}</span>
                          <span className="sb-prog-c">
                            {done
                              ? rows(done.written) +
                                (done.skipped
                                  ? " · " + t("subset.already", { n: fmtNumber(done.skipped) })
                                  : "")
                              : active
                                ? (p.written ? rows(p.written) + " · " : "") +
                                  t(p.stage === "reading" ? "subset.reading" : "subset.writing")
                                : ""}
                          </span>
                          {r ? (
                            <Icon name={open ? "expand_less" : "expand_more"} size={16} />
                          ) : null}
                        </button>
                        {open && r.rows.length ? (
                          <div className="sb-peek">
                            <table>
                              <thead>
                                <tr>
                                  {r.columns.map((c) => (
                                    <th key={c} className={r.replaced.includes(c) ? "m" : ""}>
                                      {c}
                                    </th>
                                  ))}
                                </tr>
                              </thead>
                              <tbody>
                                {r.rows.map((row, i) => (
                                  <tr key={i}>
                                    {row.map((v, k) => {
                                      const c = r.columns[k] ?? "";
                                      const fake = r.replaced.includes(c);
                                      return (
                                        <td key={c} className={fake ? "sb-fake" : ""}>
                                          {fake || v === null ? show(v) : maskText(v, c)}
                                        </td>
                                      );
                                    })}
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                            <div className="sb-peek-note">
                              {t("subset.peek.note", {
                                n: fmtNumber(r.rows.length),
                                total: rows(r.written),
                              })}
                            </div>
                          </div>
                        ) : null}
                      </Fragment>
                    );
                  })}
                </div>
                {s.done ? (
                  <div className={"sb-verdict" + (s.done.broken ? " bad" : "")}>
                    <Icon name={s.done.broken ? "error" : "verified"} size={15} />{" "}
                    {s.done.broken
                      ? t("subset.broken", { count: s.done.broken })
                      : t("subset.checked")}
                  </div>
                ) : null}
              </Step>
            ) : null}
          </div>
          {/* One quiet voice for screen readers: the table being written, then
              the outcome and the check. */}
          <div className="sb-say" role="status" aria-live="polite">
            {s.done
              ? t("subset.done", { name: s.done.destination }) +
                ". " +
                (s.done.broken ? t("subset.broken", { count: s.done.broken }) : t("subset.checked"))
              : writing
                ? writing.table + ": " + t("subset.writing")
                : ""}
          </div>
        </div>
      </div>

      <div className="sb-foot">
        <span className="sb-sum">
          {ok ? (
            <>
              <b>{t("subset.sum", { rows: about(plan.total), count: plan.tables.length })}</b>
              <i>·</i>{" "}
              {changed.length
                ? t("subset.columns", { count: changed.length })
                : t("subset.nothingReplaced")}
              <i>·</i> <span className="mono">{saved.name}</span>{" "}
              <Icon name="arrow_forward" size={13} />{" "}
              <span className="mono">{dest ? dest.name : t("subset.noDest")}</span>
            </>
          ) : (
            <>
              <Icon name="info" size={14} /> {t("subset.finish")}
            </>
          )}
        </span>
        {needAck && !s.ack ? (
          <span className="sb-need">{t("subset.needAck")}</span>
        ) : needBulk && !s.bulk ? (
          <span className="sb-need">{t("subset.needBulk")}</span>
        ) : null}
        {running ? (
          <Btn
            variant="tonal"
            icon="stop"
            disabled={s.run?.stopping}
            onClick={() => store.stop(tab.id)}
          >
            {t(s.run?.stopping ? "subset.stopping" : "subset.stop")}
          </Btn>
        ) : null}
        <Btn variant="filled" icon="move_down" disabled={!ready} onClick={() => void start()}>
          {t(running ? "subset.copying" : s.done ? "subset.again" : "subset.copy")}
        </Btn>
      </div>
    </div>
  );
}
