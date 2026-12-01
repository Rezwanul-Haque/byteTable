// Update-available modal (ported from the prototype's updater.jsx) — wired to
// the real Tauri updater. Shows current→new version, release notes, then
// downloads + installs the signed update with a progress bar and relaunches.

import { useState } from "react";

import { openUrl } from "@tauri-apps/plugin-opener";
import { relaunch } from "@tauri-apps/plugin-process";

import { BrandMark } from "../../../shared/ui/BrandMark";
import { Btn } from "../../../shared/ui/Btn";
import { Icon } from "../../../shared/ui/Icon";
import { IconBtn } from "../../../shared/ui/IconBtn";
import { Modal, ModalActions } from "../../../shared/ui/Modal";
import { useToast } from "../../../shared/ui/toastContext";
import { useT } from "../../../shared/i18n/useT";
import { releaseUrl, skipVersion, type Update } from "../api";
import { formatReleaseDate } from "../releaseNotes";
import { ReleaseNotes } from "./ReleaseNotes";
import "./UpdateModal.css";

type Stage = "idle" | "downloading" | "ready" | "error";

export function UpdateModal({ update, onClose }: { update: Update; onClose: () => void }) {
  const toast = useToast();
  const t = useT();
  const [stage, setStage] = useState<Stage>("idle");
  const [pct, setPct] = useState(0);

  const version = update.version.replace(/^v/, "");
  const current = (update.currentVersion ?? "").replace(/^v/, "");
  const date = formatReleaseDate(update.date);
  const notes = update.body?.trim();

  const install = async () => {
    setStage("downloading");
    setPct(0);
    let downloaded = 0;
    let total = 0;
    try {
      await update.downloadAndInstall((event) => {
        switch (event.event) {
          case "Started":
            total = event.data.contentLength ?? 0;
            break;
          case "Progress":
            downloaded += event.data.chunkLength;
            setPct(total > 0 ? Math.min(100, Math.round((downloaded / total) * 100)) : 0);
            break;
          case "Finished":
            setPct(100);
            setStage("ready");
            break;
        }
      });
      // Relaunch into the freshly-installed version.
      toast(t("upd.restarting", { version }), "ok");
      await relaunch();
    } catch (err) {
      setStage("error");
      toast(err instanceof Error ? err.message : t("upd.err.failed"), "err");
    }
  };

  return (
    <Modal className="update-modal" width={480} label={t("upd.title")} onClose={onClose}>
      <div className="update-head">
        <div className="update-mark">
          <BrandMark size={26} blink />
        </div>
        <div style={{ flex: 1 }}>
          <div className="update-title">{t("upd.title")}</div>
          <div className="update-versions">
            {current ? <span className="ver-old">v{current}</span> : null}
            <Icon name="arrow_forward" size={14} style={{ color: "var(--text-faint)" }} />
            <span className="ver-new">v{version}</span>
            {date ? <span className="update-date">· {date}</span> : null}
          </div>
        </div>
        <IconBtn icon="close" onClick={onClose} title={t("common.close")} />
      </div>

      {notes ? (
        <div className="update-notes">
          <ReleaseNotes body={notes} />
        </div>
      ) : null}

      {stage === "downloading" || stage === "ready" ? (
        <div className="update-progress">
          <div className="update-progress-bar">
            <span style={{ width: pct + "%" }} />
          </div>
          <span className="update-progress-txt">
            {stage === "ready" ? t("upd.downloaded") : t("upd.downloading", { pct })}
          </span>
        </div>
      ) : null}

      <ModalActions>
        <button
          type="button"
          className="update-link"
          onClick={() => void openUrl(releaseUrl(version))}
        >
          <Icon name="open_in_new" size={13} />
          <span className="update-link-label">{t("upd.releaseNotes")}</span>
        </button>
        <div style={{ flex: 1 }} />
        {stage === "idle" || stage === "error" ? (
          <>
            <Btn
              variant="text"
              onClick={() => {
                skipVersion(version);
                toast(t("upd.skipped", { version }));
                onClose();
              }}
            >
              {t("upd.skip")}
            </Btn>
            <Btn variant="text" onClick={onClose}>
              {t("upd.later")}
            </Btn>
            <Btn variant="filled" icon="download" onClick={() => void install()}>
              {stage === "error" ? t("upd.retry") : t("upd.download")}
            </Btn>
          </>
        ) : (
          <Btn variant="text" onClick={onClose}>
            {t("upd.hide")}
          </Btn>
        )}
      </ModalActions>
    </Modal>
  );
}
