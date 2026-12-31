// Agent activity in a dialog (ADR-0055), for one connection or for all. Opened from
// Settings, where the connection need not be open, and from the workspaces
// that are not SQL, whose tabs are their own. SQL workspaces show the same
// view as a tab.
//
// Mounted once for the whole app; `viewing` in the store says for whom.

import { useT } from "../../../shared/i18n/useT";
import { IconBtn } from "../../../shared/ui/IconBtn";
import { Modal } from "../../../shared/ui/Modal";
import { useConnectionsStore } from "../../connections/state";
import { useSettingsStore } from "../../settings/state";
import { useAgentAccessStore } from "../state";
import { AgentActivity } from "./AgentActivityTab";
import "./AgentAccess.css";

export function AgentActivityModal() {
  const t = useT();
  const viewing = useAgentAccessStore((s) => s.viewing);
  const close = useAgentAccessStore((s) => s.closeActivity);
  const openSettings = useSettingsStore((s) => s.openSettings);
  const id = viewing?.connectionId ?? null;
  const connection = useConnectionsStore(
    (s) => s.savedConnections.find((c) => c.id === id) ?? null,
  );
  // Nothing asked for, or a connection that has since been deleted.
  if (!viewing || (id !== null && !connection)) return null;
  return (
    <Modal onClose={close} label={t("agents.tabTitle")} className="agt-activity-modal">
      <AgentActivity
        key={id ?? "all"}
        connection={connection}
        // Settings would open behind this dialog, or already is.
        onOpenSettings={() => {
          close();
          openSettings("agents");
        }}
        trailing={<IconBtn icon="close" onClick={close} title={t("common.close")} />}
      />
    </Modal>
  );
}
