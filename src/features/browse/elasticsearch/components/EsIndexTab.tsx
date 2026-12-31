// One index, data stream or alias: Data and Structure on the switch, Settings
// and Shards as icons at the end of the toolbar.

import { useT } from "../../../../shared/i18n/useT";
import { Icon } from "../../../../shared/ui/Icon";
import { IconBtn } from "../../../../shared/ui/IconBtn";
import { fmtBytes } from "../../minio/objects";
import { esMapping } from "../api";
import { useEs } from "../context";
import { useLoad } from "../hooks/useLoad";
import { infoOf } from "../names";
import { useEsStore, type EsTab, type EsView } from "../workspaceTabs";
import { EsClosed, EsError, EsHealth } from "./EsBits";
import { EsDocs } from "./EsDocs";
import { EsMapping } from "./EsMapping";
import { EsSettings } from "./EsSettings";
import { EsShards } from "./EsShards";

export function EsIndexTab({
  tab,
  showing,
  onGone,
}: {
  tab: EsTab;
  /** This is the tab on screen. */
  showing: boolean;
  onGone: (name: string) => void;
}) {
  const t = useT();
  const { all, handleId, workspaceId, rev } = useEs();
  const patch = useEsStore((s) => s.patch);
  const name = tab.target ?? "";
  const info = infoOf(all, name);
  const mapping = useLoad(info ? name + "|" + rev : null, () => esMapping(handleId, name));
  if (!info) {
    return (
      <div className="cs-pane mn es">
        <div className="ckv-empty">
          <Icon name="table_rows" size={28} />
          <b>{t("elastic.tab.gone", { name })}</b>
          <span>{t("elastic.tab.goneText")}</span>
        </div>
      </div>
    );
  }
  const { view } = tab;
  const show = (next: EsView) =>
    patch(workspaceId, (s) => ({
      tabs: s.tabs.map((x) => (x.id === tab.id ? { ...x, view: next } : x)),
    }));
  const segBtn = (v: "docs" | "mapping", icon: string, label: string) => (
    <button
      type="button"
      role="tab"
      aria-selected={view === v}
      className={"seg-btn" + (view === v ? " active" : "")}
      onClick={() => show(v)}
    >
      <Icon name={icon} size={14} /> {label}
    </button>
  );
  const seg = (
    <div className="seg" role="tablist" aria-label={t("ws.table.viewMode")}>
      {segBtn("docs", "table", t("ws.table.data"))}
      {segBtn("mapping", "account_tree", t("ws.table.structure"))}
    </div>
  );
  // Visited less often than Data and Structure: icons, and a second click goes
  // back to Data.
  const tool = (v: "settings" | "shards", icon: string, title: string) => (
    <IconBtn
      icon={icon}
      title={title}
      active={view === v}
      aria-pressed={view === v}
      onClick={() => show(view === v ? "docs" : v)}
    />
  );
  const tools = (
    <>
      {tool("settings", "tune", t("elastic.tab.settingsTitle"))}
      {tool("shards", "dns", t("elastic.tab.shardsTitle"))}
    </>
  );
  const facts = [
    t(`elastic.kind.${info.kind}`),
    info.closed || info.docs === null ? "" : t("elastic.count.docs", { count: info.docs }),
    info.bytes === null ? "" : fmtBytes(info.bytes),
  ].filter(Boolean);
  const fields = mapping.data;
  return (
    <div className="cs-pane mn es" data-screen-label={"Elasticsearch " + info.kind + ": " + name}>
      {view !== "docs" || !fields ? (
        <div className="table-toolbar">
          {seg}
          {view === "settings" || view === "shards" ? (
            <span className="es-tview">
              {t(view === "settings" ? "elastic.settings" : "elastic.shards")}
            </span>
          ) : null}
          <div style={{ flex: 1 }} />
          <span className="es-tmeta">
            {info.closed ? <EsClosed /> : <EsHealth health={info.health} label />}
            <span className="es-sub">{facts.join(" · ")}</span>
          </span>
          {tools}
        </div>
      ) : null}
      {view === "settings" ? (
        <EsSettings info={info} onGone={() => onGone(name)} />
      ) : view === "shards" ? (
        <EsShards info={info} />
      ) : mapping.error ? (
        <EsError message={mapping.error} />
      ) : !fields ? (
        <div className="cs-loading">{t("elastic.loading")}</div>
      ) : view === "mapping" ? (
        <EsMapping info={info} fields={fields} />
      ) : null}
      {/* Kept while another view shows, so an open page and its place survive. */}
      {fields ? (
        <div style={{ display: view === "docs" ? "contents" : "none" }}>
          <EsDocs
            tabId={tab.id}
            info={info}
            fields={fields}
            seg={seg}
            tools={tools}
            showing={showing && view === "docs"}
          />
        </div>
      ) : null}
    </div>
  );
}
