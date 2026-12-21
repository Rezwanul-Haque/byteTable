// The Consul cluster views: nodes, health checks, intentions, sessions and
// ACL. Read-only. Each says so in place when the ACL token may not read it.

import { useMemo, useState } from "react";

import type { StringKey } from "../../../../shared/i18n";
import { useT } from "../../../../shared/i18n/useT";
import { Icon } from "../../../../shared/ui/Icon";
import { IconBtn } from "../../../../shared/ui/IconBtn";
import {
  consulAclPolicies,
  consulAclPolicy,
  consulAclTokens,
  consulChecks,
  consulIntentions,
  consulKvLocks,
  consulNodes,
  consulRaftPeers,
  consulSessions,
  type HealthCheck,
  type Intention,
  type NodeInfo,
  type RaftPeer,
} from "../api";
import {
  filterChecks,
  meshNames,
  resolveIntention,
  rollup,
  shortId,
  STATUS_COLOR,
  STATUS_ICON,
  type HealthFilter,
  type Resolution,
} from "../catalog";
import { useLoad } from "../hooks/useLoad";
import { CsCheck, CsDot, CsGate, CsStatusTag } from "./CsBits";

interface TabProps {
  handleId: string;
  dc: string | undefined;
  dcName: string;
  reloadKey: number;
}

/** The matrix stays readable up to about this many services a side. */
const MATRIX_MAX = 16;

// ---------------------------------------------------------------------------
// Nodes
// ---------------------------------------------------------------------------

export function ConsulNodesTab({ handleId, dc, dcName, reloadKey }: TabProps) {
  const t = useT();
  const loaded = useLoad(async () => {
    const [nodes, checks, peers] = await Promise.all([
      consulNodes(handleId, dc),
      consulChecks(handleId, dc),
      consulRaftPeers(handleId, dc).catch(() => null),
    ]);
    return { nodes, checks, peers };
  }, [handleId, dc, reloadKey]);

  return (
    <div className="cs-pane cs-scroll" data-screen-label={"Consul nodes: " + dcName}>
      <CsGate loaded={loaded} what={t("consul.what.nodes")}>
        {(d) => <NodesBody {...d} />}
      </CsGate>
    </div>
  );
}

function NodesBody({
  nodes,
  checks,
  peers,
}: {
  nodes: NodeInfo[];
  checks: HealthCheck[];
  peers: RaftPeer[] | null;
}) {
  const t = useT();
  const [sel, setSel] = useState<string | null>(null);
  const byNode = useMemo(() => {
    const map = new Map<string, HealthCheck[]>();
    for (const c of checks) {
      const list = map.get(c.node);
      if (list) list.push(c);
      else map.set(c.node, [c]);
    }
    return map;
  }, [checks]);
  const node = sel ? nodes.find((n) => n.name === sel) : undefined;
  const nodeChecks = node ? (byNode.get(node.name) ?? []) : [];
  const servers = nodes.filter((n) => n.role === "server").length;
  const clients = nodes.filter((n) => n.role === "client").length;

  return (
    <>
      <div className="cs-head">
        <Icon name="dns" size={15} style={{ color: "var(--accent)" }} />
        <h3>{t("consul.tab.nodes")}</h3>
        <span className="cs-head-note">
          {servers || clients
            ? t("consul.nodes.roles", { servers, clients })
            : t("consul.nodes.count", { count: nodes.length })}
        </span>
      </div>
      <div className="cs-cols">
        <div className="cs-card">
          <div className="cs-card-h">
            <Icon name="list" size={14} style={{ color: "var(--accent)" }} />{" "}
            {t("consul.nodes.catalog")}
            <span className="cs-card-note">{t("consul.nodes.catalogNote")}</span>
          </div>
          <table className="cs-table">
            <thead>
              <tr>
                <th>{t("consul.col.node")}</th>
                <th>{t("consul.col.address")}</th>
                <th>{t("consul.col.role")}</th>
                <th>{t("consul.col.health")}</th>
              </tr>
            </thead>
            <tbody>
              {nodes.map((n) => {
                const h = rollup(byNode.get(n.name) ?? []);
                const left = n.memberStatus !== undefined && n.memberStatus !== "alive";
                const bad = h.counts.warning + h.counts.critical;
                return (
                  <tr
                    key={n.name}
                    className={sel === n.name ? "sel" : ""}
                    aria-selected={sel === n.name}
                    tabIndex={0}
                    onClick={() => setSel(sel === n.name ? null : n.name)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") setSel(sel === n.name ? null : n.name);
                    }}
                  >
                    <td>
                      <div className="cs-svc-cell">
                        <CsDot status={left ? "critical" : h.status} />
                        {n.name}
                      </div>
                    </td>
                    <td className="cs-mono">{n.address}</td>
                    <td>
                      {n.role ? <span className={"cs-role r-" + n.role}>{n.role}</span> : null}
                    </td>
                    <td>
                      {left ? (
                        <CsStatusTag status="critical" label={n.memberStatus} />
                      ) : (
                        <CsStatusTag
                          status={h.status}
                          label={
                            bad
                              ? t("consul.nodes.failing", { count: bad })
                              : t("consul.nodes.passing")
                          }
                        />
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div className="cs-side">
          {node ? (
            <>
              <div className="cs-card">
                <div className="cs-card-h">
                  <Icon name="info" size={14} style={{ color: "var(--accent)" }} /> {node.name}
                </div>
                <div className="cs-kv-meta col">
                  <span>
                    {t("consul.nodes.id")} <b className="cs-mono">{shortId(node.id)}</b>
                  </span>
                  <span>
                    {t("consul.col.address")} <b className="cs-mono">{node.address}</b>
                  </span>
                  {node.version ? (
                    <span>
                      {t("consul.nodes.agent")} <b>{node.version}</b>
                    </span>
                  ) : null}
                  {node.memberStatus ? (
                    <span>
                      {t("consul.nodes.lan")} <b>{node.memberStatus}</b>
                    </span>
                  ) : null}
                  {Object.entries(node.meta).map(([k, v]) => (
                    <span key={k}>
                      {k} <b className="cs-mono">{v}</b>
                    </span>
                  ))}
                </div>
              </div>
              <div className="cs-card">
                <div className="cs-card-h">
                  <Icon name="monitor_heart" size={14} style={{ color: "var(--accent)" }} />{" "}
                  {t("consul.nodes.checks")}
                  <span className="cs-card-note">{nodeChecks.length}</span>
                </div>
                {nodeChecks.length ? (
                  nodeChecks.map((c) => <CsCheck key={c.id} check={c} meta={c.serviceName} />)
                ) : (
                  <div className="cs-empty">{t("consul.nodes.noChecks")}</div>
                )}
              </div>
            </>
          ) : (
            <div className="cs-card">
              <div className="cs-card-h">
                <Icon name="workspaces" size={14} style={{ color: "var(--accent)" }} />{" "}
                {t("consul.nodes.raft")}
              </div>
              {peers === null ? (
                <div className="cs-empty">{t("consul.nodes.raftUnreadable")}</div>
              ) : (
                <table className="cs-table">
                  <thead>
                    <tr>
                      <th>{t("consul.col.peer")}</th>
                      <th>{t("consul.col.address")}</th>
                      <th>{t("consul.col.role")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {peers.map((p) => (
                      <tr key={p.node + p.address}>
                        <td className="cs-mono">{p.node}</td>
                        <td className="cs-mono cs-dim">{p.address}</td>
                        <td>
                          <span className={"cs-role r-" + (p.leader ? "server" : "client")}>
                            {p.leader
                              ? t("consul.nodes.leader")
                              : p.voter
                                ? t("consul.nodes.follower")
                                : t("consul.nodes.nonVoter")}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          )}
        </div>
      </div>
    </>
  );
}

// ---------------------------------------------------------------------------
// Health checks
// ---------------------------------------------------------------------------

const HEALTH_FILTERS: readonly { v: HealthFilter; label: StringKey }[] = [
  { v: "failing", label: "consul.health.failing" },
  { v: "critical", label: "consul.health.critical" },
  { v: "warning", label: "consul.health.warning" },
  { v: "passing", label: "consul.health.passing" },
  { v: "any", label: "consul.health.all" },
];

export function ConsulHealthTab({
  handleId,
  dc,
  dcName,
  reloadKey,
  focus,
}: TabProps & { focus?: string }) {
  const t = useT();
  const loaded = useLoad(() => consulChecks(handleId, dc), [handleId, dc, reloadKey]);
  const [filter, setFilter] = useState<HealthFilter>(focus ? "any" : "failing");
  const [q, setQ] = useState(focus ?? "");

  return (
    <div className="cs-pane" data-screen-label={"Consul health: " + dcName}>
      <CsGate loaded={loaded} what={t("consul.what.checks")}>
        {(checks) => {
          const all = rollup(checks);
          const n: Record<HealthFilter, number> = {
            failing: all.counts.warning + all.counts.critical,
            critical: all.counts.critical,
            warning: all.counts.warning,
            passing: all.counts.passing,
            any: checks.length,
          };
          const rows = filterChecks(checks, filter, q);
          return (
            <>
              <div className="cs-bar">
                <div className="seg" role="group" aria-label={t("consul.health.filterLabel")}>
                  {HEALTH_FILTERS.map((o) => (
                    <button
                      key={o.v}
                      className={"seg-btn" + (filter === o.v ? " active" : "")}
                      aria-pressed={filter === o.v}
                      onClick={() => setFilter(o.v)}
                    >
                      {t(o.label)}
                      <em className="cs-seg-n">{n[o.v]}</em>
                    </button>
                  ))}
                </div>
                <label className="cs-search">
                  <Icon name="search" size={14} style={{ color: "var(--text-faint)" }} />
                  <input
                    placeholder={t("consul.health.search")}
                    aria-label={t("consul.health.search")}
                    value={q}
                    onChange={(e) => setQ(e.target.value)}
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
                <div style={{ flex: 1 }} />
                <span className="cs-bar-dim">
                  GET /v1/health/state/{filter === "failing" ? "any" : filter}
                </span>
              </div>
              <div className="cs-scroll" style={{ flex: 1, minHeight: 0 }}>
                <div className="cs-checklist">
                  {rows.map((c) => (
                    <div className={"cs-checkrow " + c.status} key={c.node + "/" + c.id}>
                      <Icon
                        name={STATUS_ICON[c.status]}
                        size={15}
                        style={{ color: STATUS_COLOR[c.status] }}
                      />
                      <div className="cs-checkrow-main">
                        <div className="cs-checkrow-t">
                          {c.name}
                          {c.serviceName ? (
                            <span className="cs-checkrow-svc">{c.serviceName}</span>
                          ) : null}
                          <span className="cs-checkrow-node">{c.node}</span>
                        </div>
                        {c.output ? <code className="cs-check-out">{c.output}</code> : null}
                        {c.notes ? <div className="cs-checkrow-note">{c.notes}</div> : null}
                      </div>
                      <div className="cs-checkrow-right">
                        <span className="cs-checkrow-type">
                          {[c.checkType, c.interval].filter(Boolean).join(" · ")}
                        </span>
                      </div>
                    </div>
                  ))}
                  {rows.length === 0 ? (
                    <div className="cs-empty">
                      {filter === "failing" && !q
                        ? t("consul.health.noneFailing")
                        : t("consul.health.noMatch")}
                    </div>
                  ) : null}
                </div>
              </div>
            </>
          );
        }}
      </CsGate>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Intentions
// ---------------------------------------------------------------------------

const WHY: Record<Resolution["why"], StringKey> = {
  none: "consul.int.why.none",
  default: "consul.int.why.default",
  wildcardSource: "consul.int.why.wildcardSource",
  wildcardDestination: "consul.int.why.wildcardDestination",
  explicit: "consul.int.why.explicit",
};

export function ConsulIntentionsTab({
  handleId,
  dc,
  dcName,
  reloadKey,
  focus,
  onOpenService,
}: TabProps & { focus?: string; onOpenService: (name: string) => void }) {
  const t = useT();
  const loaded = useLoad(() => consulIntentions(handleId, dc), [handleId, dc, reloadKey]);
  return (
    <div className="cs-pane cs-scroll" data-screen-label={"Consul intentions: " + dcName}>
      <CsGate loaded={loaded} what={t("consul.what.intentions")}>
        {(intentions) => (
          <IntentionsBody intentions={intentions} focus={focus} onOpenService={onOpenService} />
        )}
      </CsGate>
    </div>
  );
}

function IntentionsBody({
  intentions,
  focus,
  onOpenService,
}: {
  intentions: Intention[];
  focus?: string;
  onOpenService: (name: string) => void;
}) {
  const t = useT();
  const names = useMemo(() => meshNames(intentions), [intentions]);
  const shown = names.slice(0, MATRIX_MAX);
  const [sel, setSel] = useState<{ src: string; dst: string } | null>(() => {
    if (!focus || !names.includes(focus)) return null;
    const other = names.find((n) => n !== focus);
    return other ? { src: focus, dst: other } : null;
  });
  const detail = sel ? resolveIntention(intentions, sel.src, sel.dst) : null;
  const denies = intentions.filter((i) => i.action === "deny");
  const actionLabel = (a: Resolution["action"]) =>
    a === "allow"
      ? t("consul.int.allow")
      : a === "deny"
        ? t("consul.int.deny")
        : t("consul.int.l7");

  if (!intentions.length) {
    return (
      <>
        <div className="cs-head">
          <Icon name="shield" size={15} style={{ color: "var(--accent)" }} />
          <h3>{t("consul.tab.intentions")}</h3>
        </div>
        <div className="cs-empty">{t("consul.int.none")}</div>
      </>
    );
  }

  return (
    <>
      <div className="cs-head">
        <Icon name="shield" size={15} style={{ color: "var(--accent)" }} />
        <h3>{t("consul.tab.intentions")}</h3>
        <span className="cs-head-note">{t("consul.int.note")}</span>
      </div>

      {shown.length > 1 ? (
        <div className="cs-matrix-wrap">
          <div
            className="cs-matrix"
            style={{
              gridTemplateColumns: "124px repeat(" + shown.length + ", minmax(30px, 1fr))",
            }}
          >
            <div className="cs-mx-corner">
              <span>{t("consul.int.source")}</span>
              <i />
              <span>{t("consul.int.destination")}</span>
            </div>
            {shown.map((d) => (
              <div key={"h" + d} className="cs-mx-head">
                <span>{d}</span>
              </div>
            ))}
            {shown.map((src) => (
              <div key={src} style={{ display: "contents" }}>
                <button
                  className="cs-mx-row"
                  onClick={() => onOpenService(src)}
                  title={t("consul.int.openService", { name: src })}
                >
                  {src}
                </button>
                {shown.map((dst) => {
                  if (src === dst) {
                    return (
                      <span
                        key={dst}
                        className="cs-mx-cell self"
                        title={t("consul.int.self", { name: src })}
                      >
                        <span className="cs-mx-self">·</span>
                      </span>
                    );
                  }
                  const r = resolveIntention(intentions, src, dst);
                  const picked = sel?.src === src && sel.dst === dst;
                  const wild =
                    r.why === "wildcardSource" ||
                    r.why === "wildcardDestination" ||
                    r.why === "default";
                  return (
                    <button
                      key={dst}
                      className={
                        "cs-mx-cell a-" +
                        (r.action ?? "none") +
                        (wild ? " wild" : "") +
                        (picked ? " sel" : "")
                      }
                      aria-pressed={picked}
                      onClick={() => setSel({ src, dst })}
                      title={
                        src +
                        " → " +
                        dst +
                        " · " +
                        (r.rule ? actionLabel(r.action) : t("consul.int.noRule"))
                      }
                    >
                      {r.action ? (
                        <Icon name={r.action === "allow" ? "check" : "block"} size={12} />
                      ) : r.rule ? (
                        <Icon name="tune" size={12} />
                      ) : null}
                    </button>
                  );
                })}
              </div>
            ))}
          </div>
          <div className="cs-mx-legend">
            <span>
              <i className="a-allow" />
              {t("consul.int.legendAllow")}
            </span>
            <span>
              <i className="a-allow wild" />
              {t("consul.int.legendWild")}
            </span>
            <span>
              <i className="a-deny" />
              {t("consul.int.legendDeny")}
            </span>
            <span>
              <i className="self" />
              {t("consul.int.legendSelf")}
            </span>
          </div>
          {names.length > shown.length ? (
            <div className="cs-note-line">
              <Icon name="info" size={13} />
              {t("consul.int.matrixCut", { shown: shown.length, total: names.length })}
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="cs-cols">
        <div className="cs-card">
          <div className="cs-card-h">
            <Icon name="rule" size={14} style={{ color: "var(--accent)" }} />{" "}
            {t("consul.int.rules")}
            <span className="cs-card-note">{t("consul.int.rulesNote")}</span>
          </div>
          <table className="cs-table">
            <thead>
              <tr>
                <th>{t("consul.int.source")}</th>
                <th>{t("consul.int.destination")}</th>
                <th>{t("consul.col.action")}</th>
                <th className="num">{t("consul.col.precedence")}</th>
                <th>{t("consul.col.description")}</th>
              </tr>
            </thead>
            <tbody>
              {intentions.map((i) => (
                <tr
                  key={i.source + ">" + i.destination}
                  className={detail?.rule === i ? "sel" : ""}
                >
                  <td className="cs-mono">
                    {i.source === "*" ? <span className="cs-wild">*</span> : i.source}
                  </td>
                  <td className="cs-mono">
                    {i.destination === "*" ? <span className="cs-wild">*</span> : i.destination}
                  </td>
                  <td>
                    <span className={"cs-act " + (i.action ?? "l7")}>
                      {actionLabel(i.action ?? null)}
                    </span>
                  </td>
                  <td className="num cs-mono cs-dim">{i.precedence}</td>
                  <td className="cs-dim">{i.description}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="cs-side">
          <div className="cs-card">
            <div className="cs-card-h">
              <Icon name="policy" size={14} style={{ color: "var(--accent)" }} />{" "}
              {t("consul.int.check")}
            </div>
            {sel && detail ? (
              <>
                <div className="cs-authz">
                  <code>{sel.src}</code>
                  <Icon name="arrow_forward" size={14} style={{ color: "var(--text-faint)" }} />
                  <code>{sel.dst}</code>
                  {detail.rule ? (
                    <span className={"cs-act " + (detail.action ?? "l7")}>
                      {actionLabel(detail.action)}
                    </span>
                  ) : null}
                </div>
                <div className="cs-note-line">
                  <Icon name="info" size={13} />
                  {t(WHY[detail.why], { dst: sel.dst, src: sel.src })}
                </div>
                {detail.rule ? (
                  <code className="cs-kv-cmd" style={{ display: "block", marginTop: 8 }}>
                    {detail.rule.source} → {detail.rule.destination} · {actionLabel(detail.action)}{" "}
                    · {t("consul.int.precedence", { n: detail.rule.precedence })}
                  </code>
                ) : null}
                {detail.shadowed.length ? (
                  <div className="cs-shadow">
                    <span className="cs-shadow-l">{t("consul.int.shadowed")}</span>
                    {detail.shadowed.map((s) => (
                      <div key={s.source + ">" + s.destination}>
                        <code>
                          {s.source} → {s.destination}
                        </code>
                        <span className={"cs-act " + (s.action ?? "l7")}>
                          {actionLabel(s.action ?? null)}
                        </span>
                      </div>
                    ))}
                  </div>
                ) : null}
                <code className="cs-kv-cmd" style={{ display: "block", marginTop: 8 }}>
                  GET /v1/connect/intentions/check?source={sel.src}&amp;destination={sel.dst}
                </code>
              </>
            ) : (
              <div className="cs-empty">{t("consul.int.pick")}</div>
            )}
          </div>
          {denies.length ? (
            <div className="cs-card">
              <div className="cs-card-h">
                <Icon name="block" size={14} style={{ color: "var(--danger)" }} />{" "}
                {t("consul.int.denies")}
                <span className="cs-card-note">{denies.length}</span>
              </div>
              <div className="cs-denies">
                {denies.map((d) => (
                  <div className="cs-deny" key={d.source + ">" + d.destination}>
                    <Icon name="block" size={12} />
                    <code>
                      {d.source} → {d.destination}
                    </code>
                    <span>{d.description}</span>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </>
  );
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

export function ConsulSessionsTab({
  handleId,
  dc,
  dcName,
  reloadKey,
  onOpenKv,
}: TabProps & { onOpenKv: (key: string) => void }) {
  const t = useT();
  const loaded = useLoad(async () => {
    const sessions = await consulSessions(handleId, dc);
    // Which keys each session holds. Not worth failing the view for.
    const locks = sessions.length ? await consulKvLocks(handleId, dc).catch(() => []) : [];
    return { sessions, locks };
  }, [handleId, dc, reloadKey]);

  return (
    <div className="cs-pane cs-scroll" data-screen-label={"Consul sessions: " + dcName}>
      <CsGate loaded={loaded} what={t("consul.what.sessions")}>
        {({ sessions, locks }) => (
          <>
            <div className="cs-head">
              <Icon name="lock" size={15} style={{ color: "var(--accent)" }} />
              <h3>{t("consul.tab.sessions")}</h3>
              <span className="cs-head-note">{t("consul.sess.note")}</span>
            </div>
            {sessions.length ? (
              <div className="cs-sessions">
                {sessions.map((s) => {
                  const holds = locks.filter((l) => l.session === s.id).map((l) => l.key);
                  return (
                    <div className="cs-card cs-session" key={s.id}>
                      <div className="cs-card-h">
                        <Icon name="key" size={14} style={{ color: "var(--accent)" }} />{" "}
                        {s.name || t("consul.sess.unnamed")}
                        <span className="cs-card-note">{s.node}</span>
                      </div>
                      <div className="cs-kv-meta col">
                        <span>
                          {t("consul.sess.id")} <b className="cs-mono">{shortId(s.id)}</b>
                        </span>
                        <span>
                          {t("consul.sess.ttl")} <b>{s.ttl || t("consul.sess.noTtl")}</b>
                        </span>
                        <span>
                          {t("consul.sess.behavior")} <b>{s.behavior}</b>
                        </span>
                        {s.checks.length ? (
                          <span>
                            {t("consul.sess.checks")}{" "}
                            <b className="cs-mono">{s.checks.join(", ")}</b>
                          </span>
                        ) : null}
                      </div>
                      {holds.length ? (
                        <div className="cs-holds">
                          <span className="cs-holds-l">{t("consul.sess.holds")}</span>
                          {holds.map((k) => (
                            <button key={k} className="cs-hold" onClick={() => onOpenKv(k)}>
                              <Icon name="lock" size={11} />
                              <code>{k}</code>
                            </button>
                          ))}
                        </div>
                      ) : (
                        <div className="cs-note-line" style={{ margin: 0 }}>
                          <Icon name="info" size={13} />
                          {t(
                            s.behavior === "delete"
                              ? "consul.sess.holdsNoneDelete"
                              : "consul.sess.holdsNoneRelease",
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="cs-empty">{t("consul.sess.none", { dc: dcName })}</div>
            )}
          </>
        )}
      </CsGate>
    </div>
  );
}

// ---------------------------------------------------------------------------
// ACL
// ---------------------------------------------------------------------------

export function ConsulAclTab({ handleId, dc, dcName, reloadKey }: TabProps) {
  const t = useT();
  const loaded = useLoad(async () => {
    const [tokens, policies] = await Promise.all([
      consulAclTokens(handleId, dc),
      consulAclPolicies(handleId, dc),
    ]);
    return { tokens, policies };
  }, [handleId, dc, reloadKey]);
  const [sel, setSel] = useState<string | null>(null);
  const rules = useLoad(
    () => (sel ? consulAclPolicy(handleId, dc, sel) : Promise.resolve(null)),
    [handleId, dc, sel],
  );

  return (
    <div className="cs-pane cs-scroll" data-screen-label={"Consul ACL: " + dcName}>
      <CsGate loaded={loaded} what={t("consul.what.acl")}>
        {({ tokens, policies }) => {
          const idOf = (name: string) => policies.find((p) => p.name === name)?.id ?? null;
          return (
            <>
              <div className="cs-head">
                <Icon name="badge" size={15} style={{ color: "var(--accent)" }} />
                <h3>{t("consul.tab.acl")}</h3>
                <span className="cs-head-note">
                  {t("consul.acl.counts", { tokens: tokens.length, policies: policies.length })}
                </span>
              </div>
              <div className="cs-cols">
                <div className="cs-card">
                  <div className="cs-card-h">
                    <Icon name="key" size={14} style={{ color: "var(--accent)" }} />{" "}
                    {t("consul.acl.tokens")}
                    <span className="cs-card-note">{t("consul.acl.tokensNote")}</span>
                  </div>
                  <table className="cs-table">
                    <thead>
                      <tr>
                        <th>{t("consul.col.description")}</th>
                        <th>{t("consul.acl.policies")}</th>
                        <th>{t("consul.col.scope")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {tokens.map((tok) => (
                        <tr key={tok.accessorId}>
                          <td>
                            <div className="cs-tok">
                              <Icon name="badge" size={12} style={{ color: "var(--text-faint)" }} />
                              <div>
                                <div className="cs-tok-d">
                                  {tok.description || t("consul.acl.noDescription")}
                                </div>
                                <code className="cs-mono cs-dim">{shortId(tok.accessorId)}</code>
                              </div>
                            </div>
                          </td>
                          <td>
                            <div className="cs-tags">
                              {tok.policies.map((p) => (
                                <button
                                  key={p}
                                  className="cs-tag pol"
                                  onClick={() => setSel(idOf(p))}
                                  title={t("consul.acl.showPolicy", { name: p })}
                                >
                                  {p}
                                </button>
                              ))}
                            </div>
                          </td>
                          <td>
                            <span className={"cs-role r-" + (tok.local ? "client" : "server")}>
                              {t(tok.local ? "consul.acl.local" : "consul.acl.global")}
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <div className="cs-side">
                  <div className="cs-card">
                    <div className="cs-card-h">
                      <Icon name="policy" size={14} style={{ color: "var(--accent)" }} />{" "}
                      {t("consul.acl.policies")}
                    </div>
                    <div className="cs-pols">
                      {policies.map((p) => (
                        <button
                          key={p.id}
                          className={"cs-pol" + (sel === p.id ? " sel" : "")}
                          aria-pressed={sel === p.id}
                          onClick={() => setSel(sel === p.id ? null : p.id)}
                        >
                          <div className="cs-pol-n">{p.name}</div>
                          <div className="cs-pol-d">{p.description}</div>
                        </button>
                      ))}
                    </div>
                  </div>
                  {sel ? (
                    <div className="cs-card">
                      <div className="cs-card-h">
                        <Icon name="code" size={14} style={{ color: "var(--accent)" }} />{" "}
                        {policies.find((p) => p.id === sel)?.name ?? ""}
                        <span className="cs-card-note">HCL</span>
                      </div>
                      {rules.state === "ready" && rules.data ? (
                        <pre className="cs-hcl">{rules.data.rules || t("consul.acl.builtIn")}</pre>
                      ) : rules.state === "loading" ? (
                        <div className="cs-empty">{t("consul.loading")}</div>
                      ) : rules.state !== "ready" ? (
                        <div className="cs-empty">{rules.message}</div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </div>
            </>
          );
        }}
      </CsGate>
    </div>
  );
}
