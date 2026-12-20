// Settings modal (M20.2–20.5, M31, M44): a 6-tab dialog — Appearance, Fonts &
// text, Data grid, Language & region, Behavior, AI assistant — editing the global settings
// contract. Every change applies + persists immediately through the settings
// store (no Save button).
// Ported from the prototype's settings.jsx; the store replaces its useSettings.
//
// The modal's own chrome (title, tab labels, section labels, Reset all) is
// localized; the per-row labels and hints are part of the deferred workspace
// migration and stay English for now.

import { useEffect, useRef, useState } from "react";

import {
  // coverage, ← restore with the coverage bar + note in the Language pane
  fmtDate,
  fmtNumber,
  fmtRelative,
  fmtTime,
  LOCALES,
  REGIONS,
  type FirstDay,
  type LocaleId,
  type RegionId,
  type StringKey,
} from "../../../shared/i18n";
import { useT } from "../../../shared/i18n/useT";
import { LanguageMenu } from "../../../shared/ui/LanguageMenu";
import { Modal } from "../../../shared/ui/Modal";
import { Icon } from "../../../shared/ui/Icon";
import { IconBtn } from "../../../shared/ui/IconBtn";
import { Select } from "../../../shared/ui/Select";
import { useToast } from "../../../shared/ui/toastContext";
import type {
  AutoRefreshSec,
  WallpaperChoice,
  ConnectTimeoutSec,
  DefaultLimit,
  Density,
  EditorKeymap,
  ScopeSwitcher,
  Settings,
  SidebarSide,
} from "../api";
import {
  ACCENTS,
  monoMetaFor,
  MONO_FONTS,
  THEMES,
  type Theme,
  type ThemeId,
  UI_FONTS,
  type UiFontId,
} from "../catalogs";
import { platform } from "@tauri-apps/plugin-os";
import { openUrl } from "@tauri-apps/plugin-opener";
import { UPDATE_REPO } from "../../updater/api";
import { detectSystemMonos } from "../fonts";
import { renderSqlPreview } from "./sqlPreview";
import { DEFAULT_WALLPAPER, cachedWallpaperUrl, storeCustomWallpaper } from "../wallpaper";
import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import { useSettingsStore, type SettingsTabId } from "../state";
import { AiSettingsPane } from "../../assistant/components/AiSettingsPane";
import { AiAlphaTag } from "../../assistant/components/AiBits";
import { HistorySettingsPane } from "../../change_history/components/HistorySettingsPane";
import { AgentSettingsPane } from "../../agent_access/components/AgentSettingsPane";
import { MaskSettingsPane } from "../../masking/components/MaskSettingsPane";
import { SetRow, SetSeg, SetToggle } from "./SetControls";
import "./SettingsModal.css";

// Each tab carries the KEY of its label, never the label itself — the nav is
// re-rendered through t() so a language switch relabels it in place (M31).
const TABS: { id: SettingsTabId; key: StringKey; icon: string }[] = [
  { id: "appearance", key: "set.tab.appearance", icon: "palette" },
  { id: "fonts", key: "set.tab.fonts", icon: "text_fields" },
  { id: "grid", key: "set.tab.grid", icon: "table_rows" },
  { id: "language", key: "set.tab.language", icon: "translate" },
  { id: "behavior", key: "set.tab.behavior", icon: "tune" },
  { id: "masking", key: "set.tab.masking", icon: "visibility_off" },
  { id: "history", key: "set.tab.history", icon: "history" },
  { id: "ai", key: "set.tab.ai", icon: "auto_awesome" },
  { id: "agents", key: "set.tab.agents", icon: "smart_toy" },
];

// The region picker reads its labels through the locale (`set.region.*`) rather
// than from the `REGIONS` metadata, which carries ids only — so the list follows
// the interface language, exactly like the tabs above.
function regionKey(id: RegionId): StringKey {
  return `set.region.${id}` as StringKey;
}

// ---- small controls (ported from settings.jsx) ----

function ThemeSwatch({
  id,
  theme,
  active,
  onPick,
}: {
  id: ThemeId;
  theme: Theme;
  active: boolean;
  onPick: (id: ThemeId) => void;
}) {
  return (
    <button
      type="button"
      className={"set-theme" + (active ? " active" : "")}
      onClick={() => onPick(id)}
      title={theme.label}
      aria-pressed={active}
    >
      {/* A material theme previews the MATERIAL, not only its colours — a
          translucent bg0 would just look grey. Frosted draws its blooms from
          CSS (`.glass-frosted`); Liquid shows the wallpaper it actually uses,
          which has to come from here because the bundled asset's URL is a
          build artefact no stylesheet can name. Both share the frosted bar
          from `.glass`. */}
      <div
        className={"set-theme-prev" + (theme.material ? " glass glass-" + theme.material : "")}
        style={
          theme.material === "liquid"
            ? {
                background: `#0c1220 url("${DEFAULT_WALLPAPER}") center / cover`,
                borderColor: theme.border,
              }
            : { background: theme.swatchBg ?? theme.bg0, borderColor: theme.border }
        }
      >
        <div className="set-theme-bar" style={{ background: theme.swatchBar ?? theme.bg1 }}>
          <span style={{ background: theme.accent }} />
          <span style={{ background: theme.dim }} />
        </div>
        <div className="set-theme-body">
          <i style={{ background: theme.text, width: "60%" }} />
          <i style={{ background: theme.dim, width: "85%" }} />
          <i style={{ background: theme.accent, width: "40%" }} />
        </div>
      </div>
      <div className="set-theme-name">
        {theme.label}
        {active ? (
          <Icon name="check_circle" size={13} fill={1} style={{ color: "var(--accent)" }} />
        ) : null}
      </div>
    </button>
  );
}

/**
 * Liquid Glass's wallpaper picker (M38 Task 2). Three swatches showing the
 * actual image — the bundled default, the user's own, and none — plus a
 * button to choose a file.
 *
 * The file goes through the NATIVE dialog and is copied into the app's config
 * directory by the backend. A browser build would read it as a data URL and
 * stash it in localStorage; a desktop app has a real filesystem, and a photo
 * inlined into the settings blob is how you corrupt every other preference.
 */
function WallpaperPicker({
  choice,
  onPick,
}: {
  choice: WallpaperChoice;
  onPick: (choice: WallpaperChoice) => void;
}) {
  const toast = useToast();
  // The custom image's url(), if one has ever been stored. Kept in state so
  // the swatch updates the moment a new file is chosen.
  const [customUrl, setCustomUrl] = useState<string | null>(() =>
    choice === "custom" ? cachedWallpaperUrl() : null,
  );

  const chooseFile = async () => {
    try {
      const path = await openFileDialog({
        multiple: false,
        directory: false,
        filters: [{ name: "Images", extensions: ["png", "jpg", "jpeg", "webp", "avif", "gif"] }],
      });
      if (typeof path !== "string") return;
      setCustomUrl(await storeCustomWallpaper(path));
      onPick("custom");
      toast("Wallpaper set", "ok");
    } catch {
      toast("That image could not be used as a wallpaper", "err");
    }
  };

  const options: { id: WallpaperChoice; label: string; url: string | null }[] = [
    { id: "default", label: "Default", url: `url("${DEFAULT_WALLPAPER}")` },
    { id: "custom", label: "Your image", url: customUrl },
    { id: "none", label: "None", url: null },
  ];

  return (
    <div className="set-walls">
      {options.map((w) => (
        <button
          key={w.id}
          type="button"
          className={"set-wall" + (choice === w.id ? " active" : "")}
          title={w.label}
          aria-pressed={choice === w.id}
          style={w.url ? { backgroundImage: w.url } : undefined}
          onClick={() => {
            // "Your image" with nothing stored opens the picker instead of
            // selecting an empty wallpaper.
            if (w.id === "custom" && !w.url) return void chooseFile();
            onPick(w.id);
          }}
        >
          {w.id === "custom" && !w.url ? <Icon name="add_photo_alternate" size={16} /> : null}
          {w.id === "none" ? <Icon name="block" size={15} /> : null}
          <span className="set-wall-label">{w.label}</span>
        </button>
      ))}
      <button type="button" className="set-wall-pick" onClick={() => void chooseFile()}>
        <Icon name="upload" size={13} /> {customUrl ? "Replace image" : "Choose image"}
      </button>
    </div>
  );
}

const SQL_SAMPLE =
  "SELECT id, name, total\nFROM orders\nWHERE total >= 1000  -- 0O1l => != <=\nORDER BY created_at DESC\nLIMIT 10;";

function FontPreview({ stack }: { stack: string }) {
  return (
    <pre className="set-font-prev" style={{ fontFamily: stack }}>
      {renderSqlPreview(SQL_SAMPLE)}
    </pre>
  );
}

// Dropdown: bundled web fonts + canvas-probed system monos, with an optional
// queryLocalFonts() "Load all…" path on Chromium.
function MonoFontPicker({ value, onChange }: { value: string; onChange: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const [sysFonts, setSysFonts] = useState<string[]>([]);
  const ref = useRef<HTMLDivElement | null>(null);

  // Probe installed monospace faces when the menu first opens — synchronous +
  // cached, no permission. Done in the open handler (not an effect) so it
  // never triggers a cascading render.
  const toggleOpen = () => {
    const next = !open;
    setOpen(next);
    if (next && !sysFonts.length) setSysFonts(detectSystemMonos());
  };

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && e.target instanceof Node && !ref.current.contains(e.target))
        setOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [open]);

  const meta = monoMetaFor(value);
  const bundled = Object.entries(MONO_FONTS);

  const loadAll = async () => {
    const q = (window as unknown as { queryLocalFonts?: () => Promise<{ family: string }[]> })
      .queryLocalFonts;
    if (!q) return;
    try {
      const fonts = await q();
      const fams = Array.from(new Set(fonts.map((f) => f.family))).filter((f) =>
        /mono|consol|courier|code|typewriter|terminal/i.test(f),
      );
      setSysFonts((prev) => Array.from(new Set(prev.concat(fams))).sort());
    } catch {
      /* permission denied — keep the probed list */
    }
  };

  const pick = (id: string) => {
    onChange(id);
    setOpen(false);
  };

  const hasQueryLocalFonts = "queryLocalFonts" in window;

  return (
    <div className="mono-picker" ref={ref}>
      <button
        type="button"
        className={"mono-picker-btn" + (open ? " open" : "")}
        onClick={toggleOpen}
        aria-haspopup="listbox"
        aria-expanded={open}
      >
        <span className="mono-picker-val" style={{ fontFamily: meta.stack }}>
          {meta.label}
        </span>
        {meta.system ? (
          <span className="mono-picker-tag sys">system</span>
        ) : meta.google ? (
          <span className="mono-picker-tag">bundled</span>
        ) : null}
        {meta.liga ? <span className="set-liga-tag">ligatures</span> : null}
        <span className="mono-picker-sample" style={{ fontFamily: meta.stack }}>
          {"=> != <= 0O1l"}
        </span>
        <Icon name={open ? "expand_less" : "expand_more"} size={18} />
      </button>
      {open ? (
        <div className="mono-picker-menu" role="listbox">
          <div className="mono-picker-group">Bundled with ByteTable</div>
          {bundled.map(([id, f]) => (
            <button
              key={id}
              type="button"
              role="option"
              aria-selected={value === id}
              className={"mono-picker-item" + (value === id ? " on" : "")}
              onClick={() => pick(id)}
            >
              <span className="mono-picker-item-name" style={{ fontFamily: f.stack }}>
                {f.label}
              </span>
              {f.liga ? <span className="set-liga-tag">lig</span> : null}
              {value === id ? (
                <Icon name="check" size={15} style={{ color: "var(--accent)" }} />
              ) : null}
            </button>
          ))}
          <div className="mono-picker-group">
            System fonts
            <span className="mono-picker-group-n">{sysFonts.length} detected</span>
          </div>
          {sysFonts.length ? (
            sysFonts.map((fam) => {
              const id = "sys:" + fam;
              return (
                <button
                  key={id}
                  type="button"
                  role="option"
                  aria-selected={value === id}
                  className={"mono-picker-item" + (value === id ? " on" : "")}
                  onClick={() => pick(id)}
                >
                  <span
                    className="mono-picker-item-name"
                    style={{ fontFamily: `'${fam}', monospace` }}
                  >
                    {fam}
                  </span>
                  {value === id ? (
                    <Icon name="check" size={15} style={{ color: "var(--accent)" }} />
                  ) : null}
                </button>
              );
            })
          ) : (
            <div className="mono-picker-empty">
              No extra monospace fonts detected on this device.
            </div>
          )}
          {hasQueryLocalFonts ? (
            <button type="button" className="mono-picker-loadall" onClick={() => void loadAll()}>
              <Icon name="travel_explore" size={14} /> Load all installed fonts…
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

// ---- Language & region (M31 Task 3) ----

/** The translator's guide the "contributions welcome" note points at. */
const TRANSLATING_GUIDE_URL = `https://github.com/${UPDATE_REPO}/blob/main/docs/TRANSLATING.md`;

/** Open a URL in the OS browser; window.open fallback in plain-browser dev.
 *  The app never navigates its own webview away.
 *
 *  Rejections are propagated, NOT swallowed: `openUrl` fails silently when the
 *  URL is outside the opener capability's allowlist
 *  (src-tauri/capabilities/default.json) or the OS has no handler, and a dead
 *  link that reports nothing is indistinguishable from a dead click. */
async function openExternal(url: string): Promise<void> {
  if ("__TAURI_INTERNALS__" in window) {
    await openUrl(url);
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

/**
 * The trigger for the language list: shows the active locale, drops the shared
 * LanguageMenu (the same list the sidebar's language chip opens).
 *
 * The "N% translated" note below is commented out rather than deleted, as is
 * the coverage bar in LanguageMenu — `coverage()` measures translated keys ÷
 * English keys, but only the shell is keyed at all, so a locale with every key
 * still shows a mostly-English app and "100% translated" would be a false
 * claim. Both go back when the number means what it says.
 */
function LanguagePicker({
  value,
  onChange,
}: {
  value: LocaleId;
  onChange: (code: LocaleId) => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && e.target instanceof Node && !ref.current.contains(e.target))
        setOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [open]);

  const current = LOCALES[value] ?? LOCALES.en;

  return (
    <div className="lang-picker" ref={ref}>
      <button
        type="button"
        className="lang-trigger"
        onClick={() => setOpen((o) => !o)}
        aria-haspopup="listbox"
        aria-expanded={open}
      >
        <span className="lang-endonym">{current.endonym}</span>
        <span className="lang-name">{current.name}</span>
        {current.dir === "rtl" ? <span className="lang-rtl-tag">RTL</span> : null}
        <span style={{ flex: 1 }} />
        <Icon name="expand_more" size={15} style={{ color: "var(--text-faint)" }} />
      </button>
      {open ? (
        <LanguageMenu
          value={value}
          onPick={(code) => {
            onChange(code);
            setOpen(false);
          }}
          className="lang-pop-anchored"
        />
      ) : null}
    </div>
  );
}

function LanguagePane({
  settings,
  setSetting,
}: {
  settings: Settings;
  setSetting: <K extends keyof Settings>(key: K, value: Settings[K]) => void;
}) {
  const t = useT();
  const toast = useToast();
  const current = LOCALES[settings.locale] ?? LOCALES.en;
  // const pct = coverage(settings.locale);
  // Recomputed every render, so the card reflects the language AND the region
  // controls the moment either changes.
  const now = new Date();

  return (
    <>
      <div className="set-section-label">{t("set.sec.language")}</div>
      <SetRow label={t("set.lang.pick")} hint={t("set.lang.hint")}>
        <LanguagePicker value={settings.locale} onChange={(code) => setSetting("locale", code)} />
      </SetRow>
      {/* Coverage note — restore together with the bar in LanguagePicker:
      {pct < 100 ? (
        <div className="lang-note">
          <Icon name="info" size={14} />
          <span>
            {t("set.lang.coverage", { pct })} · {t("set.lang.machine")}
          </span>
        </div>
      ) : null}
      */}
      {current.dir === "rtl" ? (
        <SetRow label={t("set.lang.rtl")} hint={t("set.lang.rtlHint")}>
          <span className="lang-auto-tag">
            <Icon name="check" size={13} /> auto
          </span>
        </SetRow>
      ) : null}

      <div className="set-section-label">{t("set.sec.formats")}</div>
      <SetRow label={t("set.lang.region")} hint={t("set.lang.regionHint")}>
        <Select
          className="set-select"
          value={settings.region}
          onChange={(id) => setSetting("region", id)}
          mono={false}
          options={REGIONS.map((r) => ({ value: r.id, label: t(regionKey(r.id)) }))}
        />
      </SetRow>
      <SetRow label={t("set.lang.clock")}>
        <SetSeg
          value={settings.hour12 ? "12" : "24"}
          onChange={(v) => setSetting("hour12", v === "12")}
          options={[
            { value: "24", label: t("set.lang.clock24") },
            { value: "12", label: t("set.lang.clock12") },
          ]}
        />
      </SetRow>
      <SetRow label={t("set.lang.firstDay")}>
        <SetSeg<FirstDay>
          value={settings.firstDay}
          onChange={(v) => setSetting("firstDay", v)}
          options={[
            { value: "auto", label: "Auto" },
            { value: "mon", label: "Mon" },
            { value: "sun", label: "Sun" },
            { value: "sat", label: "Sat" },
          ]}
        />
      </SetRow>

      <div className="set-section-label">{t("set.lang.preview")}</div>
      <div className="lang-preview">
        <div className="lang-pv-row">
          <span>{t("set.lang.previewDate")}</span>
          <b>{fmtDate(now, { dateStyle: "full" })}</b>
        </div>
        <div className="lang-pv-row">
          <span>{t("set.lang.previewNumber")}</span>
          <b>{fmtNumber(1234567.89)}</b>
        </div>
        <div className="lang-pv-row">
          <span>{t("set.lang.previewRel")}</span>
          <b>
            {fmtRelative(-3, "day")} · {fmtTime(now)}
          </b>
        </div>
        <div className="lang-pv-row">
          <span>{t("set.lang.previewRows")}</span>
          <b>
            {t("set.rowsFound", { count: 1 })} · {t("set.rowsFound", { count: 3128 })}
          </b>
        </div>
      </div>
      <div className="lang-note">
        <Icon name="database" size={14} />
        <span>{t("set.lang.dataNote")}</span>
      </div>
      <button
        type="button"
        className="lang-note subtle lang-note-link"
        title={TRANSLATING_GUIDE_URL}
        onClick={() => {
          void openExternal(TRANSLATING_GUIDE_URL).catch((error: unknown) => {
            toast(`Could not open ${TRANSLATING_GUIDE_URL} — ${String(error)}`, "err");
          });
        }}
      >
        <Icon name="volunteer_activism" size={14} />
        <span>{t("set.lang.contribute")}</span>
        <Icon name="open_in_new" size={13} className="lang-note-ext" />
      </button>
    </>
  );
}

// ---- the modal ----

interface SettingsModalProps {
  /** The tab to open on — whichever surface opened the modal picks it. */
  tab: SettingsTabId;
  onClose: () => void;
}

export function SettingsModal({ tab: initialTab, onClose }: SettingsModalProps) {
  const settings = useSettingsStore((s) => s.settings);
  const setSettingRaw = useSettingsStore((s) => s.setSetting);
  const reset = useSettingsStore((s) => s.reset);
  const toast = useToast();
  const t = useT();
  // Which tab the opener asked for; changing it afterwards is local state, so
  // clicking through the nav never writes back to the store.
  const [tab, setTab] = useState<SettingsTabId>(initialTab);
  // An opener that asks for a tab while the modal is already open (the
  // assistant's status chip, its "Set up in Settings" link) switches to it —
  // adjusted during render, the way React wants derived resets done.
  const [askedTab, setAskedTab] = useState<SettingsTabId>(initialTab);
  if (askedTab !== initialTab) {
    setAskedTab(initialTab);
    setTab(initialTab);
  }

  // Narrow helper so each call site stays type-safe per key.
  function setSetting<K extends keyof Settings>(key: K, value: Settings[K]): void {
    setSettingRaw(key, value);
  }

  const mono = monoMetaFor(settings.monoFont);

  // Group themes by their catalog `group`, preserving catalog order.
  const groups: Record<string, [ThemeId, Theme][]> = {};
  (Object.entries(THEMES) as [ThemeId, Theme][]).forEach(([id, th]) => {
    (groups[th.group] = groups[th.group] ?? []).push([id, th]);
  });

  return (
    <Modal onClose={onClose} className="set-modal" label="Settings">
      <div className="set-head">
        <Icon name="settings" size={18} style={{ color: "var(--accent)" }} />
        <div className="modal-title-text">{t("set.title")}</div>
        <div style={{ flex: 1 }} />
        <IconBtn icon="close" onClick={onClose} title={t("grid.closeEsc")} />
      </div>

      <div className="set-body">
        <nav className="set-nav">
          {TABS.map((tb) => (
            <button
              key={tb.id}
              type="button"
              className={"set-nav-item" + (tab === tb.id ? " active" : "")}
              onClick={() => setTab(tb.id)}
            >
              <Icon name={tb.icon} size={16} />{" "}
              {tb.id === "ai" || tb.id === "agents" ? (
                <span className="ai-alpha-host">
                  {t(tb.key)}
                  <AiAlphaTag />
                </span>
              ) : (
                t(tb.key)
              )}
            </button>
          ))}
          <div style={{ flex: 1 }} />
          <button
            type="button"
            className="set-nav-reset"
            onClick={() => {
              reset();
              toast("Settings reset to defaults");
            }}
          >
            <Icon name="restart_alt" size={15} /> {t("common.reset")}
          </button>
        </nav>

        <div className="set-pane">
          {tab === "appearance" ? (
            <>
              <div className="set-section-label">{t("set.sec.theme")}</div>
              {Object.entries(groups).map(([g, list]) => (
                <div key={g} className="set-theme-group">
                  <div className="set-theme-group-label">{g}</div>
                  <div className="set-theme-grid">
                    {list.map(([id, th]) => (
                      <ThemeSwatch
                        key={id}
                        id={id}
                        theme={th}
                        active={settings.theme === id}
                        onPick={(v) => setSetting("theme", v)}
                      />
                    ))}
                  </div>
                </div>
              ))}
              {/* Liquid Glass takes every colour from the image behind the
                  window, so the picker belongs with the theme, and only shows
                  for that material — a wallpaper means nothing to a flat
                  palette. Keyed on the catalog flag, never the theme's name. */}
              {THEMES[settings.theme]?.material === "liquid" ? (
                <SetRow
                  label="Wallpaper"
                  hint="Liquid Glass takes every colour from the image behind the window"
                >
                  <WallpaperPicker
                    choice={settings.wallpaper}
                    onPick={(v) => setSetting("wallpaper", v)}
                  />
                </SetRow>
              ) : null}
              <div className="set-section-label">{t("set.sec.accent")}</div>
              <SetRow label="Accent" hint="“Auto” follows the theme’s own accent">
                <div className="set-accents">
                  {ACCENTS.map((a) => (
                    <button
                      key={a}
                      type="button"
                      className={
                        "set-accent" +
                        (settings.accent === a ? " active" : "") +
                        (a === "auto" ? " auto" : "")
                      }
                      style={a === "auto" ? undefined : { background: a }}
                      onClick={() => setSetting("accent", a)}
                      title={a === "auto" ? "Auto (theme accent)" : a}
                      aria-pressed={settings.accent === a}
                    >
                      {a === "auto" ? (
                        <Icon name="auto_awesome" size={13} />
                      ) : settings.accent === a ? (
                        <Icon name="check" size={13} style={{ color: "var(--on-accent)" }} />
                      ) : null}
                    </button>
                  ))}
                </div>
              </SetRow>
              <SetRow
                label="Reduce transparency"
                hint="Solid surfaces instead of glass — also follows the system setting"
              >
                <SetToggle
                  on={settings.reduceTransparency}
                  onChange={(v) => setSetting("reduceTransparency", v)}
                />
              </SetRow>
              <SetRow label="Reduce motion" hint="Minimize animations and transitions">
                <SetToggle
                  on={settings.reduceMotion}
                  onChange={(v) => setSetting("reduceMotion", v)}
                />
              </SetRow>

              <div className="set-section-label">{t("set.sec.layout")}</div>
              <SetRow label="Sidebar position" hint="Which side the table / object list sits on">
                <SetSeg<SidebarSide>
                  value={settings.sidebarSide}
                  onChange={(v) => setSetting("sidebarSide", v)}
                  options={[
                    { value: "left", label: "Left" },
                    { value: "right", label: "Right" },
                  ]}
                />
              </SetRow>
              {platform() !== "macos" && (
                <div style={{ paddingBottom: "200px" }}>
                  <SetRow
                    label="Title bar position"
                    hint="Top or bottom edge, and which side the controls are on"
                  >
                    <Select
                      value={settings.titlebarPosition}
                      onChange={(v) => setSetting("titlebarPosition", v)}
                      className="set-select"
                      mono={false}
                      options={[
                        { value: "topLeftIcon", label: "Top (Left icon)" },
                        { value: "topRightIcon", label: "Top (Right icon)" },
                        { value: "bottomLeftIcon", label: "Bottom (Left icon)" },
                        { value: "bottomRightIcon", label: "Bottom (Right icon)" },
                      ]}
                    />
                  </SetRow>
                </div>
              )}
            </>
          ) : null}

          {tab === "fonts" ? (
            <>
              <div className="set-section-label">{t("set.sec.clientFont")}</div>
              <MonoFontPicker
                value={settings.monoFont}
                onChange={(id) => setSetting("monoFont", id)}
              />
              <FontPreview stack={mono.stack} />
              <SetRow
                label="Font ligatures"
                hint="Render => != <= as combined glyphs (Fira / JetBrains / System)"
              >
                <SetToggle on={settings.ligatures} onChange={(v) => setSetting("ligatures", v)} />
              </SetRow>

              <div className="set-section-label">{t("set.sec.uiFont")}</div>
              <SetRow label="UI typeface">
                <Select
                  className="set-select"
                  value={settings.uiFont}
                  onChange={(id) => setSetting("uiFont", id)}
                  mono={false}
                  options={Object.entries(UI_FONTS).map(([id, f]) => ({
                    value: id as UiFontId,
                    label: f.label,
                  }))}
                />
              </SetRow>

              <div className="set-section-label">{t("set.sec.textSize")}</div>
              <SetRow
                label="App text size"
                hint={`Scales all text — chrome, editor, and grid (${Math.round((settings.fontSize / 13) * 100)}%)`}
              >
                <div className="set-size">
                  <button
                    type="button"
                    className="set-size-btn"
                    onClick={() => setSetting("fontSize", Math.max(10, settings.fontSize - 1))}
                    aria-label={t("set.size.decrease")}
                  >
                    <Icon name="remove" size={15} />
                  </button>
                  <input
                    type="range"
                    min={10}
                    max={18}
                    step={1}
                    value={settings.fontSize}
                    onChange={(e) => setSetting("fontSize", Number(e.target.value))}
                    className="set-range"
                    aria-label={t("set.size.monospace")}
                  />
                  <button
                    type="button"
                    className="set-size-btn"
                    onClick={() => setSetting("fontSize", Math.min(18, settings.fontSize + 1))}
                    aria-label={t("set.size.increase")}
                  >
                    <Icon name="add" size={15} />
                  </button>
                  <span className="set-size-val">{settings.fontSize}px</span>
                </div>
              </SetRow>
            </>
          ) : null}

          {tab === "grid" ? (
            <>
              <div className="set-section-label">{t("set.sec.rowLayout")}</div>
              <SetRow label="Density" hint="Row height in data tables">
                <SetSeg<Density>
                  value={settings.density}
                  onChange={(v) => setSetting("density", v)}
                  options={[
                    { value: "compact", label: "Compact" },
                    { value: "comfortable", label: "Comfortable" },
                  ]}
                />
              </SetRow>
              <SetRow label="Highlight active row" hint="Tint the row under the cursor">
                <SetToggle
                  on={settings.highlightRow}
                  onChange={(v) => setSetting("highlightRow", v)}
                />
              </SetRow>
              <div className="set-section-label">{t("set.sec.queryDefaults")}</div>
              <SetRow
                label="Default row limit"
                hint="Rows fetched before paging — protects against huge tables"
              >
                <SetSeg<DefaultLimit>
                  value={settings.defaultLimit}
                  onChange={(v) => setSetting("defaultLimit", v)}
                  options={[
                    { value: 100, label: "100" },
                    { value: 300, label: "300" },
                    { value: 1000, label: "1000" },
                  ]}
                />
              </SetRow>
              {/* Per workspace, not per tab — and bounded because the list is
                  persisted with the session, full SQL and all. 100 is the
                  app's ceiling (SQL_HISTORY_HARD_MAX). */}
              <SetRow
                label="Query history size"
                hint="Statements and commands a workspace remembers — the oldest drops off"
              >
                <SetSeg<number>
                  value={settings.sqlHistoryMax}
                  onChange={(v) => setSetting("sqlHistoryMax", v)}
                  options={[
                    { value: 10, label: "10" },
                    { value: 30, label: "30" },
                    { value: 50, label: "50" },
                    { value: 100, label: "100" },
                  ]}
                />
              </SetRow>
              <SetRow label="Relative timestamps" hint="Show “2h ago” instead of full datetimes">
                <SetToggle
                  on={settings.relativeTime}
                  onChange={(v) => setSetting("relativeTime", v)}
                />
              </SetRow>

              <div className="set-section-label">{t("set.sec.liveData")}</div>
              <SetRow
                label="Auto-refresh"
                hint="Periodically refresh the sidebar object list (and the Redis keyspace)"
              >
                <SetToggle
                  on={settings.autoRefresh}
                  onChange={(v) => setSetting("autoRefresh", v)}
                />
              </SetRow>
              {settings.autoRefresh ? (
                <SetRow label="Refresh every" hint="How often the lists re-check the server">
                  <SetSeg<AutoRefreshSec>
                    value={settings.autoRefreshSec}
                    onChange={(v) => setSetting("autoRefreshSec", v)}
                    options={[
                      { value: 5, label: "5s" },
                      { value: 10, label: "10s" },
                      { value: 30, label: "30s" },
                    ]}
                  />
                </SetRow>
              ) : null}
            </>
          ) : null}

          {tab === "language" ? <LanguagePane settings={settings} setSetting={setSetting} /> : null}

          {tab === "ai" ? <AiSettingsPane /> : null}

          {tab === "masking" ? <MaskSettingsPane /> : null}

          {tab === "history" ? <HistorySettingsPane /> : null}

          {tab === "agents" ? <AgentSettingsPane /> : null}

          {tab === "behavior" ? (
            <>
              <div className="set-section-label">{t("set.sec.editor")}</div>
              <SetRow
                label="Keybindings"
                hint="Vim gives the SQL editor modal editing, with its own status line under the editor for the mode and the : / search prompt. ⌘↵ still runs, and the autocomplete popup still works in insert mode."
              >
                <SetSeg<EditorKeymap>
                  value={settings.editorKeymap}
                  onChange={(v) => setSetting("editorKeymap", v)}
                  options={[
                    { value: "default", label: "Default" },
                    { value: "vim", label: "Vim" },
                  ]}
                />
              </SetRow>
              <div className="set-section-label">{t("set.sec.safety")}</div>
              <SetRow
                label="Confirm writes on production"
                hint="On prod connections, type the name to confirm a truncate, drop, kill or revoke started from a menu"
              >
                <SetToggle
                  on={settings.confirmProd}
                  onChange={(v) => setSetting("confirmProd", v)}
                />
              </SetRow>
              <SetRow
                label="Confirm risky statements"
                hint="Ask before a typed UPDATE or DELETE with no WHERE, a TRUNCATE, or a DROP TABLE / DATABASE / SCHEMA runs"
              >
                <SetToggle
                  on={settings.confirmRisky}
                  onChange={(v) => setSetting("confirmRisky", v)}
                />
              </SetRow>
              <div className="set-section-label">{t("set.sec.connecting")}</div>
              <SetRow
                label="Connection timeout"
                hint="Give up on a server that does not answer — covers the SSH tunnel and TLS handshake too, so raise it for a bastion or a slow link"
              >
                <SetSeg<ConnectTimeoutSec>
                  value={settings.connectTimeoutSec}
                  onChange={(v) => setSetting("connectTimeoutSec", v)}
                  options={[
                    { value: 3, label: "3s" },
                    { value: 5, label: "5s" },
                    { value: 10, label: "10s" },
                    { value: 30, label: "30s" },
                  ]}
                />
              </SetRow>
              <div className="set-section-label">{t("set.sec.objects")}</div>
              <SetRow
                label="Show system schemas"
                hint="List the server's own schemas (mysql, pg_catalog, sys, …) in the schema switcher. Also toggleable from the switcher itself."
              >
                <SetToggle
                  on={settings.showSystemSchemas}
                  onChange={(v) => setSetting("showSystemSchemas", v)}
                />
              </SetRow>
              <SetRow
                label="Schema switcher"
                hint="Also covers Cassandra keyspaces and MongoDB databases. Dropdown names the current one inline. Icon collapses it to a button that opens the full list in a searchable modal — easier on a connection with many, and it frees room for the row's action icons. The status bar names the active one either way."
              >
                <SetSeg<ScopeSwitcher>
                  value={settings.scopeSwitcher}
                  onChange={(v) => setSetting("scopeSwitcher", v)}
                  options={[
                    { value: "dropdown", label: "Dropdown" },
                    { value: "icon", label: "Icon" },
                  ]}
                />
              </SetRow>
              <div className="set-section-label">{t("set.sec.session")}</div>
              <SetRow
                label="Restore tabs when reconnecting"
                hint="Reopen each connection's tabs, unsaved SQL, and grid filters when you open it again. Connections are never opened automatically."
              >
                <SetToggle
                  on={settings.restoreTabs}
                  onChange={(v) => setSetting("restoreTabs", v)}
                />
              </SetRow>
              <div className="set-foot-note">
                <Icon name="lock" size={13} /> ByteTable is local-first — every setting is stored
                only on this machine. No account, no sync, no telemetry.
              </div>
            </>
          ) : null}
        </div>
      </div>
    </Modal>
  );
}
