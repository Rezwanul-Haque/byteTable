// Small shared pieces of the agent-access UI: the alpha tag and the level
// dropdown, used by Settings and by the activity tab alike.

import { useRef, useState } from "react";

import { appErrorMessage } from "../../../shared/api/error";
import { useT } from "../../../shared/i18n/useT";
import type { Engine, Env } from "../../../shared/types";
import { Btn } from "../../../shared/ui/Btn";
import { engineLabel } from "../../../shared/ui/engineMeta";
import { EnvTag } from "../../../shared/ui/EnvTag";
import { Modal, ModalActions, ModalTitle } from "../../../shared/ui/Modal";
import { Select } from "../../../shared/ui/Select";
import { useToast } from "../../../shared/ui/toastContext";
import { useSettingsStore } from "../../settings/state";
import type { Level } from "../api";
import { effectiveLevel, LEVEL_LABEL, LEVELS, supported, writeBlocked } from "../levels";
import { useAgentAccessStore } from "../state";
// The alpha pill is the assistant's: one look for "early, still being tried".
import "../../assistant/components/Assistant.css";
import "./AgentAccess.css";

/** "Alpha" as a superscript beside the feature's name. */
export function AgentAlphaTag() {
  const t = useT();
  return (
    <sup className="ai-alpha" title={t("agents.alpha.title")}>
      {t("ai.alpha")}
    </sup>
  );
}

/**
 * The level dropdown for one connection. Shows the level the connection will
 * actually behave at. "Read and write" is left out of the list while it cannot
 * be chosen (the shared Select has no disabled options); the legend beside the
 * list says why. Choosing it asks first, naming the connection and its
 * environment, so a production database with the wrong tag is noticed.
 */
export function AgentLevelSelect({
  connection,
}: {
  connection: { id: string; name: string; env: Env; engine: Engine; readOnly?: boolean };
}) {
  const t = useT();
  const toast = useToast();
  const mcpOn = useSettingsStore((s) => s.settings.mcpOn);
  const mcpWrites = useSettingsStore((s) => s.settings.mcpWrites);
  const stored = useAgentAccessStore((s) => s.levels[connection.id]);
  const setLevel = useAgentAccessStore((s) => s.setLevel);
  const [confirming, setConfirming] = useState(false);
  const cancelRef = useRef<HTMLButtonElement | null>(null);

  if (!supported(connection.engine)) {
    return (
      <span className="agt-unsupported" title={t("agents.sqlOnly.hint")}>
        {t("agents.sqlOnly", { engine: engineLabel(connection.engine) })}
      </span>
    );
  }
  const switches = { mcpOn, mcpWrites };
  // With agent access off every connection is Off; the dropdown still shows
  // what is stored, so the user can prepare levels before turning it on.
  const shown = effectiveLevel(
    stored,
    connection.env,
    connection.engine,
    { ...switches, mcpOn: true },
    connection.readOnly,
  );
  const blocked = writeBlocked(connection.env, connection.engine, switches, connection.readOnly);
  const store = (level: Level) => {
    void setLevel(connection.id, level).catch((err: unknown) => {
      toast(appErrorMessage(err, t("agents.level.failed")), "err");
    });
  };

  return (
    <>
      {confirming ? (
        <Modal
          onClose={() => setConfirming(false)}
          label={t("agents.raise.title")}
          width={460}
          initialFocusRef={cancelRef}
        >
          <ModalTitle>{t("agents.raise.title")}</ModalTitle>
          <div className="agt-raise">
            <p className="agt-raise-conn">
              <b>{connection.name}</b>
              <EnvTag env={connection.env} />
            </p>
            <p>{t("agents.raise.body")}</p>
            <p>{t("agents.raise.check")}</p>
          </div>
          <ModalActions>
            <Btn ref={cancelRef} variant="text" onClick={() => setConfirming(false)}>
              {t("common.cancel")}
            </Btn>
            <Btn
              variant="filled"
              onClick={() => {
                setConfirming(false);
                store("write");
              }}
            >
              {t("agents.raise.confirm")}
            </Btn>
          </ModalActions>
        </Modal>
      ) : null}
      <Select<Level>
        className="agt-level"
        mono={false}
        value={shown}
        aria-label={t("agents.level.aria", { name: connection.name })}
        options={LEVELS.filter((level) => level !== "write" || blocked === null).map((level) => ({
          value: level,
          label: t(LEVEL_LABEL[level]),
        }))}
        onChange={(level) => {
          if (level === "write" && shown !== "write") setConfirming(true);
          else store(level);
        }}
      />
    </>
  );
}
