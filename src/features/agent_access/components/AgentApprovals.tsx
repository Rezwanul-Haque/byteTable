// Mounted once for the whole app (ADR-0055): watches for changes agents
// proposed and shows the approval dialog for the oldest one.
//
// Once for the app rather than once per workspace, so a request is seen
// whether or not its connection is open in a tab, and never twice.
//
// The requests are written by another process (the `bytetable mcp` server),
// so they are polled. Polling runs only while agents may propose changes.

import { useEffect } from "react";

import { useSettingsStore } from "../../settings/state";
import { useAgentAccessStore } from "../state";
import { AgentApprovalDialog } from "./AgentApprovalDialog";

/** How often the waiting requests are re-read. */
const POLL_MS = 1500;

export function AgentApprovals() {
  const mcpOn = useSettingsStore((s) => s.settings.mcpOn);
  const mcpWrites = useSettingsStore((s) => s.settings.mcpWrites);
  const pending = useAgentAccessStore((s) => s.pending);
  const setAside = useAgentAccessStore((s) => s.setAside);
  const loadPending = useAgentAccessStore((s) => s.loadPending);
  const setAsideRequest = useAgentAccessStore((s) => s.setAsideRequest);

  const watching = mcpOn && mcpWrites;
  useEffect(() => {
    void loadPending();
    if (!watching) return;
    const timer = window.setInterval(() => void loadPending(), POLL_MS);
    return () => window.clearInterval(timer);
  }, [watching, loadPending]);

  // One at a time, oldest first.
  const request = watching ? pending.find((p) => !setAside.includes(p.id)) : undefined;
  if (!request) return null;
  return (
    <AgentApprovalDialog
      // A fresh dialog per request: no preview or warning carries over.
      key={request.id}
      request={request}
      waiting={pending.length}
      onAnswered={() => void loadPending()}
      onSetAside={() => setAsideRequest(request.id)}
    />
  );
}
