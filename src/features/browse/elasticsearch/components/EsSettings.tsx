// Settings: what can be changed about an index after it was made, what a data
// stream is made of, or where an alias points.

import { useState } from "react";

import { useT } from "../../../../shared/i18n/useT";
import { Btn } from "../../../../shared/ui/Btn";
import { Icon } from "../../../../shared/ui/Icon";
import { Select } from "../../../../shared/ui/Select";
import { ago } from "../../minio/context";
import { MnMsg, MnSwitch } from "../../minio/components/MnBits";
import { fmtBytes } from "../../minio/objects";
import { esPutSettings, esSetAlias, esSetOpen, esSettings, type IndexSettings } from "../api";
import { useEs } from "../context";
import { useLoad } from "../hooks/useLoad";
import { aliasesOf, maxReplicas, writeIndexOf, type NameInfo } from "../names";
import { EsDangerBtn, EsError, EsStep } from "./EsBits";
import { EsDelete } from "./EsDialogs";

export function EsSettings({ info, onGone }: { info: NameInfo; onGone: () => void }) {
  if (info.alias) return <AliasSettings info={info} onGone={onGone} />;
  if (info.stream) return <StreamSettings info={info} onGone={onGone} />;
  return <OneIndex info={info} onGone={onGone} />;
}

function AliasSettings({ info, onGone }: { info: NameInfo; onGone: () => void }) {
  const t = useT();
  const { handleId, open, blocked, attempt } = useEs();
  const { name, targets } = info.alias!;
  const refused = blocked("alias", name);
  return (
    <div className="mn-set">
      <section className="mn-card">
        <div className="mn-card-h">
          <div>
            <h3>{t("elastic.alias.title")}</h3>
            <p>{t("elastic.alias.text")}</p>
          </div>
        </div>
        {targets.map((x) => (
          <div key={x.name} className="mn-rule">
            <Icon name="table_rows" size={15} />
            <span>
              <button type="button" className="es-name" onClick={() => open(x.name)}>
                {x.name}
              </button>
            </span>
            {x.write ? <em>{t("elastic.set.writesHere")}</em> : null}
            <button
              type="button"
              disabled={refused !== null}
              title={refused ?? t("elastic.alias.stop")}
              aria-label={t("elastic.alias.stopAt", { name: x.name })}
              onClick={() =>
                void attempt(
                  "alias",
                  name,
                  () => esSetAlias(handleId, x.name, name, false),
                  t("elastic.alias.removed", { alias: name, name: x.name }),
                ).then((ok) => {
                  // An alias left with no index is gone.
                  if (ok && targets.length === 1) onGone();
                })
              }
            >
              <Icon name="close" size={14} />
            </button>
          </div>
        ))}
        {targets.length > 1 && !targets.some((x) => x.write) ? (
          <p className="mn-card-note">{t("elastic.alias.noWrite")}</p>
        ) : null}
      </section>
    </div>
  );
}

function StreamSettings({ info, onGone }: { info: NameInfo; onGone: () => void }) {
  const t = useT();
  const { open, blocked } = useEs();
  const [del, setDel] = useState(false);
  const stream = info.stream!;
  const refused = blocked("delete", info.name);
  return (
    <div className="mn-set">
      <section className="mn-card">
        <div className="mn-card-h">
          <div>
            <h3>{t("elastic.stream.backing")}</h3>
            <p>{t("elastic.stream.backingText", { field: stream.timestamp })}</p>
          </div>
        </div>
        {[...info.indices].reverse().map((x) => (
          <div key={x.name} className="mn-rule">
            <Icon name="table_rows" size={15} />
            <span>
              <button type="button" className="es-name" onClick={() => open(x.name)}>
                {x.name}
              </button>
            </span>
            <em>
              {[
                x.name === writeIndexOf(stream) ? t("elastic.set.writesHere") : "",
                x.docs === null ? "" : t("elastic.count.docs", { count: x.docs }),
                x.bytes === null ? "" : fmtBytes(x.bytes),
                x.created === null ? "" : ago(x.created),
              ]
                .filter(Boolean)
                .join(" · ")}
            </em>
          </div>
        ))}
      </section>
      <section className="mn-card">
        <div className="mn-card-h">
          <div>
            <h3>{t("elastic.stream.from")}</h3>
            <p>
              {stream.template
                ? t("elastic.stream.template", { name: stream.template })
                : t("elastic.stream.noTemplate")}{" "}
              {stream.policy
                ? t("elastic.stream.policy", { name: stream.policy })
                : stream.retention
                  ? t("elastic.stream.retention", { time: stream.retention })
                  : t("elastic.stream.noPolicy")}
            </p>
          </div>
        </div>
        <p className="mn-card-note">{t("elastic.stream.shownOnly")}</p>
      </section>
      {stream.system ? null : (
        <section className="mn-card danger">
          <div className="mn-card-h">
            <div>
              <h3>{t("elastic.stream.delete")}</h3>
              <p>{t("elastic.stream.deleteText", { count: stream.indices.length })}</p>
            </div>
            <EsDangerBtn
              small
              icon="delete_forever"
              disabled={refused !== null}
              title={refused ?? undefined}
              onClick={() => setDel(true)}
            >
              {t("elastic.deleteDots")}
            </EsDangerBtn>
          </div>
        </section>
      )}
      {del ? <EsDelete info={info} onClose={() => setDel(false)} onDone={onGone} /> : null}
    </div>
  );
}

const INTERVALS = ["1s", "5s", "30s", "-1"] as const;
type Interval = (typeof INTERVALS)[number];
const isInterval = (v: string): v is Interval => (INTERVALS as readonly string[]).includes(v);

function OneIndex({ info, onGone }: { info: NameInfo; onGone: () => void }) {
  const t = useT();
  const { all, handleId, rev, open, blocked, attempt } = useEs();
  const { name, closed } = info;
  const index = info.indices[0]!;
  const loaded = useLoad(name + "|" + rev, () => esSettings(handleId, name));
  const [alias, setAlias] = useState("");
  const [del, setDel] = useState(false);
  const [busy, setBusy] = useState(false);
  const max = maxReplicas(all);
  const nodes = all.health?.dataNodes ?? 0;
  const cannot = blocked("settings", name);
  const noAlias = blocked("alias", name);
  const noClose = blocked("close", name);
  const noDelete = blocked("delete", name);
  const s = loaded.data;
  const set = async (patch: Partial<IndexSettings>, said: string) => {
    if (busy) return;
    setBusy(true);
    await attempt("settings", name, () => esPutSettings(handleId, name, patch), said);
    setBusy(false);
  };
  const a = alias.trim();
  const problem = !a
    ? null
    : all.indices.some((i) => i.name === a) || all.streams.some((x) => x.name === a)
      ? t("elastic.alias.taken")
      : a.startsWith("_") || /[\\/*?"<>| ,#:A-Z]/.test(a)
        ? t("elastic.alias.bad")
        : null;
  const addAlias = async () => {
    if (!a || problem || noAlias !== null) return;
    const ok = await attempt(
      "alias",
      name,
      () => esSetAlias(handleId, name, a, true),
      t("elastic.alias.added", { alias: a }),
    );
    if (ok) setAlias("");
  };
  const refresh = s && isInterval(s.refreshInterval) ? s.refreshInterval : null;
  return (
    <div className="mn-set">
      {loaded.error ? <EsError message={loaded.error} /> : null}
      {s ? (
        <>
          <section className="mn-card">
            <div className="mn-card-h">
              <div>
                <h3>{t("elastic.set.copies")}</h3>
                <p>
                  {index.primaries === null
                    ? ""
                    : t("elastic.set.primaries", { count: index.primaries }) +
                      " " +
                      t("elastic.set.replicas", { count: s.replicas }) +
                      " " +
                      t("elastic.set.total", { count: index.primaries * (1 + s.replicas) }) +
                      " "}
                  {t("elastic.set.fixed")}
                </p>
              </div>
              <EsStep
                value={s.replicas}
                min={0}
                max={Math.max(5, s.replicas)}
                label={t("elastic.replicas")}
                fewer={t("elastic.set.fewer")}
                more={t("elastic.set.more")}
                disabled={cannot !== null || busy}
                title={cannot ?? undefined}
                onChange={(n) =>
                  void set({ replicas: n }, t("elastic.set.replicasSaved", { name, count: n }))
                }
              />
            </div>
            {max !== null && s.replicas > max ? (
              <MnMsg bad icon="warning">
                {t("elastic.set.tooMany", { count: nodes, max })}
              </MnMsg>
            ) : s.replicas === 0 ? (
              <MnMsg bad icon="warning">
                {t("elastic.set.noReplica")}
              </MnMsg>
            ) : null}
          </section>
          <section className="mn-card">
            <div className="mn-card-h">
              <div>
                <h3>{t("elastic.set.refresh")}</h3>
                <p>
                  {refresh === "-1"
                    ? t("elastic.set.refreshOff")
                    : t("elastic.set.refreshText", {
                        time: refresh ? t(`elastic.set.every.${refresh}`) : s.refreshInterval,
                      })}{" "}
                  {t("elastic.set.refreshWhy")}
                </p>
              </div>
              <Select
                aria-label={t("elastic.set.refresh")}
                value={s.refreshInterval}
                disabled={cannot !== null || busy}
                title={cannot ?? undefined}
                mono={false}
                options={[
                  ...(refresh ? [] : [{ value: s.refreshInterval, label: s.refreshInterval }]),
                  ...INTERVALS.map((v) => ({
                    value: v as string,
                    label: t(`elastic.set.every.${v}`),
                  })),
                ]}
                onChange={(v) => void set({ refreshInterval: v }, t("elastic.set.refreshSaved"))}
              />
            </div>
          </section>
          <section className="mn-card">
            <div className="mn-card-h">
              <div>
                <h3>{t("elastic.set.readOnly")}</h3>
                <p>{t(s.readOnly ? "elastic.set.readOnlyOn" : "elastic.set.readOnlyOff")}</p>
              </div>
              <MnSwitch
                on={s.readOnly}
                label={t("elastic.set.readOnly")}
                disabled={cannot !== null || busy}
                onChange={(on) =>
                  void set(
                    { readOnly: on },
                    t(on ? "elastic.set.nowReadOnly" : "elastic.set.nowWritable", { name }),
                  )
                }
              />
            </div>
          </section>
        </>
      ) : null}
      <section className="mn-card">
        <div className="mn-card-h">
          <div>
            <h3>{t("elastic.aliases")}</h3>
            <p>{t("elastic.set.aliasesText")}</p>
          </div>
        </div>
        {aliasesOf(all, name).map((x) => {
          const others = x.targets.length - 1;
          return (
            <div key={x.name} className="mn-rule">
              <Icon name="alt_route" size={15} />
              <span>
                <button type="button" className="es-name" onClick={() => open(x.name)}>
                  {x.name}
                </button>
              </span>
              {x.targets.some((y) => y.name === name && y.write) ? (
                <em>{t("elastic.set.writesHere")}</em>
              ) : others ? (
                <em>{t("elastic.set.shared", { count: others })}</em>
              ) : null}
              <button
                type="button"
                disabled={noAlias !== null}
                title={noAlias ?? t("elastic.remove")}
                aria-label={t("elastic.alias.removeNamed", { alias: x.name })}
                onClick={() =>
                  void attempt(
                    "alias",
                    name,
                    () => esSetAlias(handleId, name, x.name, false),
                    t("elastic.alias.removed", { alias: x.name, name }),
                  )
                }
              >
                <Icon name="close" size={14} />
              </button>
            </div>
          );
        })}
        <div className="mn-kv add es-alias-add">
          <input
            value={alias}
            onChange={(e) => setAlias(e.target.value)}
            placeholder={t("elastic.alias.new")}
            aria-label={t("elastic.alias.newLabel")}
            aria-invalid={problem !== null}
            disabled={noAlias !== null}
            title={noAlias ?? undefined}
            spellCheck={false}
            onKeyDown={(e) => {
              if (e.key === "Enter") void addAlias();
            }}
          />
          <span />
          <button
            type="button"
            disabled={!a || problem !== null || noAlias !== null}
            onClick={() => void addAlias()}
            aria-label={t("elastic.alias.addBtn")}
            title={t("elastic.alias.addBtn")}
          >
            <Icon name="add" size={14} />
          </button>
        </div>
        {problem ? <MnMsg bad>{problem}</MnMsg> : null}
      </section>
      <section className="mn-card danger">
        <div className="mn-card-h">
          <div>
            <h3>{t(closed ? "elastic.set.open" : "elastic.set.close")}</h3>
            <p>{t(closed ? "elastic.set.openText" : "elastic.set.closeText")}</p>
          </div>
          <Btn
            small
            variant="tonal"
            icon={closed ? "lock_open" : "lock"}
            disabled={index.system || noClose !== null}
            title={noClose ?? undefined}
            onClick={() =>
              void attempt(
                "close",
                name,
                () => esSetOpen(handleId, name, closed),
                t(closed ? "elastic.home.opened" : "elastic.home.didClose", { name }),
              )
            }
          >
            {t(closed ? "elastic.set.openBtn" : "elastic.set.closeBtn")}
          </Btn>
        </div>
        <div className="mn-card-h">
          <div>
            <h3>{t("elastic.set.delete")}</h3>
            <p>
              {t("elastic.set.deleteText")} {index.system ? t("elastic.set.systemText") : ""}
            </p>
          </div>
          <EsDangerBtn
            small
            icon="delete_forever"
            disabled={index.system || noDelete !== null}
            title={noDelete ?? undefined}
            onClick={() => setDel(true)}
          >
            {t("elastic.deleteDots")}
          </EsDangerBtn>
        </div>
      </section>
      {del ? <EsDelete info={info} onClose={() => setDel(false)} onDone={onGone} /> : null}
    </div>
  );
}
