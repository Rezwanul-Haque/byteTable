// The home tab: every data stream and index, with its health, size and shards.

import { useState } from "react";

import { fmtNumber } from "../../../../shared/i18n";
import { useT } from "../../../../shared/i18n/useT";
import { Btn } from "../../../../shared/ui/Btn";
import { Icon } from "../../../../shared/ui/Icon";
import { ago } from "../../minio/context";
import { fmtBytes } from "../../minio/objects";
import { esSetOpen } from "../api";
import { useEs } from "../context";
import { aliasesOf, infoOf, listed } from "../names";
import { EsClosed, EsHealth, EsHealthNote } from "./EsBits";
import { EsDeleteNamed } from "./EsDialogs";

export function EsIndicesTab({
  showHidden,
  onShowHidden,
  onNewIndex,
  onGone,
}: {
  showHidden: boolean;
  onShowHidden: (show: boolean) => void;
  onNewIndex: () => void;
  /** A name was deleted: close its tab. */
  onGone: (name: string) => void;
}) {
  const t = useT();
  const { all, handleId, open, blocked, attempt } = useEs();
  const [q, setQ] = useState("");
  const [del, setDel] = useState<string | null>(null);
  const { streams, indices } = listed(all, q, showHidden);
  const own = listed(all, "", false);
  // Backing indices count towards the totals; system ones do not.
  const mine = all.indices.filter((i) => !i.system);
  const total = (values: (number | null)[]) => values.reduce<number>((a, b) => a + (b ?? 0), 0);
  const known = mine.some((i) => i.bytes !== null);
  const create = blocked("create");
  const sub = [
    t("elastic.count.streams", { count: own.streams.length }),
    t("elastic.count.indices", { count: own.indices.length }),
    ...(known
      ? [
          t("elastic.count.documents", { count: total(mine.map((i) => i.docs)) }),
          fmtBytes(total(mine.map((i) => i.bytes))),
        ]
      : []),
  ].join(" · ");
  const rows = [...streams.map((s) => s.name), ...indices.map((i) => i.name)].flatMap(
    (n) => infoOf(all, n) ?? [],
  );
  return (
    <div className="cs-pane mn es" data-screen-label="Elasticsearch indices">
      <div className="ckv-bar">
        <h2 className="es-title">{t("elastic.indices")}</h2>
        <span className="es-sub">{sub}</span>
        <div style={{ flex: 1 }} />
        <label className="cs-search ckv-search">
          <Icon name="search" size={14} style={{ color: "var(--text-dim)" }} />
          <input
            placeholder={t("elastic.home.filter")}
            aria-label={t("elastic.home.filterLabel")}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            spellCheck={false}
          />
        </label>
        <label className="es-check">
          <input
            type="checkbox"
            checked={showHidden}
            onChange={(e) => onShowHidden(e.target.checked)}
          />
          {t("elastic.home.hidden")}
        </label>
        <Btn
          variant="filled"
          icon="add"
          disabled={create !== null}
          title={create ?? undefined}
          onClick={onNewIndex}
        >
          {t("elastic.new.title")}
        </Btn>
      </div>
      <div className="es-scroll">
        <EsHealthNote />
        <table className="cs-table es-table">
          <thead>
            <tr>
              <th>{t("elastic.col.health")}</th>
              <th>{t("elastic.col.name")}</th>
              <th>{t("elastic.col.kind")}</th>
              <th className="num" title={t("elastic.col.docsTitle")}>
                {t("elastic.col.docs")}
              </th>
              <th className="num">{t("elastic.col.size")}</th>
              <th>{t("elastic.shards")}</th>
              <th>{t("elastic.col.created")}</th>
              <th>
                <span className="es-sr">{t("elastic.col.actions")}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const i = r.kind === "index" ? r.indices[0]! : null;
              const made = r.indices.map((x) => x.created).filter((c): c is number => c !== null);
              const noClose = blocked("close", r.name);
              const noDelete = blocked("delete", r.name);
              const toggle = r.closed ? t("elastic.home.open") : t("elastic.home.close");
              return (
                <tr
                  key={r.kind + r.name}
                  className={r.closed ? "es-closed" : ""}
                  onClick={() => open(r.name)}
                >
                  <td>{r.closed ? <EsClosed /> : <EsHealth health={r.health} label />}</td>
                  <td>
                    <button
                      type="button"
                      className="es-name"
                      onClick={(e) => {
                        e.stopPropagation();
                        open(r.name);
                      }}
                    >
                      {r.name}
                    </button>
                    {i
                      ? aliasesOf(all, r.name).map((a) => {
                          const write = a.targets.some((x) => x.name === r.name && x.write);
                          return (
                            <span
                              key={a.name}
                              className="es-chip"
                              title={t(write ? "elastic.home.aliasWrite" : "elastic.kind.alias")}
                            >
                              <Icon name="alt_route" size={11} /> {a.name}
                            </span>
                          );
                        })
                      : null}
                    {i?.stream ? (
                      <span className="es-chip" title={t("elastic.home.backingTitle")}>
                        <Icon name="stream" size={11} /> {i.stream}
                      </span>
                    ) : null}
                  </td>
                  <td>
                    {t(
                      !i
                        ? "elastic.kind.stream"
                        : i.system
                          ? "elastic.kind.system"
                          : i.stream
                            ? "elastic.kind.backing"
                            : "elastic.kind.index",
                    )}
                  </td>
                  <td className="num">
                    {r.closed ? "" : r.docs === null ? "" : fmtNumber(r.docs)}
                  </td>
                  <td className="num">{r.bytes === null ? "" : fmtBytes(r.bytes)}</td>
                  <td>
                    {!i
                      ? t("elastic.count.indices", { count: r.indices.length })
                      : i.primaries === null || i.replicas === null
                        ? ""
                        : t("elastic.home.primaries", { count: i.primaries }) +
                          " · " +
                          t("elastic.home.replicas", { count: i.replicas })}
                  </td>
                  <td>{made.length ? ago(Math.min(...made)) : ""}</td>
                  <td className="es-acts">
                    {i && !i.system ? (
                      <button
                        type="button"
                        disabled={noClose !== null}
                        title={noClose ?? toggle}
                        aria-label={toggle + " " + r.name}
                        onClick={(e) => {
                          e.stopPropagation();
                          void attempt(
                            "close",
                            r.name,
                            () => esSetOpen(handleId, r.name, r.closed),
                            t(r.closed ? "elastic.home.opened" : "elastic.home.didClose", {
                              name: r.name,
                            }),
                          );
                        }}
                      >
                        <Icon name={r.closed ? "lock_open" : "lock"} size={14} />
                      </button>
                    ) : null}
                    {i?.system || r.stream?.system ? null : (
                      <button
                        type="button"
                        className="del"
                        disabled={noDelete !== null}
                        title={noDelete ?? t("common.delete")}
                        aria-label={t("common.delete") + " " + r.name}
                        onClick={(e) => {
                          e.stopPropagation();
                          setDel(r.name);
                        }}
                      >
                        <Icon name="delete" size={14} />
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {!rows.length ? (
          <div className="ckv-empty">
            <Icon name="search_off" size={28} />
            <b>{q.trim() ? t("elastic.home.noMatch", { q: q.trim() }) : t("elastic.home.none")}</b>
            <span>{t(q.trim() ? "elastic.home.noMatchText" : "elastic.home.noneText")}</span>
          </div>
        ) : null}
      </div>
      <div className="ckv-foot">
        {all.health ? (
          <span>
            {t("elastic.home.foot", {
              active: all.health.activeShards,
              unassigned: all.health.unassignedShards,
            })}
          </span>
        ) : null}
        <div style={{ flex: 1 }} />
        <span className="ckv-foot-dim">{t("elastic.home.footNote")}</span>
      </div>
      {del ? (
        <EsDeleteNamed
          name={del}
          onClose={() => setDel(null)}
          onDone={() => {
            setDel(null);
            onGone(del);
          }}
        />
      ) : null}
    </div>
  );
}
