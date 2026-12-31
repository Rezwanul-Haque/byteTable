// Agent activity (ADR-0055): every call an agent made on this connection,
// newest first, including refused ones — what it sent and what it got back.
//
// The entries are written by another process (the `bytetable mcp` server), so
// the tab polls the log while it is mounted rather than waiting for an event.
// The layout is the change history's (`.ul-*`): a list on the left, the
// selected entry's detail on the right.

import { useEffect, useMemo, useState, type ReactNode } from "react";

import { fmtNumber } from "../../../shared/i18n";
import { useT } from "../../../shared/i18n/useT";
import type { Engine, Env } from "../../../shared/types";
import { Icon } from "../../../shared/ui/Icon";
import { IconBtn } from "../../../shared/ui/IconBtn";
import { useToast } from "../../../shared/ui/toastContext";
import { dayOf, timeOf } from "../../change_history/model";
import { useConnectionsStore } from "../../connections/state";
import { useSettingsStore } from "../../settings/state";
import type { Workspace } from "../../workspaces/types";
import type { ActivityEntry } from "../api";
import { cellText, effectiveLevel, entriesFor, matches, titleOf } from "../levels";
import { useAgentAccessStore } from "../state";
import { AgentAlphaTag, AgentLevelSelect } from "./AgentBits";
import "../../change_history/components/ChangeHistoryTab.css";
import "./AgentAccess.css";

/** How often the log is re-read while the tab is open. */
const POLL_MS = 3000;

const BADGE = {
  refused: "agents.badge.refused",
  failed: "agents.badge.failed",
  approved: "agents.badge.approved",
  denied: "agents.badge.denied",
} as const;

/** The activity as a workspace tab. */
export function AgentActivityTab({ workspace }: { workspace: Workspace }) {
  const openSettings = useSettingsStore((s) => s.openSettings);
  return (
    <AgentActivity connection={workspace.saved} onOpenSettings={() => openSettings("agents")} />
  );
}

/** One connection's activity, or every call for `null`, wherever it is shown. */
export function AgentActivity({
  connection,
  onOpenSettings,
  trailing,
}: {
  connection: { id: string; name: string; env: Env; engine: Engine; readOnly?: boolean } | null;
  onOpenSettings: () => void;
  /** After the header's own controls: the dialog's close button. */
  trailing?: ReactNode;
}) {
  const t = useT();
  const toast = useToast();
  const mcpOn = useSettingsStore((s) => s.settings.mcpOn);
  const mcpWrites = useSettingsStore((s) => s.settings.mcpWrites);
  const all = useAgentAccessStore((s) => s.entries);
  const stored = useAgentAccessStore((s) => (connection ? s.levels[connection.id] : undefined));
  const loadActivity = useAgentAccessStore((s) => s.loadActivity);
  const loadLevels = useAgentAccessStore((s) => s.loadLevels);
  const clearActivity = useAgentAccessStore((s) => s.clearActivity);
  const [q, setQ] = useState("");
  const [sel, setSel] = useState<string | null>(null);
  const [armClear, setArmClear] = useState(false);

  useEffect(() => {
    void loadLevels();
    void loadActivity();
    const timer = window.setInterval(() => void loadActivity(), POLL_MS);
    return () => window.clearInterval(timer);
  }, [loadActivity, loadLevels]);

  const saved = useConnectionsStore((s) => s.savedConnections);
  const connectionId = connection?.id ?? null;

  const mine = useMemo(() => entriesFor(all ?? [], connectionId), [all, connectionId]);
  const shown = useMemo(() => mine.filter((e) => matches(e, q)), [mine, q]);
  const groups = useMemo(() => {
    const out: { day: string; items: ActivityEntry[] }[] = [];
    for (const e of shown) {
      const day = dayOf(e.at);
      const last = out[out.length - 1];
      if (last && last.day === day) last.items.push(e);
      else out.push({ day, items: [e] });
    }
    return out;
  }, [shown]);
  const current = shown.find((e) => e.id === sel) ?? shown[0] ?? null;

  const level = connection
    ? effectiveLevel(
        stored,
        connection.env,
        connection.engine,
        { mcpOn, mcpWrites },
        connection.readOnly,
      )
    : null;
  /** Which connection a call was for. Said only in the full list. */
  const whereOf = (e: ActivityEntry): string | null => {
    if (connection || e.connectionId === undefined) return null;
    return saved.find((c) => c.id === e.connectionId)?.name ?? t("agents.all.deleted");
  };
  const titleText = (e: ActivityEntry) => {
    const title = titleOf(e);
    return t(title.key, title.vars);
  };

  return (
    <div className="ul agt">
      <div className="ul-head">
        <Icon name="smart_toy" size={18} style={{ color: "var(--accent)" }} />
        <div className="ul-head-t">
          <b>
            {t("agents.tabTitle")}
            <AgentAlphaTag />
          </b>
          <span>
            {connection ? (
              <>
                {t("agents.head.sub")} <span className="mono">{connection.name}</span>
              </>
            ) : (
              t("agents.all.sub")
            )}
          </span>
        </div>
        <div style={{ flex: 1 }} />
        <label className="ul-search">
          <Icon name="search" size={14} />
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder={t("agents.search")}
            aria-label={t("agents.searchLabel")}
          />
        </label>
        {connection ? (
          <>
            <span className="agt-may">{t("agents.may")}</span>
            <AgentLevelSelect connection={connection} />
          </>
        ) : null}
        <IconBtn
          icon="settings"
          size={16}
          title={t("agents.settingsHint")}
          onClick={onOpenSettings}
        />
        {trailing}
      </div>

      {!mcpOn ? (
        <div className="ul-paused" role="status">
          <Icon name="smart_toy" size={16} />
          <span>{t("agents.banner.off")}</span>
          <button type="button" onClick={onOpenSettings}>
            {t("agents.banner.setUp")}
          </button>
        </div>
      ) : level === "off" ? (
        <div className="ul-paused" role="status">
          <Icon name="visibility_off" size={16} />
          <span>{t("agents.banner.notShared")}</span>
        </div>
      ) : null}

      {all && mine.length === 0 ? (
        <div className="ul-empty">
          <Icon name="smart_toy" size={30} />
          <div>{t(connection ? "agents.empty.title" : "agents.all.empty")}</div>
          <p>{t("agents.empty.body")}</p>
        </div>
      ) : (
        <div className="ul-body">
          <div className="ul-list" role="listbox" aria-label={t("agents.listLabel")}>
            {groups.map((g) => (
              <div key={g.day} role="presentation">
                <div className="ul-day">{g.day}</div>
                {g.items.map((e) => {
                  const on = current?.id === e.id;
                  const masked = e.sent?.maskedColumns.length ?? 0;
                  return (
                    <button
                      type="button"
                      key={e.id}
                      role="option"
                      aria-selected={on}
                      className={"ul-item" + (on ? " on" : "")}
                      onClick={() => setSel(e.id)}
                    >
                      <span className="ul-item-time">{timeOf(e.at)}</span>
                      <span className="ul-item-main">
                        <span className="ul-item-title">{titleText(e)}</span>
                        <span className="ul-item-sub">
                          <span className="agt-tool">{e.tool}</span>
                          <span>{e.agent}</span>
                          {whereOf(e) ? <span>{whereOf(e)}</span> : null}
                          {e.outcome !== "ok" ? (
                            <span className={"ul-badge agt-" + e.outcome}>
                              {t(BADGE[e.outcome])}
                            </span>
                          ) : null}
                          {masked ? (
                            <span
                              className="agt-masked-n"
                              title={t("agents.maskedCount", { count: masked })}
                            >
                              <Icon name="visibility_off" size={11} /> {masked}
                            </span>
                          ) : null}
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>
            ))}
            {all && mine.length > 0 && shown.length === 0 ? (
              <div className="ul-nomatch">{t("agents.noMatch", { q })}</div>
            ) : null}
          </div>
          {current ? (
            <AgentDetail
              key={current.id}
              entry={current}
              title={titleText(current)}
              where={whereOf(current)}
            />
          ) : (
            <div className="ul-detail" />
          )}
        </div>
      )}

      <div className="ul-foot">
        <Icon name="laptop_mac" size={13} />
        <span className="ul-foot-note">{t("agents.foot")}</span>
        {mine.length > 0 ? (
          armClear ? (
            <>
              <span>{t("agents.clear.confirm", { n: fmtNumber(mine.length) })}</span>
              <button type="button" onClick={() => setArmClear(false)}>
                {t("common.cancel")}
              </button>
              <button
                type="button"
                className="danger"
                onClick={() => {
                  void clearActivity(connectionId).then(() => {
                    setArmClear(false);
                    toast(t("agents.clear.done"), "ok");
                  });
                }}
              >
                {t("agents.clear.go")}
              </button>
            </>
          ) : (
            <button type="button" onClick={() => setArmClear(true)}>
              {t("agents.clear.open")}
            </button>
          )
        ) : null}
      </div>
    </div>
  );
}

function AgentDetail({
  entry,
  title,
  where,
}: {
  entry: ActivityEntry;
  title: string;
  /** The connection's name, when the list mixes several. */
  where: string | null;
}) {
  const t = useT();
  const sent = entry.sent;
  const masked = new Set(sent?.maskedColumns ?? []);
  return (
    <div className="ul-detail agt-detail">
      <div className="ul-d-head">
        <h3>{title}</h3>
        <div className="ul-d-meta">
          <span>
            {dayOf(entry.at)} {timeOf(entry.at)}
          </span>
          <span>{entry.agent}</span>
          <span className="agt-tool">{entry.tool}</span>
          {where ? <span>{where}</span> : null}
          {entry.schema ? <span>{entry.schema}</span> : null}
          <span>{t("agents.detail.ms", { n: fmtNumber(entry.elapsedMs) })}</span>
        </div>
      </div>

      {entry.request ? (
        <section className="ul-block">
          <div className="ul-block-h">{t("agents.detail.sent")}</div>
          <pre className="ul-sql">{entry.request}</pre>
        </section>
      ) : null}

      {entry.why ? (
        <section className="ul-block">
          <div className="ul-block-h">{t("agents.detail.why")}</div>
          <blockquote className="agt-approve-reason">{entry.why}</blockquote>
        </section>
      ) : null}

      {entry.outcome === "refused" || entry.outcome === "failed" ? (
        <div className={"agt-stopped " + entry.outcome} role="alert">
          <Icon name={entry.outcome === "refused" ? "block" : "error"} size={16} />
          <div>
            <b>
              {t(entry.outcome === "refused" ? "agents.detail.refused" : "agents.detail.failed")}
            </b>
            <span>{entry.reason}</span>
          </div>
        </div>
      ) : null}
      {entry.outcome === "approved" ? (
        <div className="agt-stopped approved">
          <Icon name="check_circle" size={16} />
          <div>
            <b>{t("agents.detail.approved")}</b>
            <span>{t("agents.detail.approvedRows", { count: entry.rows ?? 0 })}</span>
          </div>
        </div>
      ) : null}
      {entry.outcome === "denied" ? (
        <div className="agt-stopped denied">
          <Icon name="block" size={16} />
          <div>
            <b>{t("agents.detail.denied")}</b>
            <span>{t("agents.detail.deniedNote")}</span>
          </div>
        </div>
      ) : null}

      {entry.outcome === "ok" && entry.planOnly ? (
        <p className="agt-note">{t("agents.detail.planOnly")}</p>
      ) : null}

      {sent ? (
        <section className="ul-block">
          <div className="ul-block-h">{t("agents.detail.gotBack")}</div>
          <p className="agt-note">
            {t(sent.truncated ? "agents.detail.rowsCapped" : "agents.detail.rows", {
              count: sent.rowCount,
            })}
            {masked.size ? " " + t("agents.detail.masked", { cols: [...masked].join(", ") }) : ""}
          </p>
          {sent.sample.length ? (
            <div className="agt-sample-wrap">
              <table className="agt-sample">
                <thead>
                  <tr>
                    {sent.columns.map((c, i) => (
                      <th key={i} className={masked.has(c) ? "masked" : undefined}>
                        {c}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {sent.sample.map((row, r) => (
                    <tr key={r}>
                      {row.map((cell, i) => (
                        <td
                          key={i}
                          className={
                            cell === null
                              ? "null"
                              : masked.has(sent.columns[i] ?? "")
                                ? "masked"
                                : undefined
                          }
                        >
                          {cellText(cell)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
          {sent.rowCount > sent.sample.length ? (
            <p className="agt-note">
              {t("agents.detail.sampleNote", { shown: sent.sample.length })}
            </p>
          ) : null}
        </section>
      ) : null}

      {entry.outcome === "ok" && entry.names?.length ? (
        <section className="ul-block">
          <div className="ul-block-h">{t("agents.detail.names")}</div>
          <div className="agt-names">
            {entry.names.map((n, i) => (
              <span key={i} className="ul-chip">
                {n}
              </span>
            ))}
          </div>
          <p className="agt-note">{t("agents.detail.noRows")}</p>
        </section>
      ) : null}
    </div>
  );
}
