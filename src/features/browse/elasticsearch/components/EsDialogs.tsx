// The Elasticsearch dialogs: a new index, deleting an index or a data stream by
// typing its name, a document as JSON, and deleting a document.

import { useRef, useState } from "react";

import { appErrorMessage } from "../../../../shared/api/error";
import { useT } from "../../../../shared/i18n/useT";
import { Btn } from "../../../../shared/ui/Btn";
import { useToast } from "../../../../shared/ui/toastContext";
import { AiFill } from "../../../assistant/components/AiBits";
import { slot } from "../../../assistant/logic";
import { esSaveIfOn } from "../../../change_history/documentWrites";
import { viewInHistory } from "../../../change_history/recording";
import { MnModal, MnMsg, MnNote } from "../../minio/components/MnBits";
import { fmtBytes } from "../../minio/objects";
import {
  esCreateIndex,
  esDeleteIndex,
  esDeleteStream,
  esDocument,
  esSaveDocs,
  type DocSave,
  type FieldInfo,
  type Hit,
} from "../api";
import { useEs } from "../context";
import { skeleton } from "../fields";
import { useLoad } from "../hooks/useLoad";
import {
  aliasesOf,
  infoOf,
  maxReplicas,
  nameProblem,
  writeIndexOf,
  writeTarget,
  type NameInfo,
} from "../names";
import { EsDangerBtn, EsError, EsStep } from "./EsBits";

export function EsNewIndex({
  onClose,
  onDone,
}: {
  onClose: () => void;
  onDone: (name: string) => void;
}) {
  const t = useT();
  const { all, handleId, attempt } = useEs();
  const [name, setName] = useState("");
  const [primaries, setPrimaries] = useState(1);
  const [replicas, setReplicas] = useState(1);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const n = name.trim();
  const problem = nameProblem(all, n);
  const max = maxReplicas(all);
  const go = async () => {
    if (!n || problem || busy) return;
    setBusy(true);
    const ok = await attempt(
      "create",
      "",
      () => esCreateIndex(handleId, n, primaries, replicas),
      t("elastic.new.done", { name: n }),
    );
    setBusy(false);
    if (ok) onDone(n);
  };
  return (
    <MnModal title={t("elastic.new.title")} onClose={onClose} initialFocusRef={input}>
      <label className="ckv-field">
        <span>
          {t("elastic.new.name")} <em>{t("elastic.new.nameHint")}</em>
        </span>
        <input
          ref={input}
          className={"ckv-input" + (problem ? " bad" : "")}
          value={name}
          spellCheck={false}
          aria-invalid={problem !== null}
          placeholder="orders-v2"
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void go();
          }}
        />
      </label>
      {problem ? <MnMsg bad>{t(`elastic.name.${problem}`)}</MnMsg> : null}
      <div className="mn-opt">
        <div>
          <b>{t("elastic.new.primaries")}</b>
          <span>{t("elastic.new.primariesText")}</span>
        </div>
        <EsStep
          value={primaries}
          min={1}
          max={12}
          label={t("elastic.new.primaries")}
          fewer={t("elastic.new.fewerPrimaries")}
          more={t("elastic.new.morePrimaries")}
          onChange={setPrimaries}
        />
      </div>
      <div className="mn-opt">
        <div>
          <b>{t("elastic.replicas")}</b>
          <span>
            {t("elastic.new.replicasText")}
            {max !== null && replicas > max ? " " + t("elastic.new.tooMany", { max }) : ""}
          </span>
        </div>
        <EsStep
          value={replicas}
          min={0}
          max={5}
          label={t("elastic.replicas")}
          fewer={t("elastic.set.fewer")}
          more={t("elastic.set.more")}
          onChange={setReplicas}
        />
      </div>
      <p className="cs-modal-p">{t("elastic.new.fieldsText")}</p>
      <div className="modal-actions">
        <span className="ckv-foot-note">
          {t("elastic.new.total", { count: primaries * (1 + replicas) })}
        </span>
        <Btn variant="text" onClick={onClose}>
          {t("common.cancel")}
        </Btn>
        <Btn
          variant="filled"
          icon="add"
          disabled={!n || problem !== null || busy}
          onClick={() => void go()}
        >
          {t("elastic.new.create")}
        </Btn>
      </div>
    </MnModal>
  );
}

/** Delete an index or a data stream. Its name has to be typed. */
export function EsDelete({
  info,
  onClose,
  onDone,
}: {
  info: NameInfo;
  onClose: () => void;
  onDone: () => void;
}) {
  const t = useT();
  const { all, handleId, production, attempt } = useEs();
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const { name } = info;
  const isStream = info.kind === "stream";
  const owner = all.streams.find((s) => writeIndexOf(s) === name);
  const aliases = isStream ? [] : aliasesOf(all, name).map((a) => a.name);
  const go = async () => {
    if (busy || typed.trim() !== name) return;
    setBusy(true);
    const ok = await attempt(
      "delete",
      name,
      () => (isStream ? esDeleteStream(handleId, name) : esDeleteIndex(handleId, name)),
      t("elastic.del.done", { name }),
    );
    setBusy(false);
    if (ok) onDone();
  };
  const facts = [
    info.docs === null ? "" : t("elastic.count.documents", { count: info.docs }),
    info.bytes === null ? "" : fmtBytes(info.bytes),
    isStream ? t("elastic.count.backing", { count: info.indices.length }) : "",
    production ? t("elastic.production") : "",
  ].filter(Boolean);
  return (
    <MnModal
      title={t(isStream ? "elastic.del.streamTitle" : "elastic.del.indexTitle")}
      onClose={onClose}
      width={490}
      initialFocusRef={input}
    >
      <div className="mn-del-what">
        <code>{name}</code>
        <span>{facts.join(" · ")}</span>
      </div>
      {owner ? (
        <MnNote tone="bad" icon="block" title={t("elastic.del.writeTitle")}>
          {t("elastic.del.writeText")}
        </MnNote>
      ) : (
        <>
          <MnNote tone="bad" icon="warning" title={t("elastic.permanent")}>
            {t("elastic.del.text")}
            {aliases.length
              ? " " + t("elastic.del.aliases", { count: aliases.length, names: aliases.join(", ") })
              : ""}
          </MnNote>
          <label className="ckv-field">
            <span>
              <AiFill
                text={t("elastic.del.type", { name: slot("name") })}
                slots={{ name: <code>{name}</code> }}
              />
            </span>
            <input
              ref={input}
              className="ckv-input"
              value={typed}
              spellCheck={false}
              autoComplete="off"
              onChange={(e) => setTyped(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void go();
              }}
            />
          </label>
        </>
      )}
      <div className="modal-actions">
        <Btn variant="text" onClick={onClose}>
          {t("common.cancel")}
        </Btn>
        <EsDangerBtn
          icon="delete_forever"
          disabled={!!owner || typed.trim() !== name || busy}
          onClick={() => void go()}
        >
          {t("common.delete")}
        </EsDangerBtn>
      </div>
    </MnModal>
  );
}

/** Add a document, or see and replace one, as JSON. */
export function EsDocEditor({
  info,
  fields,
  hit,
  copyOf,
  readOnlyNote,
  onClose,
}: {
  info: NameInfo;
  fields: FieldInfo[];
  /** The document to open; absent to add one. */
  hit?: Hit;
  /** Start the new document from this one. */
  copyOf?: Hit;
  /** Why it can only be looked at, or null. */
  readOnlyNote: string | null;
  onClose: () => void;
}) {
  const t = useT();
  const toast = useToast();
  const { handleId, changed, refuse } = useEs();
  const [id, setId] = useState("");
  const [draft, setDraft] = useState<string | null>(() =>
    hit || copyOf ? null : JSON.stringify(skeleton(fields, Date.now()), null, 2),
  );
  const [fail, setFail] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Read again rather than taken from the list: this is the text as stored,
  // with every digit of a long number, and the version the save is held to.
  const source = hit ?? copyOf;
  const stored = useLoad(source ? source.index + "/" + source.id : null, () =>
    esDocument(handleId, source!.index, source!.id, source!.routing),
  );
  const text = draft ?? stored.data?.text ?? "";
  const ready = !source || stored.data !== null;
  let bad: string | null = null;
  if (ready) {
    try {
      const v: unknown = JSON.parse(text);
      if (typeof v !== "object" || v === null || Array.isArray(v)) bad = t("elastic.doc.notObject");
    } catch (e) {
      bad = t("elastic.docs.badJson", { why: e instanceof Error ? e.message : String(e) });
    }
  }
  const target = writeTarget(info);
  const canSave = ready && bad === null && readOnlyNote === null && !busy;
  const save = async () => {
    if (!canSave) return;
    setBusy(true);
    const doc: DocSave = {
      index: hit?.index ?? info.name,
      ...(hit ? { id: hit.id } : id.trim() ? { id: id.trim() } : {}),
      ...(hit?.routing ? { routing: hit.routing } : {}),
      ...(hit && stored.data?.guard ? { guard: stored.data.guard } : {}),
      content: { text },
    };
    try {
      const recorded = await esSaveIfOn(handleId, [doc], "action");
      const [out] = recorded?.outcomes ?? (await esSaveDocs(handleId, [doc]));
      if (out?.written) {
        const { id: at, version, created } = out.written;
        toast(
          t(created ? "elastic.doc.added" : "elastic.doc.saved", { id: at, version }),
          "ok",
          recorded?.entry ? viewInHistory() : undefined,
        );
        changed();
        onClose();
        return;
      }
      setFail(out?.error ?? t("elastic.err.failed"));
      if (out?.denied) refuse("write", info.name, out.error ?? "");
    } catch (e) {
      setFail(appErrorMessage(e, t("elastic.err.failed")));
    }
    setBusy(false);
  };
  return (
    <MnModal
      title={t(!hit ? "elastic.doc.add" : readOnlyNote ? "elastic.doc.title" : "elastic.doc.edit")}
      onClose={onClose}
      width={620}
    >
      {hit ? (
        <div className="mn-del-what">
          <code>
            {hit.index} / {hit.id}
          </code>
          {stored.data?.version ? (
            <span>
              {readOnlyNote
                ? t("elastic.doc.version", { version: stored.data.version })
                : t("elastic.doc.versions", {
                    version: stored.data.version,
                    next: stored.data.version + 1,
                  })}
            </span>
          ) : null}
        </div>
      ) : (
        <label className="ckv-field">
          <span>
            {t("elastic.doc.id")} <em>{t("elastic.doc.idHint")}</em>
          </span>
          <input
            className="ckv-input"
            value={id}
            spellCheck={false}
            placeholder={t("elastic.doc.idPlaceholder")}
            onChange={(e) => setId(e.target.value)}
          />
        </label>
      )}
      <label className="ckv-field">
        <span>
          {t("elastic.doc.title")} <em>JSON</em>
        </span>
        <textarea
          className={"ckv-input ckv-area es-doc-area" + (bad ? " bad" : "")}
          value={text}
          spellCheck={false}
          readOnly={!ready || readOnlyNote !== null}
          aria-busy={!ready}
          onChange={(e) => {
            setDraft(e.target.value);
            setFail(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              void save();
            }
          }}
        />
      </label>
      {bad ? <MnMsg bad>{bad}</MnMsg> : null}
      {stored.error ? <EsError message={stored.error} /> : null}
      {fail ? <EsError message={fail} /> : null}
      <p className="cs-modal-p">
        {readOnlyNote ??
          (hit ? (
            t("elastic.doc.replaces")
          ) : target ? (
            <AiFill
              text={t("elastic.doc.landsIn", { name: slot("name") })}
              slots={{ name: <code>{target}</code> }}
            />
          ) : (
            t("elastic.doc.noWriteIndex")
          ))}
      </p>
      <div className="modal-actions">
        <Btn variant="text" onClick={onClose}>
          {t(readOnlyNote ? "common.close" : "common.cancel")}
        </Btn>
        {readOnlyNote ? null : (
          <Btn variant="filled" icon="save" disabled={!canSave} onClick={() => void save()}>
            {t(hit ? "common.save" : "elastic.doc.addBtn")}
          </Btn>
        )}
      </div>
    </MnModal>
  );
}

/** The delete dialog for a name, or nothing once it is gone. */
export function EsDeleteNamed({
  name,
  onClose,
  onDone,
}: {
  name: string;
  onClose: () => void;
  onDone: () => void;
}) {
  const { all } = useEs();
  const info = infoOf(all, name);
  return info ? <EsDelete info={info} onClose={onClose} onDone={onDone} /> : null;
}
