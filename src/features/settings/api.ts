// The settings contract (M20 DEFAULTS) plus typed invoke() wrappers for the
// on-disk mirror commands. The renderer's localStorage copy is the source of
// truth (see cache.ts); these commands mirror it to a file so it survives a
// localStorage clear and is editable on disk.

import { invoke } from "@tauri-apps/api/core";

import {
  detectLocale,
  isLocaleId,
  REGIONS,
  type FirstDay,
  type LocaleId,
  type RegionId,
} from "../../shared/i18n";
import type { MonoFontId, ThemeId, UiFontId } from "./catalogs";

/** Rows fetched before paging. */
export type DefaultLimit = 100 | 300 | 1000;
/** Auto-refresh cadence in seconds. */
export type AutoRefreshSec = 5 | 10 | 30;
/** Connect budget in seconds — how long an unreachable server is waited on. */
export type ConnectTimeoutSec = 3 | 5 | 10 | 30;
export type Density = "compact" | "comfortable";
/** Which side the object-list sidebar renders on. */
export type SidebarSide = "left" | "right";
/**
 * How a sidebar's SCOPE switcher is presented (M36) — the control that picks a
 * SQL schema, a Cassandra keyspace or a MongoDB database. One setting for all
 * three: they are the same control wearing each engine's noun (`scopeNoun`).
 *
 * `"dropdown"` — the trigger names the current scope and opens a popover beside
 * it. The default, and the better fit for a handful of scopes.
 * `"icon"` — the trigger collapses to a single icon and opens the full list in
 * a searchable modal. Meant for connections with many scopes, where the popover
 * is a cramped scroll and the trigger crowds the row's action icons. The active
 * scope is still named in the status bar either way.
 */
export type ScopeSwitcher = "dropdown" | "icon";
export type TitlebarPosition =
  | "topLeftIcon"
  | "topRightIcon"
  | "bottomLeftIcon"
  | "bottomRightIcon";
/**
 * macOS window chrome for the custom title bar (ignored on Windows/Linux):
 * `"native"` = hiddenInset (OS-drawn traffic lights, our bar sits inset, the
 * app menu lives in the system bar); `"frameless"` = decorations:false (we draw
 * the traffic lights and the in-window menu bar).
 */
export type MacChrome = "native" | "frameless";
/** Liquid Glass's backdrop image: bundled, the user's own, or none. */
export type WallpaperChoice = "default" | "custom" | "none";
/**
 * Which keybinding set the SQL editor uses. `"default"` is CodeMirror's own
 * (VS Code-ish) bindings; `"vim"` swaps in modal editing, with its own status
 * line under the editor for the mode and the `:`/`/` prompt.
 */
export type EditorKeymap = "default" | "vim";
/** `"auto"` (theme's own accent) or a `#rrggbb` hex string. */
export type Accent = "auto" | string;
/** Curated mono key or a probed `"sys:<Family>"` id. */
export type MonoFont = MonoFontId | string;

/** Change history retention and size choices (M48). */
export const UNDO_KEEP_DAYS = [1, 7, 30, 90] as const;
export type UndoKeepDays = (typeof UNDO_KEEP_DAYS)[number];
export const UNDO_KEEP_ENTRIES = [100, 500, 2000] as const;
export type UndoKeepEntries = (typeof UNDO_KEEP_ENTRIES)[number];
export const UNDO_MAX_ROWS = [100, 1000, 10000] as const;
export type UndoMaxRows = (typeof UNDO_MAX_ROWS)[number];

/** Rows an agent's read may return per call (ADR-0055). */
export const MCP_ROW_CAPS = [100, 500, 2000] as const;
export type McpRowCap = (typeof MCP_ROW_CAPS)[number];
/** Seconds before an agent's read is cancelled. */
export const MCP_TIMEOUTS = [5, 10, 30] as const;
export type McpTimeout = (typeof MCP_TIMEOUTS)[number];

export type ObjectLayout = "list" | "columns" | "map";

export type KvLayout = "list" | "columns";

export interface Settings {
  theme: ThemeId;
  accent: Accent;
  monoFont: MonoFont;
  uiFont: UiFontId;
  /** Monospace base size in px (editor); grid renders at fontSize - 1. */
  fontSize: number;
  density: Density;
  ligatures: boolean;
  reduceMotion: boolean;
  highlightRow: boolean;
  relativeTime: boolean;
  confirmProd: boolean;
  /** Ask before a typed statement that wipes a whole table or more runs
   *  (UPDATE / DELETE with no WHERE, TRUNCATE, DROP TABLE …). */
  confirmRisky: boolean;
  /** How a MinIO bucket is laid out. Set from the browser's own switch. */
  objectLayout: ObjectLayout;
  /** How a Consul key-value folder is laid out. Set from its own switch. */
  kvLayout: KvLayout;
  defaultLimit: DefaultLimit;
  /**
   * How many statements a workspace's run history keeps (newest-first, deduped
   * by SQL). The oldest drops off when the list is full. Clamped on read to
   * [1, SQL_HISTORY_HARD_MAX = 100]: the list is persisted with the session and
   * every entry carries its full SQL, so it is bounded on principle rather than
   * left to grow with a long working day.
   */
  sqlHistoryMax: number;
  /** Keybinding set for the SQL editor. */
  editorKeymap: EditorKeymap;
  /** Change history (M48): record changes made through ByteTable. Global;
   *  each connection also has its own switch, kept with the history. */
  undoRecord: boolean;
  undoKeepDays: UndoKeepDays;
  /** Per connection. */
  undoKeepEntries: UndoKeepEntries;
  /** Changes touching more rows are logged without values. */
  undoMaxRows: UndoMaxRows;
  /** Data masking (M49): the switch. Persisted, so it survives a restart. */
  maskOn: boolean;
  maskEmail: boolean;
  maskPhone: boolean;
  /** Tokens, passwords, keys, hashes. */
  maskSecret: boolean;
  /** Names and addresses. */
  maskPerson: boolean;
  /** Extra column names, comma separated; `*` = any text. */
  maskCustom: string;
  /** Agent access (ADR-0055): let outside AI agents use the local MCP server. */
  mcpOn: boolean;
  /** Offer agents the change-proposing tool at all. Off by default. */
  mcpWrites: boolean;
  /** Mask sensitive values for agents, whatever `maskOn` says for the screen. */
  mcpMask: boolean;
  /** Rows per call. */
  mcpRowCap: McpRowCap;
  /** Seconds before a read is cancelled. */
  mcpTimeout: McpTimeout;
  /** Refuse a full scan of a very large table before running it. */
  mcpGuard: boolean;
  restoreTabs: boolean;
  /** Periodically refresh the sidebar object list (+ Redis keyspace). */
  autoRefresh: boolean;
  autoRefreshSec: AutoRefreshSec;
  /**
   * How long a connect attempt may take before it is abandoned. Read by the
   * BACKEND connect path (from the on-disk mirror), not by the renderer: it
   * bounds the driver work itself. Covers the whole attempt — SSH tunnel and
   * TLS handshake included — so raise it for bastions or slow links.
   */
  connectTimeoutSec: ConnectTimeoutSec;
  /**
   * List the engine's server-internal schemas (`mysql`, `pg_catalog`, `sys`,
   * …) in the sidebar's schema switcher. On by default — they are grouped
   * apart and read-only there. Toggled from the switcher itself.
   */
  showSystemSchemas: boolean;
  /**
   * Dropdown (default) or an icon that opens the scope list in a modal.
   * Presentation only — both offer the same actions.
   */
  scopeSwitcher: ScopeSwitcher;
  sidebarSide: SidebarSide;
  titlebarPosition: TitlebarPosition;
  /** macOS-only: which custom-titlebar chrome to use. */
  macChrome: MacChrome;
  /**
   * Liquid Glass's backdrop (M38): the bundled image, one of the user's own, or
   * none (a flat dark base — the glass still works). Only that theme reads it,
   * but it is a plain setting so switching themes doesn't lose the choice.
   * A custom image is COPIED into the app data directory and referenced by
   * path; the path lives outside the settings blob (see wallpaper.ts) because a
   * phone photo has no business inside the preferences file.
   */
  wallpaper: WallpaperChoice;
  /**
   * Force opaque surfaces for the material themes, for users whose OS setting
   * is off. `prefers-reduced-transparency: reduce` does the same thing without
   * it; this is the in-app override (M38 Task 9).
   */
  reduceTransparency: boolean;
  /** Interface language (M31). Only the chrome is translated — never data. */
  locale: LocaleId;
  /** Date/number formats; `"auto"` follows the language's own region. */
  region: RegionId;
  hour12: boolean;
  firstDay: FirstDay;

  // ---- AI assistant (M44 §3). Read by the BACKEND too: its hard gates
  // (master switch, production allow-list, destination) decide from the disk
  // mirror, so these keys must round-trip through `settings_save`. Secrets are
  // not here — keys live in the OS keychain.
  /**
   * The switch, per saved connection: `{ [connection id]: true }` = on in that
   * connection's workspaces. Remembered across reconnects; anything not in the
   * map is off, and with no workspace open nothing is on. While off the
   * assistant makes no network call at all.
   */
  aiEnabledFor: Record<string, boolean>;
  /** A runtime URL, or a hosted API with the user's key. */
  aiProvider: AiProvider;
  aiRuntime: AiRuntime;
  aiOllamaUrl: string;
  aiLmUrl: string;
  /** The LM Studio model; empty = the first one it reports loaded. */
  aiLmModel: string;
  /** Any OpenAI-compatible base URL. */
  aiCustomUrl: string;
  /** Free text; no discovery is assumed for a custom endpoint. */
  aiCustomModel: string;
  /** Whether an optional key for the custom URL is in the keychain. */
  aiCustomKey: boolean;
  /** The selected Ollama model. */
  aiLocalModel: string;
  aiVendor: AiVendor;
  /** The hosted model; empty = the vendor's default. */
  aiKeyModel: string;
  /** Base URL for the OpenAI-compatible key provider: OpenAI by default, any
   *  compatible service (Groq, OpenRouter, Together, …) when edited. */
  aiKeyUrl: string;
  /** Include table/column comments in the schema context. */
  aiComments: boolean;
  /** Rows per table when the per-message Rows switch is on. */
  aiSample: AiSample;
  /** Review before sending. Forced with rows and on production regardless. */
  aiReview: boolean;
  /** Keep the local prompt log. */
  aiLog: boolean;
  /** `{ [saved connection id]: true }` — production workspaces the user allowed. */
  aiAllowed: Record<string, boolean>;
}

export type AiProvider = "local" | "key";
export type AiRuntime = "ollama" | "lmstudio" | "custom";
export type AiVendor = "anthropic" | "openai";
export type AiSample = 5 | 20 | 50;

/** The single source of truth for the contract shape and default values. */
export const DEFAULTS: Settings = {
  theme: "charcoal",
  accent: "auto",
  monoFont: "jetbrains",
  uiFont: "plexSans",
  fontSize: 13,
  density: "compact",
  ligatures: true,
  reduceMotion: false,
  highlightRow: true,
  relativeTime: false,
  confirmProd: true,
  confirmRisky: true,
  objectLayout: "columns",
  kvLayout: "columns",
  defaultLimit: 300,
  sqlHistoryMax: 30,
  editorKeymap: "default",
  undoRecord: true,
  undoKeepDays: 7,
  undoKeepEntries: 500,
  undoMaxRows: 1000,
  maskOn: false,
  maskEmail: true,
  maskPhone: true,
  maskSecret: true,
  maskPerson: false,
  maskCustom: "",
  mcpOn: false,
  mcpWrites: false,
  mcpMask: true,
  mcpRowCap: 500,
  mcpTimeout: 10,
  mcpGuard: true,
  restoreTabs: true,
  autoRefresh: true,
  autoRefreshSec: 10,
  connectTimeoutSec: 5,
  showSystemSchemas: true,
  scopeSwitcher: "dropdown",
  sidebarSide: "left",
  titlebarPosition: "topLeftIcon",
  macChrome: "native",
  wallpaper: "default",
  reduceTransparency: false,
  // English is the contract default; a FIRST RUN (nothing stored at all) starts
  // from the OS languages instead — see `mergeSettings` / `initialSettings`.
  locale: "en",
  region: "auto",
  hour12: false,
  firstDay: "auto",
  aiEnabledFor: {},
  aiProvider: "local",
  aiRuntime: "ollama",
  aiOllamaUrl: "http://localhost:11434",
  aiLmUrl: "http://localhost:1234/v1",
  aiLmModel: "",
  aiCustomUrl: "http://localhost:8080/v1",
  aiCustomModel: "",
  aiCustomKey: false,
  aiLocalModel: "qwen2.5-coder:7b",
  aiVendor: "anthropic",
  aiKeyModel: "",
  aiKeyUrl: "https://api.openai.com/v1",
  aiComments: true,
  aiSample: 5,
  aiReview: true,
  aiLog: true,
  aiAllowed: {},
};

/** Valid `region` ids, for validating a stored (or hand-edited) blob. */
const REGION_IDS = new Set<string>(REGIONS.map((r) => r.id));
/** Valid `firstDay` ids. */
const FIRST_DAYS = new Set<string>(["auto", "mon", "sun", "sat"]);
/** Valid `editorKeymap` ids. */
const EDITOR_KEYMAPS = new Set<string>(["default", "vim"]);

const AI_PROVIDERS = new Set<string>(["local", "key"]);
const AI_RUNTIMES = new Set<string>(["ollama", "lmstudio", "custom"]);
const AI_VENDORS = new Set<string>(["anthropic", "openai"]);
const AI_SAMPLES = new Set<number>([5, 20, 50]);

/**
 * The settings a profile starts from when NOTHING is stored — DEFAULTS, except
 * the interface language, which follows the OS. An explicit choice always wins
 * because it is persisted from the moment it is made.
 */
export function initialSettings(): Settings {
  return { ...DEFAULTS, locale: detectLocale() };
}

/**
 * Merge a stored (possibly partial or old) blob over DEFAULTS. Unknown keys
 * are dropped; missing keys fall back to the default. This is the renderer-side
 * mirror of the Rust domain's `#[serde(default)]` forward-merge.
 */
export function mergeSettings(stored: unknown): Settings {
  const merged: Settings = { ...DEFAULTS };
  if (stored && typeof stored === "object") {
    for (const key of Object.keys(DEFAULTS) as (keyof Settings)[]) {
      const value = (stored as Record<string, unknown>)[key];
      if (value !== undefined && typeof value === typeof DEFAULTS[key]) {
        // Type matches the default's primitive type — accept it.
        (merged as unknown as Record<string, unknown>)[key] = value;
      }
    }
    // A blob written before M31 has no `locale` at all: that user has never
    // chosen a language, so treat it as a first run and follow the OS.
    if (!("locale" in stored)) merged.locale = detectLocale();
  }
  // The locale-ish keys are open string unions, so a stale or hand-edited value
  // would otherwise pass the typeof check above and reach Intl.
  if (!isLocaleId(merged.locale)) merged.locale = DEFAULTS.locale;
  if (!REGION_IDS.has(merged.region)) merged.region = DEFAULTS.region;
  if (!FIRST_DAYS.has(merged.firstDay)) merged.firstDay = DEFAULTS.firstDay;
  if (!EDITOR_KEYMAPS.has(merged.editorKeymap)) merged.editorKeymap = DEFAULTS.editorKeymap;
  if (!UNDO_KEEP_DAYS.includes(merged.undoKeepDays)) merged.undoKeepDays = DEFAULTS.undoKeepDays;
  if (!UNDO_KEEP_ENTRIES.includes(merged.undoKeepEntries))
    merged.undoKeepEntries = DEFAULTS.undoKeepEntries;
  if (!UNDO_MAX_ROWS.includes(merged.undoMaxRows)) merged.undoMaxRows = DEFAULTS.undoMaxRows;
  if (!MCP_ROW_CAPS.includes(merged.mcpRowCap)) merged.mcpRowCap = DEFAULTS.mcpRowCap;
  if (!MCP_TIMEOUTS.includes(merged.mcpTimeout)) merged.mcpTimeout = DEFAULTS.mcpTimeout;
  // The assistant's choice keys are closed sets, and `aiAllowed` must be a
  // plain map: `typeof null === "object"` would otherwise let a null through.
  if (!AI_PROVIDERS.has(merged.aiProvider)) merged.aiProvider = DEFAULTS.aiProvider;
  if (!AI_RUNTIMES.has(merged.aiRuntime)) merged.aiRuntime = DEFAULTS.aiRuntime;
  if (!AI_VENDORS.has(merged.aiVendor)) merged.aiVendor = DEFAULTS.aiVendor;
  if (!AI_SAMPLES.has(merged.aiSample)) merged.aiSample = DEFAULTS.aiSample;
  if (!merged.aiAllowed || Array.isArray(merged.aiAllowed)) merged.aiAllowed = {};
  if (!merged.aiEnabledFor || Array.isArray(merged.aiEnabledFor)) merged.aiEnabledFor = {};
  return merged;
}

/** Load the on-disk settings mirror (fallback when localStorage is empty). */
export function settingsLoad(): Promise<Settings> {
  return invoke<Settings>("settings_load");
}

/** Mirror the current settings to disk. */
export function settingsSave(settings: Settings): Promise<void> {
  return invoke("settings_save", { settings });
}
