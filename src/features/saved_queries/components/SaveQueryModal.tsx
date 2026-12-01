// Save a query in a NoSQL workspace: a name, the text (editable — a history
// entry or a fresh "New" can be tidied before it is kept), and whether it is
// attached to this workspace or shared with every workspace of the same
// language. The SQL tab saves from its own toolbar popover instead, which also
// carries the query's parameters; NoSQL saved queries have none.

import { useRef, useState } from "react";

import { appErrorMessage } from "../../../shared/api/error";
import { useT } from "../../../shared/i18n/useT";
import { Btn } from "../../../shared/ui/Btn";
import { Checkbox } from "../../../shared/ui/Checkbox";
import { Icon } from "../../../shared/ui/Icon";
import { Modal, ModalActions, ModalTitle } from "../../../shared/ui/Modal";
import { useToast } from "../../../shared/ui/toastContext";
import type { CellLang } from "../../notebooks/format";
import type { Workspace } from "../../workspaces/types";
import { useSavedQueriesStore } from "../state";
import "../../snippets/components/SnippetsDrawer.css"; // .snip-field / .snip-label / .snip-input
import "./SaveQueryModal.css";

export function SaveQueryModal({
  workspace,
  lang,
  initialText,
  onClose,
}: {
  workspace: Workspace;
  /** The workspace's language — the query is listed only where it runs. */
  lang: CellLang;
  /** What to save: a history entry's text, the editor's, or "" for New. */
  initialText: string;
  onClose: () => void;
}) {
  const t = useT();
  const toast = useToast();
  const save = useSavedQueriesStore((s) => s.save);
  const [name, setName] = useState("");
  const [text, setText] = useState(initialText);
  const [attach, setAttach] = useState(false);
  const [busy, setBusy] = useState(false);
  const nameRef = useRef<HTMLInputElement | null>(null);
  const canSave = text.trim() !== "" && !busy;

  const commit = () => {
    if (!canSave) return;
    const finalName = name.trim() || t("ws.sql.untitled");
    setBusy(true);
    void save({
      name: finalName,
      sql: text.trim(),
      lang,
      connectionId: attach ? workspace.saved.id : null,
    })
      .then(() => {
        toast(
          attach
            ? t("ws.sql.savedAttached", { name: finalName })
            : t("ws.sql.savedGlobal", { name: finalName }),
          "ok",
        );
        onClose();
      })
      .catch((err: unknown) => {
        setBusy(false);
        toast(appErrorMessage(err, t("ws.sql.saveFail")), "err");
      });
  };

  return (
    <Modal onClose={onClose} label={t("ws.sql.saveQuery")} width={520} initialFocusRef={nameRef}>
      <ModalTitle>
        <span className="sqm-title">
          <Icon name="bookmark_add" size={18} style={{ color: "var(--accent)" }} />
          {t("ws.sql.saveQuery")}
        </span>
      </ModalTitle>
      <div className="sqm-body">
        <label className="snip-field">
          <span className="snip-label">{t("ws.snip.name")}</span>
          <input
            ref={nameRef}
            className="snip-input"
            placeholder={t("ws.sql.queryName")}
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") commit();
            }}
            spellCheck={false}
          />
        </label>
        <label className="snip-field">
          <span className="snip-label">{t("savedq.text")}</span>
          <textarea
            className="snip-input snip-body"
            value={text}
            onChange={(e) => setText(e.target.value)}
            spellCheck={false}
          />
        </label>
        <label className="sqm-attach">
          <Checkbox checked={attach} onChange={(e) => setAttach(e.target.checked)} />
          <span>{t("ws.sql.attach")}</span>
        </label>
        <div className="sqm-note">
          {attach ? t("ws.sql.noteAttached", { name: workspace.name }) : t("savedq.noteGlobal")}
        </div>
      </div>
      <ModalActions>
        <Btn variant="text" onClick={onClose}>
          {t("common.cancel")}
        </Btn>
        <Btn variant="filled" icon="bookmark_add" onClick={commit} disabled={!canSave}>
          {t("common.save")}
        </Btn>
      </ModalActions>
    </Modal>
  );
}
