// The approval dialog (ADR-0055): one change an agent proposed, shown to the
// user before anything runs.
//
// What it shows is the app's own reading of the request — the connection's
// name and environment from the registry, the rows from a dry-run SELECT —
// beside the two things the agent wrote: the statement and its reason. The
// reason is quoted and labelled as the agent's, because an agent may be
// acting on text it read from a table.
//
// Neither button is the default. Focus starts on the heading, so an Enter
// that was already on its way when the dialog appeared approves nothing.
// Closing the dialog answers nothing: the request stays pending.

import { useCallback, useEffect, useRef, useState } from "react";

import { appErrorMessage } from "../../../shared/api/error";
import { fmtNumber } from "../../../shared/i18n";
import { useT } from "../../../shared/i18n/useT";
import { Btn } from "../../../shared/ui/Btn";
import { EngineMark } from "../../../shared/ui/EngineMark";
import { EnvTag } from "../../../shared/ui/EnvTag";
import { Icon } from "../../../shared/ui/Icon";
import { Modal, ModalActions, ModalTitle } from "../../../shared/ui/Modal";
import { useToast } from "../../../shared/ui/toastContext";
import { RISK_KIND_KEYS, riskOf } from "../../workspaces/riskyStatement";
import {
  agentPendingApprove,
  agentPendingDeny,
  agentPendingPreview,
  type ChangePreview,
  type PendingChange,
} from "../api";
import { cellText, isNewValueColumn } from "../levels";
import { AgentAlphaTag } from "./AgentBits";
import "./AgentAccess.css";

type Busy = "approve" | "deny" | null;

export function AgentApprovalDialog({
  request,
  waiting,
  onAnswered,
  onSetAside,
}: {
  request: PendingChange;
  /** How many requests wait in all, this one included. */
  waiting: number;
  /** The request was answered, or is gone: re-read the list. */
  onAnswered: () => void;
  /** Closed without an answer. The request stays pending. */
  onSetAside: () => void;
}) {
  const t = useT();
  const toast = useToast();
  const headingRef = useRef<HTMLDivElement | null>(null);
  const [preview, setPreview] = useState<ChangePreview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  // The rows changed between the look and the click: nothing ran.
  const [moved, setMoved] = useState(false);
  const [busy, setBusy] = useState<Busy>(null);

  useEffect(() => {
    let live = true;
    agentPendingPreview(request.id)
      .then((p) => {
        if (live) setPreview(p);
      })
      .catch((err: unknown) => {
        if (live) setPreviewError(appErrorMessage(err, t("agents.approve.previewFailed")));
      });
    return () => {
      live = false;
    };
  }, [request.id, t]);

  const approve = useCallback(async () => {
    if (!preview) return;
    setBusy("approve");
    try {
      const result = await agentPendingApprove(request.id, preview.count);
      if (result.kind === "changed") {
        setPreview(result.preview);
        setMoved(true);
        return;
      }
      if (result.kind === "done") {
        toast(t("agents.approve.done", { count: result.rows }), "ok");
      } else {
        toast(t("agents.approve.failed", { message: result.message }), "err");
      }
      onAnswered();
    } catch (err) {
      toast(appErrorMessage(err, t("agents.approve.couldNot")), "err");
      onAnswered();
    } finally {
      setBusy(null);
    }
  }, [preview, request.id, toast, t, onAnswered]);

  const deny = useCallback(async () => {
    setBusy("deny");
    try {
      await agentPendingDeny(request.id);
      toast(t("agents.approve.denied"), "ok");
    } catch (err) {
      toast(appErrorMessage(err, t("agents.approve.couldNot")), "err");
    } finally {
      setBusy(null);
      onAnswered();
    }
  }, [request.id, toast, t, onAnswered]);

  const risk = riskOf(request.sql);
  const nothing = preview?.count === 0;
  const title = t("agents.approve.title");

  return (
    <Modal
      onClose={onSetAside}
      label={title}
      width={720}
      className="agt-approve"
      initialFocusRef={headingRef}
    >
      <div ref={headingRef} tabIndex={-1} className="agt-approve-head">
        <ModalTitle>
          <span className="agt-approve-title">
            <Icon name="smart_toy" size={18} /> {title}
            <AgentAlphaTag />
          </span>
        </ModalTitle>
      </div>

      <div className="agt-approve-body">
        <dl className="agt-approve-facts">
          <div>
            <dt>{t("agents.approve.from")}</dt>
            <dd>
              <b>{request.agent}</b>
              <span className="agt-approve-dim">{t("agents.approve.selfReported")}</span>
            </dd>
          </div>
          <div>
            <dt>{t("agents.approve.on")}</dt>
            <dd>
              <EngineMark engine={request.engine} size={16} />
              <b>{request.connectionName}</b>
              <EnvTag env={request.env} />
              {request.schema ? <span className="agt-approve-dim">{request.schema}</span> : null}
            </dd>
          </div>
        </dl>

        <section>
          <div className="agt-approve-label">{t("agents.approve.reason")}</div>
          <blockquote className="agt-approve-reason">
            {request.reason.trim() ? request.reason : t("agents.approve.noReason")}
          </blockquote>
        </section>

        <section>
          <div className="agt-approve-label">{t("agents.approve.statement")}</div>
          <pre className="agt-approve-sql">{request.sql}</pre>
        </section>

        {risk ? (
          <div className="agt-approve-warn danger" role="alert">
            <Icon name="warning" size={16} />
            <span>{t("agents.approve.risk", { kind: t(RISK_KIND_KEYS[risk]) })}</span>
          </div>
        ) : null}
        {moved ? (
          <div className="agt-approve-warn" role="alert">
            <Icon name="sync_problem" size={16} />
            <span>{t("agents.approve.moved")}</span>
          </div>
        ) : null}

        <section>
          <div className="agt-approve-label">{t("agents.approve.effect")}</div>
          {previewError ? (
            <p className="agt-approve-note">{previewError}</p>
          ) : !preview ? (
            <p className="agt-approve-note">{t("agents.approve.loading")}</p>
          ) : (
            <PreviewBody preview={preview} />
          )}
        </section>

        <p className="agt-approve-note">{t("agents.approve.historyNote")}</p>
      </div>

      <ModalActions>
        {waiting > 1 ? (
          <span className="agt-approve-queue">
            {t("agents.approve.queue", { count: waiting - 1 })}
          </span>
        ) : null}
        <Btn variant="text" onClick={onSetAside} disabled={busy !== null}>
          {t("agents.approve.later")}
        </Btn>
        <Btn variant="tonal" onClick={() => void deny()} disabled={busy !== null}>
          {t("agents.approve.deny")}
        </Btn>
        <button
          type="button"
          className="btn btn-danger"
          onClick={() => void approve()}
          disabled={busy !== null || !preview || nothing}
        >
          <Icon name="check" size={16} />
          <span>{busy === "approve" ? t("agents.approve.running") : t("agents.approve.run")}</span>
        </button>
      </ModalActions>
    </Modal>
  );
}

function PreviewBody({ preview }: { preview: ChangePreview }) {
  const t = useT();
  if (preview.kind === "insert") {
    return <p className="agt-approve-note">{t("agents.approve.insert")}</p>;
  }
  if (preview.count === null) {
    return (
      <p className="agt-approve-note">
        {t("agents.approve.noPreview")}
        {preview.unavailable ? " " + preview.unavailable : null}
      </p>
    );
  }
  if (preview.count === 0) {
    return (
      <div className="agt-approve-warn" role="alert">
        <Icon name="block" size={16} />
        <span>{t("agents.approve.nothing")}</span>
      </div>
    );
  }
  const table = preview.table ?? t("agents.approve.theTable");
  return (
    <>
      <p className="agt-approve-count">
        {preview.kind === "delete"
          ? t("agents.approve.willDelete", { count: preview.count, table })
          : t("agents.approve.willUpdate", { count: preview.count, table })}
      </p>
      <div className="agt-approve-rows">
        <table>
          <thead>
            <tr>
              {preview.columns.map((c, i) => (
                <th key={i} className={isNewValueColumn(c) ? "new" : undefined}>
                  {c}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {preview.rows.map((row, r) => (
              <tr key={r}>
                {row.map((cell, i) => (
                  <td
                    key={i}
                    className={
                      (isNewValueColumn(preview.columns[i] ?? "") ? "new" : "") +
                      (cell === null ? " null" : "")
                    }
                  >
                    {cellText(cell)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {preview.rows.length < preview.count ? (
        <p className="agt-approve-note">
          {t("agents.approve.firstRows", {
            shown: fmtNumber(preview.rows.length),
            total: fmtNumber(preview.count),
          })}
        </p>
      ) : null}
      <p className="agt-approve-note">
        {preview.kind === "update"
          ? t("agents.approve.updateLegend")
          : t("agents.approve.deleteLegend")}
      </p>
    </>
  );
}
