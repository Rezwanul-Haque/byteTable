// The lines a change to a text value removes and adds, with the unchanged runs
// between them counted rather than listed. Shown before a write (the Consul
// editor's "What will change") and before an undo (the change history).

import { useMemo } from "react";

import { useT } from "../i18n/useT";
import { review } from "../lineDiff";
import "./LineDiff.css";

export function LineDiff({
  before,
  after,
  cap = 14,
  legend,
}: {
  before: string;
  after: string;
  /** How many removed and how many added lines are listed before "N more". */
  cap?: number;
  /** What the two kinds of line are, when "−" and "+" alone could be read
   *  either way (an undo removes the NEW value and adds the OLD one back). */
  legend?: { gone: string; came: string };
}) {
  const t = useT();
  const diff = useMemo(() => review(before, after, cap), [before, after, cap]);
  return (
    <div className="line-diff">
      {legend ? (
        <div className="legend">
          <span className="gone">
            <b>−</b> {legend.gone}
          </span>
          <span className="came">
            <b>+</b> {legend.came}
          </span>
        </div>
      ) : null}
      {diff.rows.map((r, i) =>
        r.t === "same" ? (
          <div key={i} className="same">
            {t("diff.unchanged", { count: r.n })}
          </div>
        ) : (
          <div key={i} className={r.t}>
            <i>{r.line}</i>
            <b aria-label={t(r.t === "gone" ? "diff.removedLine" : "diff.addedLine")}>
              {r.t === "gone" ? "−" : "+"}
            </b>
            <pre>{r.text || " "}</pre>
          </div>
        ),
      )}
      {diff.moreGone ? (
        <div className="same">{t("diff.moreRemoved", { count: diff.moreGone })}</div>
      ) : null}
      {diff.moreCame ? (
        <div className="same">{t("diff.moreAdded", { count: diff.moreCame })}</div>
      ) : null}
    </div>
  );
}
