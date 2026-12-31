// Where an index's shards are: one card per node, and one for the copies that
// have no node, with the reason.

import { fmtNumber } from "../../../../shared/i18n";
import { useT } from "../../../../shared/i18n/useT";
import { Icon } from "../../../../shared/ui/Icon";
import { fmtBytes } from "../../minio/objects";
import { esNodes, esShards, type ShardInfo } from "../api";
import { useEs } from "../context";
import { useLoad } from "../hooks/useLoad";
import type { NameInfo } from "../names";
import { EsError } from "./EsBits";

function Chip({ shard: s, many }: { shard: ShardInfo; many: boolean }) {
  const t = useT();
  const title = [
    t(s.primary ? "elastic.shard.primaryOf" : "elastic.shard.replicaOf", { n: s.shard }),
    many ? s.index : "",
    s.state.toLowerCase(),
    s.docs === null ? "" : t("elastic.count.documents", { count: s.docs }),
    s.bytes === null ? "" : fmtBytes(s.bytes),
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <span
      className={"es-shard " + (s.primary ? "p" : "r") + " " + s.state.toLowerCase()}
      title={title}
    >
      <b>
        {s.primary ? "P" : "R"}
        {s.shard}
      </b>
      {/* A backing index is told apart by its number; the rest is the stream's name. */}
      {many ? <i>{s.index.replace(/^\.ds-.*-(\d+)$/, "…$1")}</i> : null}
    </span>
  );
}

export function EsShards({ info }: { info: NameInfo }) {
  const t = useT();
  const { handleId, rev } = useEs();
  const map = useLoad(info.name + "|" + rev, () => esShards(handleId, info.name));
  const nodes = useLoad("nodes|" + rev, () => esNodes(handleId));
  if (map.error) {
    return (
      <div className="mn-set">
        <EsError message={map.error} />
      </div>
    );
  }
  if (!map.data) return <div className="cs-loading">{t("elastic.loading")}</div>;
  const { shards, reason } = map.data;
  const lost = shards.filter((s) => s.node === null);
  const many = info.indices.length > 1;
  const names = [
    ...new Set([
      ...(nodes.data ?? []).map((n) => n.name),
      ...shards.flatMap((s) => (s.node === null ? [] : [s.node])),
    ]),
  ];
  const chip = (s: ShardInfo, k: number) => <Chip key={k} shard={s} many={many} />;
  return (
    <div className="mn-set">
      {lost.length ? (
        <div className="ckv-note">
          <Icon name="warning" size={15} />
          <span>
            <b>{t("elastic.shard.lost", { count: lost.length })}</b> {reason}{" "}
            {t("elastic.shard.lostText")}
          </span>
        </div>
      ) : null}
      <section className="mn-card">
        <div className="mn-card-h">
          <div>
            <h3>{t("elastic.shard.title")}</h3>
            <p>{t("elastic.shard.text")}</p>
          </div>
          <div className="mn-legend">
            <span>
              <span className="es-shard p started">
                <b>P0</b>
              </span>{" "}
              {t("elastic.shard.primary")}
            </span>
            <span>
              <span className="es-shard r started">
                <b>R0</b>
              </span>{" "}
              {t("elastic.shard.replica")}
            </span>
          </div>
        </div>
        <div className="es-nodes">
          {names.map((name) => {
            const mine = shards.filter((s) => s.node === name);
            return (
              <div key={name} className="es-node">
                <div className="es-node-h">
                  <Icon name="dns" size={15} />
                  <b>{name}</b>
                  {nodes.data?.some((n) => n.name === name && n.master) ? (
                    <span className="es-chip" title={t("elastic.node.masterTitle")}>
                      {t("elastic.node.master")}
                    </span>
                  ) : null}
                  <em>{t("elastic.count.shards", { count: mine.length })}</em>
                </div>
                <div className="es-node-s">
                  {mine.length ? (
                    mine.map(chip)
                  ) : (
                    <span className="mn-card-note">{t("elastic.shard.none")}</span>
                  )}
                </div>
              </div>
            );
          })}
          {lost.length ? (
            <div className="es-node un">
              <div className="es-node-h">
                <Icon name="help" size={15} />
                <b>{t("elastic.shard.unassigned")}</b>
                <em>{fmtNumber(lost.length)}</em>
              </div>
              <div className="es-node-s">{lost.map(chip)}</div>
            </div>
          ) : null}
        </div>
      </section>
    </div>
  );
}
