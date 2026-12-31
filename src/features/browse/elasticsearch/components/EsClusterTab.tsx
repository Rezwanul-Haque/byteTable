// The cluster: its health, its nodes, and the aliases and index templates it
// holds. Read only.

import { fmtNumber } from "../../../../shared/i18n";
import { useT } from "../../../../shared/i18n/useT";
import { Icon } from "../../../../shared/ui/Icon";
import { esNodes, esTemplates } from "../api";
import { useEs } from "../context";
import { useLoad } from "../hooks/useLoad";
import { listed } from "../names";
import { EsError, EsHealth, EsHealthNote } from "./EsBits";

function Meter({ value, label }: { value: number | null; label: string }) {
  const t = useT();
  if (value === null) return null;
  return (
    <span
      className="es-meter"
      role="img"
      aria-label={t("elastic.cluster.meter", { what: label, value })}
    >
      <span>
        <i
          className={value >= 85 ? "hot" : value >= 70 ? "warm" : ""}
          style={{ width: Math.min(100, value) + "%" }}
        />
      </span>
      <em>{value}%</em>
    </span>
  );
}

export function EsClusterTab({ showHidden }: { showHidden: boolean }) {
  const t = useT();
  const { all, handleId, rev, open } = useEs();
  const { cluster, health } = all;
  const nodes = useLoad("nodes|" + rev, () => esNodes(handleId));
  const templates = useLoad("templates|" + rev, () => esTemplates(handleId));
  const { aliases } = listed(all, "", showHidden);
  const own = templates.data?.filter((x) => showHidden || !x.managed) ?? [];
  const shipped = (templates.data?.length ?? 0) - own.length;
  return (
    <div className="cs-pane mn es" data-screen-label="Elasticsearch cluster">
      <div className="mn-set">
        <header className="mn-set-h">
          <Icon name="hub" size={22} style={{ color: "var(--accent)" }} />
          <div>
            <h2>{cluster.name}</h2>
            <span>
              Elasticsearch {cluster.version}
              {cluster.lucene ? " · Lucene " + cluster.lucene : ""}
            </span>
          </div>
          <div style={{ flex: 1 }} />
          <EsHealth health={health?.status ?? null} label />
        </header>
        <EsHealthNote />
        {health ? (
          <div className="mn-stats">
            <div>
              <b>{fmtNumber(health.nodes)}</b>
              <span>{t("elastic.cluster.nodes", { count: health.dataNodes })}</span>
            </div>
            <div>
              <b>{fmtNumber(health.activePrimaryShards)}</b>
              <span>{t("elastic.cluster.primaries")}</span>
            </div>
            <div>
              <b>{fmtNumber(health.activeShards)}</b>
              <span>{t("elastic.cluster.copies")}</span>
            </div>
            <div className={health.unassignedShards ? "warn" : ""}>
              <b>{fmtNumber(health.unassignedShards)}</b>
              <span>{t("elastic.cluster.unassigned")}</span>
            </div>
          </div>
        ) : null}
        <section className="mn-card">
          <div className="mn-card-h">
            <div>
              <h3>{t("elastic.cluster.nodesTitle")}</h3>
              <p>{t("elastic.cluster.nodesText")}</p>
            </div>
          </div>
          {nodes.error ? <EsError message={nodes.error} /> : null}
          {nodes.data ? (
            <div className="es-wide">
              <table className="cs-table es-table es-static">
                <thead>
                  <tr>
                    <th>{t("elastic.node.name")}</th>
                    <th>{t("elastic.node.address")}</th>
                    <th>{t("elastic.node.roles")}</th>
                    <th>{t("elastic.node.memory")}</th>
                    <th>{t("elastic.node.disk")}</th>
                    <th className="num">CPU</th>
                    <th className="num">{t("elastic.shards")}</th>
                    <th>{t("elastic.node.uptime")}</th>
                  </tr>
                </thead>
                <tbody>
                  {nodes.data.map((n) => (
                    <tr key={n.name}>
                      <td>
                        <b className="es-nname">{n.name}</b>
                        {n.master ? (
                          <span className="es-chip" title={t("elastic.node.masterTitle")}>
                            {t("elastic.node.master")}
                          </span>
                        ) : null}
                      </td>
                      <td>
                        <code>{n.ip}</code>
                      </td>
                      <td>{n.roles.join(", ")}</td>
                      <td>
                        <Meter value={n.heapPercent} label={t("elastic.node.memory")} />
                      </td>
                      <td>
                        <Meter value={n.diskPercent} label={t("elastic.node.disk")} />
                      </td>
                      <td className="num">{n.cpuPercent === null ? "" : n.cpuPercent + "%"}</td>
                      <td className="num">{n.shards === null ? "" : fmtNumber(n.shards)}</td>
                      <td>{n.uptime}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
          <p className="mn-card-note">{t("elastic.cluster.diskNote")}</p>
        </section>
        <section className="mn-card">
          <div className="mn-card-h">
            <div>
              <h3>{t("elastic.aliases")}</h3>
              <p>{t("elastic.cluster.aliasesText")}</p>
            </div>
          </div>
          {aliases.map((a) => (
            <div key={a.name} className="mn-rule">
              <Icon name="alt_route" size={15} />
              <span>
                <button type="button" className="es-name" onClick={() => open(a.name)}>
                  {a.name}
                </button>
              </span>
              <em>
                {a.targets
                  .map((x) => x.name + (x.write ? " (" + t("elastic.set.writes") + ")" : ""))
                  .join(" · ")}
              </em>
            </div>
          ))}
          {!aliases.length ? (
            <p className="mn-card-note">{t("elastic.cluster.noAliases")}</p>
          ) : null}
        </section>
        <section className="mn-card">
          <div className="mn-card-h">
            <div>
              <h3>{t("elastic.cluster.templates")}</h3>
              <p>{t("elastic.cluster.templatesText")}</p>
            </div>
          </div>
          {templates.error ? <EsError message={templates.error} /> : null}
          {own.map((x) => (
            <div key={x.name} className="mn-rule">
              <Icon name="content_copy" size={15} />
              <span>
                <code>{x.name}</code>
              </span>
              <em>
                {[
                  x.patterns.join(", "),
                  x.dataStream ? t("elastic.cluster.makesStreams") : "",
                  x.policy ? t("elastic.cluster.lifecycle", { name: x.policy }) : "",
                  x.priority === null ? "" : t("elastic.cluster.priority", { n: x.priority }),
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </em>
            </div>
          ))}
          {templates.data ? (
            <p className="mn-card-note">
              {shipped ? t("elastic.cluster.shipped", { count: shipped }) + " " : ""}
              {t("elastic.cluster.templatesNote")}
            </p>
          ) : null}
        </section>
      </div>
    </div>
  );
}
