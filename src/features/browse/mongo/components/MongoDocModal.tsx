// MongoDB JSON document editor modal (M18 §18.3). Edits a document as JSON with
// ObjectId("…") / ISODate("…") preserved through the `{$oid}`/`{$date}` tags,
// shows live parse-error + $jsonSchema validation feedback, and saves via
// replaceOne (or insertOne for a new doc) behind the writer port. Delete is an
// explicit action (production-env confirm). Ported from the prototype's
// MongoDocModal.

import { useCallback, useRef, useState } from "react";

import { appErrorMessage } from "../../../../shared/api/error";
import { useT } from "../../../../shared/i18n/useT";
import { Btn } from "../../../../shared/ui/Btn";
import { Icon } from "../../../../shared/ui/Icon";
import { IconBtn } from "../../../../shared/ui/IconBtn";
import { useReadOnly } from "../../../../shared/ui/readOnlyContext";
import { BulkDeleteModal } from "../../../../shared/ui/BulkDeleteModal";
import { Modal } from "../../../../shared/ui/Modal";
import { useToast } from "../../../../shared/ui/toastContext";
import { mongoDeleteOne, mongoInsertOne, mongoReplaceOne, type MongoDoc } from "../api";
import {
  mongoDeleteIfOn,
  mongoInsertIfOn,
  mongoReplaceIfOn,
} from "../../../change_history/documentWrites";
import { recordsChanges, workspaceForHandle } from "../../../change_history/recording";
import { HistoryRowLink } from "../../../change_history/components/HistoryRowLink";
import type { CellValue } from "../../../../shared/api/engine";
import { highlightMongoJson, mongoParse, mongoStringify, validateAgainstSchema } from "../helpers";
import { MaskedNotice } from "../../../masking/components/MaskedNotice";
import { maskDoc, useMask, useOnMaskChange } from "../../../masking/state";
import "../../shared/styles/CellEditors.css"; // .jx-* token colours

export function MongoDocModal({
  doc,
  db,
  coll,
  handleId,
  validator,
  isNew,
  isProduction,
  onClose,
  onSaved,
}: {
  doc: MongoDoc;
  db: string;
  coll: string;
  handleId: string;
  validator?: unknown;
  isNew?: boolean;
  isProduction?: boolean;
  onClose: () => void;
  onSaved: () => void;
}) {
  const toast = useToast();
  const t = useT();
  const readOnly = useReadOnly();
  const [text, setText] = useState(() => mongoStringify(doc));
  const [dirty, setDirty] = useState(!!isNew);
  const [busy, setBusy] = useState(false);
  const [confirmDel, setConfirmDel] = useState(false);
  // Masking: a document with hidden parts opens as a masked, read-only view
  // until "Reveal to edit" shows THIS document in the clear (until the editor
  // closes, or masking is switched on again). The real JSON never reaches the
  // page while hidden — not even in a textarea's value.
  useMask();
  const [revealed, setRevealed] = useState(false);
  useOnMaskChange(useCallback((on: boolean) => on && setRevealed(false), []));
  const masked = isNew || revealed ? null : maskDoc(doc);
  const hidden = masked?.masked ? masked.value : null;
  const taRef = useRef<HTMLTextAreaElement>(null);
  const hlRef = useRef<HTMLPreElement>(null);

  // The highlight layer must scroll with the textarea or the colours slide off
  // the characters they belong to.
  const syncScroll = () => {
    if (taRef.current && hlRef.current) {
      hlRef.current.scrollTop = taRef.current.scrollTop;
      hlRef.current.scrollLeft = taRef.current.scrollLeft;
    }
  };

  let parsed: MongoDoc | null = null;
  let error: string | null = null;
  try {
    parsed = mongoParse(text);
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }
  const validationErr = parsed ? validateAgainstSchema(parsed, validator) : null;

  const save = async () => {
    if (error || !parsed) {
      toast(t("mongo.invalidJson"), "err");
      return;
    }
    if (validationErr) {
      toast(t("mongo.schemaFail", { err: validationErr }), "err");
      return;
    }
    setBusy(true);
    try {
      // Each write goes through the change history when this connection
      // records (the old document kept, so it can be undone); else plainly.
      if (isNew) {
        if (!(await mongoInsertIfOn(handleId, db, coll, [parsed], "grid"))) {
          await mongoInsertOne(handleId, db, coll, parsed);
        }
        toast(t("mongo.inserted", { ns: db + "." + coll }), "ok");
      } else {
        if (!(await mongoReplaceIfOn(handleId, db, coll, doc._id, parsed))) {
          await mongoReplaceOne(handleId, db, coll, doc._id, parsed);
        }
        toast(t("mongo.saved", { ns: db + "." + coll }), "ok");
      }
      onSaved();
      onClose();
    } catch (e) {
      toast(appErrorMessage(e, t("mongo.saveFail")), "err");
    } finally {
      setBusy(false);
    }
  };

  // The confirm modal owns the guard — on a production connection the collection
  // name has to be typed to arm it — and shows a failure inline, so this only
  // does the delete and lets it throw. A `window.confirm` stood here before, but
  // it does not block in the app's webview: the production check passed straight
  // through and the document was gone without a prompt.
  const historyWs = workspaceForHandle(handleId);
  const historyConn = historyWs && recordsChanges(historyWs) ? historyWs.saved.id : null;

  const del = async () => {
    if (!(await mongoDeleteIfOn(handleId, db, coll, [doc._id], "grid"))) {
      await mongoDeleteOne(handleId, db, coll, doc._id);
    }
    toast(t("mongo.docDeleted", { ns: db + "." + coll }), "ok");
  };

  return (
    <>
      <Modal onClose={onClose} className="json-modal mg-doc-modal">
        <div className="modal-title">
          <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
            <Icon name="data_object" size={17} style={{ color: "var(--accent)" }} />{" "}
            {isNew ? t("mongo.titleInsert") : t("mongo.titleEdit")}
            <span className="json-type-tag">
              {db}.{coll}
            </span>
            {validator ? (
              <span className="mg-validated">
                <Icon name="verified" size={12} /> {t("mongo.validated")}
              </span>
            ) : null}
            {dirty ? <span className="ddb-edit-dot" title={t("mongo.unsavedChanges")} /> : null}
          </span>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            {/* This document's entries in the Change history, when its
                connection records changes. */}
            {historyConn && !isNew ? (
              <HistoryRowLink
                connectionId={historyConn}
                table={coll}
                pk={["_id"]}
                keyVal={[doc._id as CellValue]}
              />
            ) : null}
            <IconBtn icon="close" onClick={onClose} title={t("common.close")} />
          </span>
        </div>
        {/* Transparent-text textarea over a <pre> highlight layer, their scroll
          positions kept in sync — the same shape as the shared JsonField, but
          with a Mongo tokenizer so ObjectId("…") / ISODate("…") colour too. */}
        {hidden !== null ? (
          <div className="mg-doc-code">
            <pre
              className="mg-doc-hl mg-doc-masked"
              aria-label={t("mongo.ariaDocJson")}
              // Escaped by `highlightMongoJson`; the masked copy only.
              dangerouslySetInnerHTML={{
                __html: highlightMongoJson(mongoStringify(hidden as MongoDoc)) + "\n",
              }}
            />
          </div>
        ) : (
          <div className="mg-doc-code">
            <pre
              className="mg-doc-hl"
              ref={hlRef}
              aria-hidden="true"
              // `highlightMongoJson` escapes &, < and > itself, so the only markup
              // here is its own token spans.
              dangerouslySetInnerHTML={{ __html: highlightMongoJson(text) + "\n" }}
            />
            <textarea
              ref={taRef}
              className="mg-doc-editor"
              spellCheck={false}
              autoCapitalize="off"
              autoComplete="off"
              aria-label={isNew ? t("mongo.ariaNewDocJson") : t("mongo.ariaDocJson")}
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                setDirty(true);
              }}
              onScroll={syncScroll}
            />
          </div>
        )}
        <div className="mg-doc-status">
          {hidden !== null ? (
            <MaskedNotice onReveal={() => setRevealed(true)} />
          ) : error ? (
            <span className="mg-doc-err">
              <Icon name="error" size={13} /> {error}
            </span>
          ) : validationErr ? (
            <span className="mg-doc-err">
              <Icon name="gpp_bad" size={13} /> {validationErr}
            </span>
          ) : (
            <span className="mg-doc-ok">
              <Icon name="check_circle" size={13} />{" "}
              {validator ? t("mongo.validSchema") : t("mongo.validJson")}
            </span>
          )}
          {hidden !== null ? null : <span className="mg-doc-hint">{t("mongo.oidHint")}</span>}
        </div>
        <div className="modal-actions ddb-item-actions">
          {!isNew && !readOnly ? (
            <Btn
              variant="text"
              small
              icon="delete"
              onClick={() => setConfirmDel(true)}
              className="mg-del-btn"
            >
              {t("common.delete")}
            </Btn>
          ) : null}
          <div style={{ flex: 1 }} />
          <Btn variant="text" small onClick={onClose}>
            {t("common.cancel")}
          </Btn>
          {/* Read-only: the modal becomes a document VIEWER — Cancel is the
              only way out, because there is nothing to write. */}
          {readOnly ? null : (
            <Btn
              icon="save"
              variant="filled"
              small
              disabled={hidden !== null || !dirty || !!error || !!validationErr || busy}
              onClick={() => void save()}
            >
              {isNew ? t("mongo.insert") : t("mongo.saveChanges")}
            </Btn>
          )}
        </div>
      </Modal>
      {/* Stacked over the editor (Esc closes the top-most modal): the same
          confirm the grid's bulk delete uses, for the one document. */}
      {confirmDel ? (
        <BulkDeleteModal
          count={1}
          target={coll}
          noun="document"
          isProduction={!!isProduction}
          onConfirm={del}
          onClose={() => setConfirmDel(false)}
          onDone={() => {
            onSaved();
            onClose();
          }}
        />
      ) : null}
    </>
  );
}
