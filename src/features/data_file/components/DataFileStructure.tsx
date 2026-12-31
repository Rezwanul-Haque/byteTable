// The Data tab's Structure mode — the browse grid's structure view, over a file.
//
// Reuses that view's chrome (StructureView.css) but is read-only and has no
// details rail: a delimited file declares no indexes, keys, defaults or DDL.
// Types and nullability are INFERRED from the values, so the columns that say
// how well the inference holds (filled, distinct, off-type) take their place.

import { useState } from "react";

import { Icon } from "../../../shared/ui/Icon";
import { IconBtn } from "../../../shared/ui/IconBtn";
import { useT } from "../../../shared/i18n/useT";
import "../../browse/shared/styles/StructureView.css";
import { TYPES } from "../core";
import type { DataFileDoc } from "../doc";

export function DataFileStructure({ doc }: { doc: DataFileDoc }) {
  const t = useT();
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const all = doc.analysis.cols;
  const cols = q ? all.filter((c) => c.name.toLowerCase().includes(q)) : all;

  return (
    <div className="structure-view">
      <div className="structure-head">
        <Icon name="account_tree" size={20} style={{ color: "var(--accent)" }} />
        <h2>{doc.table}</h2>
        <div style={{ flex: 1 }} />
        <div className="structure-chips">
          <span className="structure-chip">
            <b>{all.length}</b> {t("stv.chipColumns")}
          </span>
          <span className="structure-chip">
            <b>{doc.parsed.rows.length.toLocaleString()}</b> {t("common.rows")}
          </span>
        </div>
      </div>

      <div className="structure-body rail-collapsed">
        <section className="columns-pane">
          <div className="columns-pane-head">
            <h3>
              <Icon name="view_column" size={15} /> {t("ws.table.columns")}
            </h3>
            <div className="columns-search">
              <Icon name="search" size={14} style={{ color: "var(--text-faint)" }} />
              <input
                aria-label={t("stv.filterCols", { count: all.length })}
                placeholder={t("stv.filterColsDots", { count: all.length })}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                spellCheck={false}
              />
              {query ? (
                <IconBtn
                  icon="close"
                  size={12}
                  title={t("ws.scope.clear")}
                  onClick={() => setQuery("")}
                />
              ) : null}
            </div>
            <span className="columns-count">
              {q ? cols.length + " " + t("common.of") + " " + all.length : all.length}
            </span>
          </div>
          <div className="columns-scroll">
            <table className="structure-table">
              <thead>
                <tr>
                  <th className="st-num-h">#</th>
                  <th />
                  <th>{t("stv.hName")}</th>
                  <th>{t("stv.hType")}</th>
                  <th>{t("stv.hNullable")}</th>
                  <th>{t("dfile.statFilled")}</th>
                  <th>{t("dfile.statDistinct")}</th>
                  <th>{t("dfile.hOffType")}</th>
                </tr>
              </thead>
              <tbody>
                {cols.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="grid-empty-cell">
                      {t("stv.noColMatch", { query })}
                    </td>
                  </tr>
                ) : (
                  cols.map((c) => (
                    <tr key={c.index}>
                      <td className="st-num">{c.index + 1}</td>
                      <td className="st-icon">
                        <Icon
                          name={TYPES[c.type].icon}
                          size={14}
                          style={{ color: TYPES[c.type].color }}
                        />
                      </td>
                      <td className="st-name">{c.name}</td>
                      <td className="st-type">{TYPES[c.type].sql.toLowerCase()}</td>
                      <td>
                        {c.nulls > 0 ? (
                          <span className="cell-dim">NULL</span>
                        ) : (
                          <span className="cell-true">NOT NULL</span>
                        )}
                      </td>
                      <td>{Math.round(c.fill * 100)}%</td>
                      <td>{c.distinct.toLocaleString()}</td>
                      <td style={{ color: c.bad.length ? "var(--warn)" : "var(--text-faint)" }}>
                        {c.bad.length.toLocaleString()}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    </div>
  );
}
