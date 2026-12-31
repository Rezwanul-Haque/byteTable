// Structure: the mapping, field by field, and adding one. A field that exists
// cannot be changed, and the page says so before and after.

import { useState } from "react";

import { useT } from "../../../../shared/i18n/useT";
import { Btn } from "../../../../shared/ui/Btn";
import { Icon } from "../../../../shared/ui/Icon";
import { Select } from "../../../../shared/ui/Select";
import { MnMsg } from "../../minio/components/MnBits";
import { esPutFields, type FieldInfo } from "../api";
import { useEs } from "../context";
import { isDate, isNumeric, isText, NEW_TYPES, newField, typeIcon } from "../fields";
import { infoOf, writeIndexOf, writeTarget, type NameInfo } from "../names";

type NewType = (typeof NEW_TYPES)[number];

export function EsMapping({ info, fields }: { info: NameInfo; fields: FieldInfo[] }) {
  const t = useT();
  const { all, handleId, blocked, attempt } = useEs();
  const [add, setAdd] = useState<{ path: string; type: NewType } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // A new field goes where new documents go; through an alias that can be a
  // data stream, whose own newest index is meant.
  const named = writeTarget(info);
  const stream = named ? infoOf(all, named)?.stream : undefined;
  const target = stream ? (writeIndexOf(stream) ?? null) : named;
  const refused = blocked("mapping", info.name);
  const save = async () => {
    if (!add || !target || busy) return;
    const made = newField(fields, add.path, add.type);
    if ("problem" in made) {
      setProblem(
        made.problem === "name"
          ? t("elastic.map.badName")
          : t(`elastic.map.${made.problem}`, { name: made.at }),
      );
      return;
    }
    setBusy(true);
    const ok = await attempt(
      "mapping",
      info.name,
      () => esPutFields(handleId, target, made.properties),
      t("elastic.map.added", { name: add.path.trim(), type: add.type }),
    );
    setBusy(false);
    if (ok) setAdd(null);
  };
  const found = (f: FieldInfo): string => {
    if (isText(f.type)) {
      return t(f.keyword ? "elastic.map.byWordsAndExact" : "elastic.map.byWords");
    }
    if (f.type === "nested") return t("elastic.map.byNested");
    if (f.group) return t("elastic.map.byObject");
    if (isDate(f.type)) return t("elastic.map.byDate");
    if (isNumeric(f.type)) return t("elastic.map.byNumber");
    if (f.type === "boolean") return t("elastic.map.byBoolean");
    if (f.type === "ip") return t("elastic.map.byIp");
    return t("elastic.map.byExact");
  };
  const sorts = (f: FieldInfo): string =>
    f.group
      ? ""
      : f.nested
        ? t("elastic.map.sortNested")
        : isText(f.type) && f.keyword
          ? t("elastic.map.sortKeyword")
          : t(f.sortable ? "elastic.yes" : "elastic.no");
  return (
    <div className="mn-set">
      <section className="mn-card">
        <div className="mn-card-h">
          <div>
            <h3>{t("elastic.map.title")}</h3>
            <p>
              {t("elastic.map.text")}{" "}
              {info.kind === "index"
                ? ""
                : t(info.kind === "alias" ? "elastic.map.ofAlias" : "elastic.map.ofStream")}
            </p>
          </div>
          {!add && target ? (
            <Btn
              small
              variant="tonal"
              icon="add"
              disabled={refused !== null || info.closed}
              title={refused ?? undefined}
              onClick={() => setAdd({ path: "", type: "keyword" })}
            >
              {t("elastic.map.add")}
            </Btn>
          ) : null}
        </div>
        {add ? (
          <div className="mn-ruleform">
            <label className="grow">
              <span>{t("elastic.map.name")}</span>
              <input
                autoFocus
                className={"ckv-input" + (problem ? " bad" : "")}
                aria-invalid={problem !== null}
                value={add.path}
                spellCheck={false}
                placeholder="customer.phone"
                onChange={(e) => {
                  setAdd({ ...add, path: e.target.value });
                  setProblem(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && add.path.trim()) void save();
                }}
              />
            </label>
            <label>
              <span>{t("elastic.map.type")}</span>
              <Select
                aria-label={t("elastic.map.type")}
                value={add.type}
                options={NEW_TYPES.map((x) => ({ value: x, label: x }))}
                onChange={(type) => setAdd({ ...add, type })}
              />
            </label>
            <Btn
              small
              variant="text"
              onClick={() => {
                setAdd(null);
                setProblem(null);
              }}
            >
              {t("common.cancel")}
            </Btn>
            <Btn
              small
              variant="filled"
              disabled={!add.path.trim() || busy}
              onClick={() => void save()}
            >
              {t("elastic.add")}
            </Btn>
            {problem ? (
              <MnMsg bad>{problem}</MnMsg>
            ) : (
              <MnMsg>
                {t("elastic.map.careful")}
                {info.kind !== "index" ? " " + t("elastic.map.goesTo", { name: target! }) : ""}
              </MnMsg>
            )}
          </div>
        ) : null}
        <div className="es-wide">
          <table className="cs-table es-table es-map">
            <thead>
              <tr>
                <th>{t("elastic.map.colField")}</th>
                <th>{t("elastic.map.type")}</th>
                <th>{t("elastic.map.colFound")}</th>
                <th>{t("elastic.map.colSort")}</th>
                <th>{t("elastic.map.colAnalyzer")}</th>
              </tr>
            </thead>
            <tbody>
              {fields.map((f) => {
                const parts = f.path.split(".");
                return (
                  <tr key={f.path} className={f.group ? "es-group" : ""}>
                    <td>
                      <span
                        className="es-fname"
                        style={{ paddingInlineStart: (parts.length - 1) * 14 }}
                      >
                        <Icon name={typeIcon(f.type)} size={13} /> {parts.at(-1)}
                        {parts.length > 1 ? <i>{f.path}</i> : null}
                      </span>
                    </td>
                    <td>
                      <code>{f.type}</code>
                      {f.keyword ? (
                        <span className="es-chip" title={t("elastic.map.keywordTitle")}>
                          + keyword
                        </span>
                      ) : null}
                    </td>
                    <td>{found(f)}</td>
                    <td>{sorts(f)}</td>
                    <td>{f.analyzer ?? ""}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {!fields.length ? <p className="mn-card-note">{t("elastic.map.none")}</p> : null}
      </section>
      <section className="mn-card">
        <div className="mn-card-h">
          <div>
            <h3>{t("elastic.map.changeTitle")}</h3>
            <p>{t("elastic.map.changeText")}</p>
          </div>
        </div>
      </section>
    </div>
  );
}
