// Settings → Agent access (ADR-0055): the switch, how to connect an agent,
// the level per connection, the limits on a read, and what each tool does.
//
// Everything below the main switch is dimmed and inert while it is off, so
// the pane reads as one decision first and the detail after.

import { useEffect, useState } from "react";

import { fmtNumber } from "../../../shared/i18n";
import { useT } from "../../../shared/i18n/useT";
import { CopyButton } from "../../../shared/ui/CopyButton";
import { EngineMark } from "../../../shared/ui/EngineMark";
import { EnvTag } from "../../../shared/ui/EnvTag";
import { Icon } from "../../../shared/ui/Icon";
import { useConnectionsStore } from "../../connections/state";
import { MCP_ROW_CAPS, MCP_TIMEOUTS } from "../../settings/api";
import { SetRow, SetSeg, SetToggle } from "../../settings/components/SetControls";
import { useSettingsStore } from "../../settings/state";
import { agentServerPath } from "../api";
import {
  CLIENTS,
  clientSnippet,
  LEVEL_HINT,
  LEVEL_LABEL,
  LEVELS,
  TOOL_DOES,
  TOOL_NEEDS,
  TOOLS,
  type ClientId,
} from "../levels";
import { useAgentAccessStore } from "../state";
import { AgentAlphaTag, AgentLevelSelect } from "./AgentBits";
import "./AgentAccess.css";

const CLIENT_LABEL: Record<ClientId, string> = {
  "claude-code": "Claude Code",
  cursor: "Cursor",
  "claude-desktop": "Claude Desktop",
  other: "",
};

const CLIENT_WHERE = {
  "claude-code": "agents.set.where.claudeCode",
  cursor: "agents.set.where.cursor",
  "claude-desktop": "agents.set.where.claudeDesktop",
  other: "agents.set.where.other",
} as const;

export function AgentSettingsPane() {
  const t = useT();
  const settings = useSettingsStore((s) => s.settings);
  const setSetting = useSettingsStore((s) => s.setSetting);
  const connections = useConnectionsStore((s) => s.savedConnections);
  const loadLevels = useAgentAccessStore((s) => s.loadLevels);
  const [client, setClient] = useState<ClientId>("claude-code");
  // Until the backend answers (or with none at all, in plain browser dev),
  // the snippet shows the bare command name.
  const [path, setPath] = useState("bytetable");

  useEffect(() => {
    void loadLevels();
    agentServerPath()
      .then(setPath)
      .catch(() => undefined);
  }, [loadLevels]);

  const on = settings.mcpOn;
  const snippet = clientSnippet(client, path);

  return (
    <>
      <div className="set-section-label">
        {t("set.tab.agents")}
        <AgentAlphaTag />
      </div>
      <SetRow label={t("agents.set.on")} hint={t("agents.set.onHint")}>
        <SetToggle on={on} onChange={(v) => setSetting("mcpOn", v)} />
      </SetRow>
      <SetRow label={t("agents.set.writes")} hint={t("agents.set.writesHint")}>
        <SetToggle
          on={settings.mcpWrites}
          disabled={!on}
          onChange={(v) => setSetting("mcpWrites", v)}
        />
      </SetRow>

      {/* `inert` takes the dimmed half out of the tab order and away from
          assistive tech, not only out of reach of the pointer. */}
      <div className={"agt-rest" + (on ? "" : " off")} inert={!on}>
        <div className="set-section-label">{t("agents.set.connect")}</div>
        <SetSeg<ClientId>
          value={client}
          onChange={setClient}
          options={CLIENTS.map((id) => ({
            value: id,
            label: CLIENT_LABEL[id] || t("agents.set.client.other"),
          }))}
        />
        <p className="agt-where">{t(CLIENT_WHERE[client])}</p>
        <div className="agt-code">
          <pre>{snippet}</pre>
          <CopyButton text={snippet} label={t("agents.set.copy")} size={14} className="agt-copy" />
        </div>
        <p className="agt-where">{t("agents.set.restartNote")}</p>

        <div className="set-section-label">{t("agents.set.connections")}</div>
        {connections.length === 0 ? (
          <p className="agt-where">{t("agents.set.noConnections")}</p>
        ) : (
          <ul className="agt-conns">
            {connections.map((c) => (
              <li key={c.id}>
                <EngineMark engine={c.engine} size={18} />
                <span className="agt-conn-name">{c.name}</span>
                <EnvTag env={c.env} />
                <span className="agt-grow" />
                <AgentLevelSelect connection={c} />
              </li>
            ))}
          </ul>
        )}
        <dl className="agt-legend">
          {LEVELS.map((level) => (
            <div key={level}>
              <dt>{t(LEVEL_LABEL[level])}</dt>
              <dd>
                {t(LEVEL_HINT[level])}
                {level === "write" && !settings.mcpWrites
                  ? " " + t("agents.level.write.off")
                  : null}
              </dd>
            </div>
          ))}
        </dl>
        <p className="agt-where">{t("agents.set.prodNote")}</p>

        <div className="set-section-label">{t("agents.set.limits")}</div>
        <SetRow label={t("agents.set.mask")} hint={t("agents.set.maskHint")}>
          <SetToggle on={settings.mcpMask} onChange={(v) => setSetting("mcpMask", v)} />
        </SetRow>
        <SetRow label={t("agents.set.rowCap")} hint={t("agents.set.rowCapHint")}>
          <SetSeg
            value={settings.mcpRowCap}
            onChange={(v) => setSetting("mcpRowCap", v)}
            options={MCP_ROW_CAPS.map((v) => ({ value: v, label: fmtNumber(v) }))}
          />
        </SetRow>
        <SetRow label={t("agents.set.timeout")} hint={t("agents.set.timeoutHint")}>
          <SetSeg
            value={settings.mcpTimeout}
            onChange={(v) => setSetting("mcpTimeout", v)}
            options={MCP_TIMEOUTS.map((v) => ({
              value: v,
              label: t("agents.set.seconds", { n: v }),
            }))}
          />
        </SetRow>
        <SetRow label={t("agents.set.guard")} hint={t("agents.set.guardHint")}>
          <SetToggle on={settings.mcpGuard} onChange={(v) => setSetting("mcpGuard", v)} />
        </SetRow>

        <div className="set-section-label">{t("agents.set.tools")}</div>
        <table className="agt-tools">
          <tbody>
            {TOOLS.map((tool) => {
              // Not offered to agents at all while changes are off.
              const unavailable = tool === "propose_change" && !settings.mcpWrites;
              return (
                <tr key={tool} className={unavailable ? "unavailable" : undefined}>
                  <th scope="row">{tool}</th>
                  <td>
                    {t(TOOL_DOES[tool])}
                    {unavailable ? " " + t("agents.tool.notOffered") : null}
                  </td>
                  <td className="agt-tools-level">{t(LEVEL_LABEL[TOOL_NEEDS[tool]])}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="set-foot-note">
        <Icon name="laptop_mac" size={13} /> {t("agents.set.note")}
      </div>
    </>
  );
}
