// The strip an editor shows while masking hides part of what it would edit
// (NoSQL document / item / row editors): why it is read-only, and the one
// button that shows this record in the clear until the editor closes.

import { useT } from "../../../shared/i18n/useT";
import { Btn } from "../../../shared/ui/Btn";
import { Icon } from "../../../shared/ui/Icon";
import "./Masking.css";

export function MaskedNotice({ onReveal }: { onReveal: () => void }) {
  const t = useT();
  return (
    <div className="mask-notice" role="status">
      <Icon name="visibility_off" size={14} />
      <span className="mask-notice-text">{t("mask.docHidden")}</span>
      <Btn
        variant="tonal"
        small
        icon="visibility"
        onClick={onReveal}
        title={t("mask.docRevealHint")}
      >
        {t("mask.docReveal")}
      </Btn>
    </div>
  );
}
