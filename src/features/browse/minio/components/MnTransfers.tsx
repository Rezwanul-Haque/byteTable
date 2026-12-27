// The transfer list, floating over the bottom right of the workspace, and the
// question asked when a workspace closes with transfers still running.

import { useState } from "react";

import { useT } from "../../../../shared/i18n/useT";
import { Btn } from "../../../../shared/ui/Btn";
import { Icon } from "../../../../shared/ui/Icon";
import { IconBtn } from "../../../../shared/ui/IconBtn";
import {
  minioTransferCancel,
  minioTransferPause,
  minioTransferResume,
  minioTransfersClear,
  type Transfer,
} from "../api";
import { useMn } from "../context";
import { dirOf, fmtBytes, leaf } from "../objects";
import { isOpen, stopTransfers, useTransfersStore } from "../transfers";
import { MnModal } from "./MnBits";

function Row({ x, onShow }: { x: Transfer; onShow: (x: Transfer) => void }) {
  const t = useT();
  const { handleId } = useMn();
  const name = leaf(x.key);
  const pct = x.size ? Math.floor((x.done / x.size) * 100) : x.state === "done" ? 100 : 0;
  const stopped = x.state === "paused" || x.state === "failed";
  const open = isOpen(x);
  // A small upload is one request; there is nothing to pause.
  const pausable = x.dir === "down" || x.parts > 1 || stopped;
  const run = (call: Promise<void>) => void call.catch(() => {});
  const status =
    x.state === "queued"
      ? t("minio.x.queued")
      : x.state === "failed"
        ? (x.error ?? t("minio.x.failed"))
        : x.state === "paused"
          ? t("minio.x.pausedAt", { n: pct })
          : pct + "%" + (x.rate ? " · " + fmtBytes(x.rate) + "/s" : "");
  return (
    <div className={"mn-x " + x.state}>
      <Icon name={x.dir === "up" ? "upload" : "download"} size={15} />
      <div className="mn-x-b">
        <div className="mn-x-n">
          <span title={x.bucket + "/" + x.key}>{name}</span>
          <em>
            {x.state === "done"
              ? fmtBytes(x.size)
              : x.state === "cancelled"
                ? t("minio.x.cancelled")
                : t("minio.x.of", { done: fmtBytes(x.done), size: fmtBytes(x.size) })}
          </em>
        </div>
        {open ? (
          <>
            <div
              className="mn-x-bar"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={pct}
              aria-label={name}
            >
              <i style={{ width: pct + "%" }} />
            </div>
            <div className="mn-x-s">
              {status}
              {x.dir === "up" && x.parts > 1
                ? " · " + t("minio.x.part", { n: x.partsDone, total: x.parts })
                : ""}
            </div>
          </>
        ) : (
          <div className="mn-x-s" title={x.dir === "down" ? x.path : undefined}>
            {x.state === "cancelled"
              ? (x.error ?? t("minio.x.cleared"))
              : x.dir === "up"
                ? t("minio.x.uploadedTo", { where: x.bucket + "/" + dirOf(x.key) })
                : t("minio.x.savedTo", { path: x.path })}
          </div>
        )}
      </div>
      {open && pausable ? (
        <button
          type="button"
          onClick={() => run((stopped ? minioTransferResume : minioTransferPause)(handleId, x.id))}
          aria-label={t(stopped ? "minio.x.resumeName" : "minio.x.pauseName", { name })}
          title={t(stopped ? "minio.x.resume" : "minio.x.pause")}
        >
          <Icon name={stopped ? "play_arrow" : "pause"} size={15} />
        </button>
      ) : null}
      {open ? (
        <button
          type="button"
          onClick={() => run(minioTransferCancel(handleId, x.id))}
          aria-label={t("minio.x.cancelName", { name })}
          title={t("common.cancel")}
        >
          <Icon name="close" size={15} />
        </button>
      ) : null}
      {x.state === "done" && x.dir === "up" ? (
        <button
          type="button"
          onClick={() => onShow(x)}
          aria-label={t("minio.x.showName", { name })}
          title={t("minio.x.show")}
        >
          <Icon name="arrow_outward" size={15} />
        </button>
      ) : null}
    </div>
  );
}

export function MnTransfers({
  items,
  onClose,
  onShow,
}: {
  items: Transfer[];
  onClose: () => void;
  onShow: (x: Transfer) => void;
}) {
  const t = useT();
  const { handleId } = useMn();
  const running = items.filter(isOpen).length;
  return (
    <section className="mn-xfers" aria-label={t("minio.x.title")}>
      <div className="mn-x-h">
        <b>{t("minio.x.title")}</b>
        <span role="status">
          {running
            ? t("minio.x.running", { count: running })
            : items.length
              ? t("minio.x.allDone")
              : ""}
        </span>
        <div style={{ flex: 1 }} />
        {items.some((x) => !isOpen(x)) ? (
          <button
            type="button"
            className="mn-link"
            onClick={() => void minioTransfersClear(handleId).catch(() => {})}
          >
            {t("minio.x.clear")}
          </button>
        ) : null}
        <IconBtn icon="close" size={15} title={t("common.close")} onClick={onClose} />
      </div>
      {!items.length ? (
        <div className="ckv-empty small">
          <Icon name="swap_vert" size={22} />
          <b>{t("minio.x.none")}</b>
          <span>{t("minio.x.noneBody")}</span>
        </div>
      ) : null}
      <div className="mn-x-list">
        {items.map((x) => (
          <Row key={x.id} x={x} onShow={onShow} />
        ))}
      </div>
    </section>
  );
}

/** Mounted once by the App: the workspace being closed need not be in view. */
export function MnCloseGuard() {
  const t = useT();
  const pending = useTransfersStore((s) => s.pendingClose);
  const count = useTransfersStore((s) =>
    s.pendingClose ? (s.byHandle[s.pendingClose.handleId] ?? []).filter(isOpen).length : 0,
  );
  const [busy, setBusy] = useState(false);
  if (!pending) return null;
  const dismiss = () => useTransfersStore.setState({ pendingClose: null });
  const go = async () => {
    setBusy(true);
    await stopTransfers(pending.handleId);
    setBusy(false);
    dismiss();
    pending.close();
  };
  return (
    <MnModal title={t("minio.x.closeTitle", { name: pending.name })} onClose={dismiss} width={440}>
      <p className="cs-modal-p">{t("minio.x.closeBody", { count })}</p>
      <div className="modal-actions">
        <Btn variant="text" disabled={busy} onClick={dismiss}>
          {t("minio.x.keep")}
        </Btn>
        <button type="button" className="btn btn-danger" disabled={busy} onClick={() => void go()}>
          <span>{t("minio.x.closeAnyway")}</span>
        </button>
      </div>
    </MnModal>
  );
}
