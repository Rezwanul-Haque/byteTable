// The Consul service views: the datacenter's service catalog, and one
// service's instances. Read-only.

import { useMemo, useState } from "react";

import { useT } from "../../../../shared/i18n/useT";
import { Icon } from "../../../../shared/ui/Icon";
import {
  consulChecks,
  consulIntentions,
  consulNodes,
  consulRaftPeers,
  consulService,
  consulServices,
  type HealthCheck,
  type Intention,
  type NodeInfo,
  type RaftPeer,
  type ServiceInstance,
  type ServiceSummary,
} from "../api";
import {
  dnsAnswer,
  failing,
  parseDnsName,
  rollup,
  serviceRollups,
  STATUS_COLOR,
  STATUS_ICON,
} from "../catalog";
import { useLoad } from "../hooks/useLoad";
import { isMarker, isSecret } from "../kv";
import type { CsTabKind } from "../workspaceTabs";
import { CsCheck, CsDot, CsGate, CsStatusTag } from "./CsBits";

const STATUSES = ["passing", "warning", "critical"] as const;
/** How many failing checks the dashboard lists before "View all". */
const FAILING_ROWS = 5;
/** How many of a service's keys the service view lists. */
const KV_ROWS = 6;

type OpenKind = (kind: Exclude<CsTabKind, "kv" | "service">, focus?: string) => void;

interface Catalog {
  services: ServiceSummary[];
  checks: HealthCheck[];
  nodes: NodeInfo[];
  /** Null when the token may not read the Raft peers. */
  peers: RaftPeer[] | null;
}

// ---------------------------------------------------------------------------
// Datacenter: the service catalog
// ---------------------------------------------------------------------------

export function ConsulDashboard({
  handleId,
  dc,
  dcName,
  version,
  keyCount,
  reloadKey,
  onOpenService,
  onOpenKind,
  onOpenKv,
}: {
  handleId: string;
  dc: string | undefined;
  dcName: string;
  version: string;
  keyCount: number | null;
  reloadKey: number;
  onOpenService: (name: string) => void;
  onOpenKind: OpenKind;
  onOpenKv: () => void;
}) {
  const t = useT();
  const loaded = useLoad<Catalog>(async () => {
    const [services, checks, nodes, peers] = await Promise.all([
      consulServices(handleId, dc),
      consulChecks(handleId, dc),
      consulNodes(handleId, dc),
      // Needs operator:read, which a key-only token lacks. Not worth failing
      // the whole view for.
      consulRaftPeers(handleId, dc).catch(() => null),
    ]);
    return { services, checks, nodes, peers };
  }, [handleId, dc, reloadKey]);

  return (
    <div className="cs-pane cs-scroll" data-screen-label={"Consul datacenter: " + dcName}>
      <CsGate loaded={loaded} what={t("consul.what.catalog")}>
        {(c) => (
          <DashboardBody
            {...c}
            handleId={handleId}
            dc={dc}
            dcName={dcName}
            version={version}
            keyCount={keyCount}
            onOpenService={onOpenService}
            onOpenKind={onOpenKind}
            onOpenKv={onOpenKv}
          />
        )}
      </CsGate>
    </div>
  );
}

function DashboardBody({
  services,
  checks,
  nodes,
  peers,
  handleId,
  dc,
  dcName,
  version,
  keyCount,
  onOpenService,
  onOpenKind,
  onOpenKv,
}: Catalog & {
  handleId: string;
  dc: string | undefined;
  dcName: string;
  version: string;
  keyCount: number | null;
  onOpenService: (name: string) => void;
  onOpenKind: OpenKind;
  onOpenKv: () => void;
}) {
  const t = useT();
  const all = rollup(checks);
  const byService = useMemo(() => serviceRollups(checks), [checks]);
  const bad = failing(checks);
  const leader = peers?.find((p) => p.leader);
  const nodesDown = nodes.filter((n) => n.memberStatus && n.memberStatus !== "alive").length;
  const failingCount = all.counts.warning + all.counts.critical;

  const stat = (
    label: string,
    value: string | number,
    sub: string,
    tone?: string,
    onClick?: () => void,
  ) => (
    <div
      className={"rdash-stat" + (onClick ? " rdash-stat-btn" : "")}
      onClick={onClick}
      role={onClick ? "button" : undefined}
      tabIndex={onClick ? 0 : undefined}
      onKeyDown={
        onClick
          ? (e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onClick();
              }
            }
          : undefined
      }
    >
      <div className="rdash-stat-label">{label}</div>
      <div className="rdash-stat-value" style={tone ? { color: tone } : undefined}>
        {value}
      </div>
      <div className="rdash-stat-sub">{sub}</div>
    </div>
  );

  return (
    <>
      <div className="cs-head">
        <Icon name="hub" size={16} style={{ color: "var(--accent)" }} />
        <h3>{dcName}</h3>
        <span className="cs-head-note">Consul {version}</span>
        <div style={{ flex: 1 }} />
        {leader ? (
          <span className="cs-pill">
            <Icon name="workspaces" size={12} />
            {t("consul.dash.leader", { node: leader.node })}
          </span>
        ) : null}
        {failingCount ? (
          <span className="cs-pill bad">
            <Icon name="warning" size={12} />
            {t("consul.dash.failing", { count: failingCount })}
          </span>
        ) : (
          <span className="cs-pill ok">
            <Icon name="check" size={12} />
            {t("consul.dash.allPassing")}
          </span>
        )}
      </div>

      <div className="rdash-grid">
        {stat(
          t("consul.dash.services"),
          services.length,
          t("consul.dash.servicesSub", { count: byService.size }),
        )}
        {stat(
          t("consul.dash.nodes"),
          nodes.length,
          nodesDown ? t("consul.dash.nodesDown", { count: nodesDown }) : t("consul.dash.nodesOk"),
          nodesDown ? "var(--warn)" : undefined,
          () => onOpenKind("nodes"),
        )}
        {stat(
          t("consul.dash.checks"),
          checks.length,
          t("consul.dash.checksSub", { count: all.counts.passing }),
          undefined,
          () => onOpenKind("health"),
        )}
        {stat(
          t("consul.dash.warning"),
          all.counts.warning,
          t("consul.dash.warningSub"),
          all.counts.warning ? "var(--warn)" : undefined,
          () => onOpenKind("health"),
        )}
        {stat(
          t("consul.dash.critical"),
          all.counts.critical,
          t("consul.dash.criticalSub"),
          all.counts.critical ? "var(--danger)" : undefined,
          () => onOpenKind("health"),
        )}
        {stat(
          t("consul.dash.keys"),
          keyCount ?? "…",
          t("consul.dash.keysSub"),
          undefined,
          onOpenKv,
        )}
      </div>

      <div className="cs-cols">
        <div className="cs-card">
          <div className="cs-card-h">
            <Icon name="lan" size={14} style={{ color: "var(--accent)" }} />{" "}
            {t("consul.dash.catalog")}
            <span className="cs-card-note">{t("consul.dash.catalogNote")}</span>
          </div>
          {services.length ? (
            <table className="cs-table">
              <thead>
                <tr>
                  <th>{t("consul.col.service")}</th>
                  <th>{t("consul.col.tags")}</th>
                  <th>{t("consul.col.health")}</th>
                </tr>
              </thead>
              <tbody>
                {services.map((s) => {
                  const h = byService.get(s.name);
                  return (
                    <tr
                      key={s.name}
                      onClick={() => onOpenService(s.name)}
                      tabIndex={0}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") onOpenService(s.name);
                      }}
                    >
                      <td>
                        <div className="cs-svc-cell">
                          <CsDot status={h?.status ?? "passing"} />
                          {s.name}
                        </div>
                      </td>
                      <td>
                        <div className="cs-tags">
                          {s.tags.slice(0, 3).map((tag) => (
                            <span key={tag} className="cs-tag">
                              {tag}
                            </span>
                          ))}
                        </div>
                      </td>
                      <td>
                        {h ? (
                          <div
                            className="cs-hbar"
                            title={t("consul.dash.healthBar", {
                              passing: h.counts.passing,
                              warning: h.counts.warning,
                              critical: h.counts.critical,
                            })}
                          >
                            {STATUSES.map((k) =>
                              h.counts[k] ? (
                                <span
                                  key={k}
                                  style={{ flex: h.counts[k], background: STATUS_COLOR[k] }}
                                />
                              ) : null,
                            )}
                          </div>
                        ) : (
                          <span className="cs-dim">{t("consul.dash.noChecks")}</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          ) : (
            <div className="cs-empty">{t("consul.dash.noServices", { dc: dcName })}</div>
          )}
        </div>

        <div className="cs-side">
          <DnsCard handleId={handleId} dc={dc} services={services} nodes={nodes} />

          <div className="cs-card">
            <div className="cs-card-h">
              <Icon
                name="warning"
                size={14}
                style={{ color: bad.length ? "var(--warn)" : "var(--accent)" }}
              />{" "}
              {t("consul.dash.failingChecks")}
              <span className="cs-card-note">{bad.length || t("consul.dash.none")}</span>
            </div>
            {bad.length ? (
              <div className="cs-fails">
                {bad.slice(0, FAILING_ROWS).map((c) => (
                  <button
                    className="cs-fail"
                    key={c.node + "/" + c.id}
                    onClick={() =>
                      c.serviceName ? onOpenService(c.serviceName) : onOpenKind("nodes")
                    }
                  >
                    <Icon
                      name={STATUS_ICON[c.status]}
                      size={13}
                      style={{ color: STATUS_COLOR[c.status] }}
                    />
                    <div className="cs-fail-body">
                      <div className="cs-fail-t">
                        {c.name}
                        <span>
                          {c.serviceName ? c.serviceName + " · " : ""}
                          {c.node}
                        </span>
                      </div>
                      {c.output ? <code className="cs-fail-out">{c.output}</code> : null}
                    </div>
                  </button>
                ))}
                {bad.length > FAILING_ROWS ? (
                  <button className="cs-more" onClick={() => onOpenKind("health")}>
                    {t("consul.dash.viewAll", { count: bad.length })}
                  </button>
                ) : null}
              </div>
            ) : (
              <div className="cs-empty">{t("consul.dash.everyPassing", { dc: dcName })}</div>
            )}
          </div>
        </div>
      </div>
    </>
  );
}

/** What Consul DNS would answer for a name, worked out from the catalog. */
function DnsCard({
  handleId,
  dc,
  services,
  nodes,
}: {
  handleId: string;
  dc: string | undefined;
  services: ServiceSummary[];
  nodes: NodeInfo[];
}) {
  const t = useT();
  const first = services.find((s) => s.name !== "consul")?.name ?? services[0]?.name ?? "consul";
  const [name, setName] = useState(first + ".service.consul");
  const query = parseDnsName(name);
  const service = query.ok && query.kind === "service" ? query.target : "";
  const queryDc = query.ok && query.dc ? query.dc : dc;
  const instances = useLoad<ServiceInstance[]>(
    () => (service ? consulService(handleId, queryDc, service) : Promise.resolve([])),
    [handleId, queryDc, service],
  );
  const samples = [
    ...services.slice(0, 3).map((s) => s.name + ".service.consul"),
    ...nodes.slice(0, 1).map((n) => n.name.toLowerCase() + ".node.consul"),
  ];

  let body;
  if (!query.ok) {
    body = (
      <div className="cs-dns-err">
        <Icon name="error" size={13} />
        <span>{t("consul.dns.notAName")}</span>
      </div>
    );
  } else if (query.kind === "node") {
    const node = nodes.find((n) => n.name.toLowerCase() === query.target);
    body = node ? (
      <div className="cs-dns-res">
        <div className="cs-dns-row">
          <CsDot
            status={node.memberStatus && node.memberStatus !== "alive" ? "critical" : "passing"}
          />
          <code>{node.address}</code>
          <span className="cs-dns-t">{node.name}</span>
        </div>
      </div>
    ) : (
      <div className="cs-dns-none">{t("consul.dns.noNode", { name: query.target })}</div>
    );
  } else if (instances.state === "loading") {
    body = <div className="cs-dns-none">{t("consul.loading")}</div>;
  } else if (instances.state !== "ready") {
    body = (
      <div className="cs-dns-err">
        <Icon name="error" size={13} />
        <span>{instances.message}</span>
      </div>
    );
  } else if (!instances.data.length) {
    body = <div className="cs-dns-none">{t("consul.dns.noService", { name: query.target })}</div>;
  } else {
    const answer = dnsAnswer(instances.data, query.tag);
    body = (
      <>
        <div className="cs-dns-res">
          {answer.records.length ? (
            answer.records.map((r) => (
              <div className="cs-dns-row" key={r.node + "/" + r.id}>
                <CsDot status={r.status} />
                <code>
                  {r.address}
                  {r.port ? ":" + r.port : ""}
                </code>
                <span className="cs-dns-t">{r.node}</span>
              </div>
            ))
          ) : (
            <div className="cs-dns-none">{t("consul.dns.nxdomain")}</div>
          )}
        </div>
        {answer.withheld.length ? (
          <div className="cs-dns-ex">
            {answer.withheld.map((w) => (
              <div key={w.instance.node + "/" + w.instance.id}>
                <Icon name="block" size={11} />
                <code>{w.instance.address}</code>
                <span>
                  {w.why === "critical"
                    ? t("consul.dns.withheldCritical")
                    : t("consul.dns.withheldTag", { tag: query.tag ?? "" })}
                </span>
              </div>
            ))}
          </div>
        ) : null}
        <div className="cs-dns-note">{t("consul.dns.note")}</div>
      </>
    );
  }

  return (
    <div className="cs-card">
      <div className="cs-card-h">
        <Icon name="travel_explore" size={14} style={{ color: "var(--accent)" }} />{" "}
        {t("consul.dns.title")}
        <span className="cs-card-note">{t("consul.dns.sub")}</span>
      </div>
      <div className="cs-dns">
        <div className="cs-dns-field">
          <Icon name="dns" size={14} style={{ color: "var(--text-faint)" }} />
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            spellCheck={false}
            aria-label={t("consul.dns.label")}
            placeholder="web.service.consul"
          />
        </div>
        <div className="cs-dns-samples">
          {samples.map((s) => (
            <button key={s} className="cs-dns-chip" onClick={() => setName(s)}>
              {s.replace(".service.consul", "").replace(".node.consul", "")}
            </button>
          ))}
        </div>
        {body}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// One service
// ---------------------------------------------------------------------------

export function ConsulServiceTab({
  handleId,
  dc,
  dcName,
  service,
  keys,
  reloadKey,
  onOpenKind,
  onOpenKv,
}: {
  handleId: string;
  dc: string | undefined;
  dcName: string;
  service: string;
  /** Every key name, to find this service's configuration folder. */
  keys: readonly string[];
  reloadKey: number;
  onOpenKind: OpenKind;
  onOpenKv: (target: string) => void;
}) {
  const t = useT();
  const loaded = useLoad(async () => {
    const [instances, intentions] = await Promise.all([
      consulService(handleId, dc, service),
      // The mesh may be off, or the token may not read intentions: the
      // instances are still worth showing.
      consulIntentions(handleId, dc).catch(() => null),
    ]);
    return { instances, intentions };
  }, [handleId, dc, service, reloadKey]);

  return (
    <div className="cs-pane cs-scroll" data-screen-label={"Consul service: " + service}>
      <CsGate loaded={loaded} what={t("consul.what.service")}>
        {({ instances, intentions }) =>
          instances.length ? (
            <ServiceBody
              service={service}
              instances={instances}
              intentions={intentions}
              keys={keys}
              onOpenKind={onOpenKind}
              onOpenKv={onOpenKv}
            />
          ) : (
            <div className="cs-empty">{t("consul.svc.notRegistered", { service, dc: dcName })}</div>
          )
        }
      </CsGate>
    </div>
  );
}

function ServiceBody({
  service,
  instances,
  intentions,
  keys,
  onOpenKind,
  onOpenKv,
}: {
  service: string;
  instances: ServiceInstance[];
  intentions: Intention[] | null;
  keys: readonly string[];
  onOpenKind: OpenKind;
  onOpenKv: (target: string) => void;
}) {
  const t = useT();
  const [sel, setSel] = useState<string | null>(null);
  const passing = instances.filter((i) => i.status === "passing").length;
  const status = instances.reduce<ServiceInstance["status"]>(
    (a, i) =>
      i.status === "critical" || a === "critical"
        ? "critical"
        : i.status === "warning"
          ? "warning"
          : a,
    "passing",
  );
  const tags = [...new Set(instances.flatMap((i) => i.tags))];
  const inst = sel ? instances.find((i) => i.node + "/" + i.id === sel) : undefined;
  const allow = (i: Intention) => i.action === "allow";
  const upstreams = (intentions ?? [])
    .filter((i) => i.source === service && i.destination !== "*" && allow(i))
    .map((i) => i.destination);
  const callers = (intentions ?? [])
    .filter((i) => i.destination === service && i.source !== "*" && allow(i))
    .map((i) => i.source);
  const denied = (intentions ?? []).filter((i) => i.destination === service && i.action === "deny");

  // The folder named after the service, wherever it sits: the shortest one.
  const kvPrefix = useMemo(() => {
    const suffix = service + "/";
    let best: string | null = null;
    for (const key of keys) {
      const at = key.indexOf(suffix);
      if (at < 0 || (at > 0 && key[at - 1] !== "/")) continue;
      const prefix = key.slice(0, at + suffix.length);
      if (best === null || prefix.length < best.length) best = prefix;
    }
    return best;
  }, [keys, service]);
  const kvKeys = kvPrefix
    ? keys.filter((k) => k.startsWith(kvPrefix) && !isMarker(k)).sort((a, b) => a.localeCompare(b))
    : [];

  return (
    <>
      <div className="cs-head">
        <CsDot status={status} size={10} />
        <h3>{service}</h3>
        <CsStatusTag
          status={status}
          label={t("consul.svc.passingOf", { passing, total: instances.length })}
        />
        <div style={{ flex: 1 }} />
        <div className="cs-tags">
          {tags.map((tag) => (
            <span key={tag} className="cs-tag">
              {tag}
            </span>
          ))}
        </div>
      </div>

      <div className="cs-cols">
        <div className="cs-card">
          <div className="cs-card-h">
            <Icon name="lan" size={14} style={{ color: "var(--accent)" }} />{" "}
            {t("consul.svc.instances")}
            <span className="cs-card-note">{t("consul.svc.instancesNote")}</span>
          </div>
          <table className="cs-table">
            <thead>
              <tr>
                <th>{t("consul.col.instance")}</th>
                <th>{t("consul.col.node")}</th>
                <th>{t("consul.col.address")}</th>
                <th>{t("consul.col.status")}</th>
              </tr>
            </thead>
            <tbody>
              {instances.map((i) => {
                const id = i.node + "/" + i.id;
                return (
                  <tr
                    key={id}
                    className={sel === id ? "sel" : ""}
                    aria-selected={sel === id}
                    tabIndex={0}
                    onClick={() => setSel(sel === id ? null : id)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") setSel(sel === id ? null : id);
                    }}
                  >
                    <td className="cs-mono">{i.id}</td>
                    <td className="cs-mono cs-dim">{i.node}</td>
                    <td className="cs-mono">
                      {i.address}
                      {i.port ? ":" + i.port : ""}
                    </td>
                    <td>
                      <CsStatusTag status={i.status} />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {inst ? (
            <div className="cs-inst">
              <div className="cs-inst-h">
                <Icon name="monitor_heart" size={13} style={{ color: "var(--accent)" }} />{" "}
                {t("consul.svc.checksOn", { id: inst.id })}
              </div>
              {inst.checks.length ? (
                inst.checks.map((c) => (
                  <CsCheck
                    key={c.node + "/" + c.id}
                    check={c}
                    meta={[c.checkType, c.interval].filter(Boolean).join(" · ")}
                  />
                ))
              ) : (
                <div className="cs-empty">{t("consul.svc.noChecks")}</div>
              )}
            </div>
          ) : null}
        </div>

        <div className="cs-side">
          <div className="cs-card">
            <div className="cs-card-h">
              <Icon name="shield" size={14} style={{ color: "var(--accent)" }} />{" "}
              {t("consul.svc.mesh")}
            </div>
            {intentions === null ? (
              <div className="cs-empty">{t("consul.svc.meshUnreadable")}</div>
            ) : (
              <>
                <div className="cs-flow">
                  <div className="cs-flow-col">
                    <span className="cs-flow-l">{t("consul.svc.callers")}</span>
                    {callers.length ? (
                      callers.map((d) => (
                        <span key={d} className="cs-flow-node in">
                          {d}
                        </span>
                      ))
                    ) : (
                      <span className="cs-flow-none">{t("consul.svc.noneNamed")}</span>
                    )}
                  </div>
                  <div className="cs-flow-mid">
                    <span className="cs-flow-self">{service}</span>
                  </div>
                  <div className="cs-flow-col">
                    <span className="cs-flow-l">{t("consul.svc.upstreams")}</span>
                    {upstreams.length ? (
                      upstreams.map((d) => (
                        <span key={d} className="cs-flow-node out">
                          {d}
                        </span>
                      ))
                    ) : (
                      <span className="cs-flow-none">{t("consul.svc.noneNamed")}</span>
                    )}
                  </div>
                </div>
                {denied.length ? (
                  <div className="cs-denies">
                    {denied.map((d) => (
                      <div className="cs-deny" key={d.source + ">" + d.destination}>
                        <Icon name="block" size={12} />
                        <code>{d.source}</code>
                        <span>{d.description}</span>
                      </div>
                    ))}
                  </div>
                ) : null}
                <button className="cs-more" onClick={() => onOpenKind("intentions", service)}>
                  {t("consul.svc.openMatrix")}
                </button>
              </>
            )}
          </div>

          <div className="cs-card">
            <div className="cs-card-h">
              <Icon name="key" size={14} style={{ color: "var(--accent)" }} />{" "}
              {t("consul.svc.config")}
              {kvPrefix ? <span className="cs-card-note">{kvPrefix}</span> : null}
            </div>
            {kvPrefix && kvKeys.length ? (
              <div className="cs-kvmini">
                {kvKeys.slice(0, KV_ROWS).map((k) => (
                  <button className="cs-kvmini-row" key={k} onClick={() => onOpenKv(k)}>
                    <Icon name={isSecret(k) ? "key" : "notes"} size={12} />
                    <code className="cs-kvmini-k">{k.slice(kvPrefix.length)}</code>
                  </button>
                ))}
                <button className="cs-more" onClick={() => onOpenKv(kvPrefix)}>
                  {t("consul.svc.openKeys", { count: kvKeys.length })}
                </button>
              </div>
            ) : (
              <div className="cs-empty">{t("consul.svc.noKeys", { service })}</div>
            )}
          </div>
        </div>
      </div>
    </>
  );
}
