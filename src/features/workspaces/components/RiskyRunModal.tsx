// Confirm before a typed statement that wipes a whole table or more runs — an
// UPDATE / DELETE with no WHERE, a TRUNCATE, a DROP TABLE / DATABASE / SCHEMA
// (see `riskyStatement.ts` for what is flagged and why).
//
// One dialog per run: a batch lists every flagged statement and says the whole
// batch will run. Cancel holds the initial focus, so the Enter that fired the
// run cannot also confirm it.

import { useRef } from "react";

import { useT } from "../../../shared/i18n/useT";
import { Btn } from "../../../shared/ui/Btn";
import { Icon } from "../../../shared/ui/Icon";
import { Modal, ModalActions, ModalTitle } from "../../../shared/ui/Modal";
import { RISK_KIND_KEYS, type RiskyStatement } from "../riskyStatement";
// Reuse the truncate modal's destructive styling (.truncate-*, .btn-danger).
import "../../export/components/TruncateModal.css";
import "./RiskyRunModal.css";

const DANGER = "#e06c75";

export function RiskyRunModal({
  risks,
  total,
  onConfirm,
  onCancel,
}: {
  /** The flagged statements, in run order. Never empty. */
  risks: RiskyStatement[];
  /** How many statements the run holds in all. */
  total: number;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const t = useT();
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const title = t("risk.title", { count: total });

  return (
    <Modal
      onClose={onCancel}
      label={title}
      width={500}
      className="truncate-modal risky-modal"
      initialFocusRef={cancelRef}
    >
      <ModalTitle>
        <Icon name="warning" size={18} style={{ color: DANGER }} /> {title}
      </ModalTitle>
      <div className="truncate-body">
        <p>
          {total === 1 ? t("risk.intro.one") : t("risk.intro.some", { count: risks.length, total })}
        </p>
        <ul className="risky-list">
          {risks.map((r) => (
            <li key={r.index}>
              <div className="risky-reason">
                {total > 1 ? (
                  <span className="risky-no">{t("risk.statementNo", { n: r.index + 1 })}</span>
                ) : null}
                <b>{t(RISK_KIND_KEYS[r.kind])}</b>
              </div>
              <pre className="truncate-sql risky-sql">{r.sql}</pre>
            </li>
          ))}
        </ul>
      </div>
      <ModalActions>
        <Btn ref={cancelRef} variant="text" onClick={onCancel}>
          {t("common.cancel")}
        </Btn>
        <button type="button" className="btn btn-danger" onClick={onConfirm}>
          <Icon name="play_arrow" size={16} />
          <span>{t("risk.run")}</span>
        </button>
      </ModalActions>
    </Modal>
  );
}
