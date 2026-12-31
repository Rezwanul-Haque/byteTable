// The assistant over a data file: the drawer the SQL tab of an engine has,
// hosted once per workspace. It reads the file's scratch table (columns and
// types; rows only when a message asks to), and an answer goes to the file's
// own SQL tab — placed there, never run.
//
// ⌘I belongs to it only on the SQL tab: on the Data tab the same keys add a row.

import { useEffect, useState } from "react";

import { useT } from "../../../shared/i18n/useT";
import { useToast } from "../../../shared/ui/toastContext";
import { AiPanel } from "../../assistant/components/AiPanel";
import { useAssistant } from "../../assistant/hooks/useAssistant";
import { openAiSettings } from "../../assistant/openSettings";
import { hostKey, useAssistantStore } from "../../assistant/state";
import { durableId, type Workspace } from "../../workspaces/types";
import { useDataFileStore } from "../state";

export function DataFileAiHost({
  workspace,
  sql,
  onSqlTab,
}: {
  workspace: Workspace;
  /** The SQL tab's text, which "explain" and "plan" are about. */
  sql: string;
  /** The SQL tab is on screen. */
  onSqlTab: boolean;
}) {
  const t = useT();
  const toast = useToast();
  const key = hostKey(workspace.id);
  const conn = { id: durableId(workspace), env: workspace.saved.env, name: workspace.saved.name };
  const { state } = useAssistant(conn);
  const open = useAssistantStore((s) => !!s.open[key]);
  const setOpen = useAssistantStore((s) => s.setOpen);
  const placeSql = useDataFileStore((s) => s.placeSql);
  const [askNonce, setAskNonce] = useState(0);

  useEffect(() => {
    if (!onSqlTab) return;
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== "i")
        return;
      e.preventDefault();
      if (open) setOpen(key, false);
      else if (state === "off") openAiSettings();
      else {
        setOpen(key, true);
        setAskNonce((n) => n + 1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onSqlTab, open, state, key, setOpen]);

  return (
    <>
      <div
        className={"drawer-scrim" + (open ? " show" : "")}
        onClick={() => setOpen(key, false)}
        aria-hidden="true"
      />
      <AiPanel
        tabId={key}
        wsKey={workspace.id}
        open={open}
        onClose={() => setOpen(key, false)}
        conn={conn}
        handleId={workspace.handleId}
        schemaName="main"
        engine={workspace.info.engine}
        getSql={() => sql}
        hasSql={sql.trim() !== ""}
        askNonce={askNonce}
        planRequest={null}
        askRequest={null}
        noIndexes
        onAccept={(next) => {
          placeSql(workspace.id, next);
          toast(t("ai.ask.placed"), "ok");
        }}
      />
    </>
  );
}
