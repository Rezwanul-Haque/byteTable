//! Domain model for the full user-settings contract (M20): theme, accent,
//! fonts, sizes, and behavior flags. Pure value objects with no outward
//! dependencies.
//!
//! Design note: as in the preferences slice, the plain `serde` derives below
//! double as the wire/persisted representation. Enums use `rename_all =
//! "camelCase"` so their values match the renderer's TS string-literal ids
//! exactly (e.g. `"oneDark"`, `"tokyoNight"`), and the struct uses
//! `rename_all = "camelCase"` to match the TS `Settings` keys (`monoFont`,
//! `fontSize`, …).
//!
//! Forward-merge: every field carries `#[serde(default = ...)]`, so a settings
//! file written by an older build (missing keys) loads cleanly with the
//! missing keys filled from `DEFAULTS`, and unknown/removed keys are ignored
//! (no `deny_unknown_fields`). This is the "merge over DEFAULTS" rule.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

/// One of the curated theme palettes. The renderer owns the actual color
/// values (`catalogs.ts`) — and, for a material theme like `Glass`, the
/// surface rules that go with them; the domain only needs the identity so it
/// can round-trip the user's choice.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Theme {
    #[default]
    Charcoal,
    Midnight,
    Slate,
    OneDark,
    Dracula,
    Nord,
    TokyoNight,
    Monokai,
    Solarized,
    Gruvbox,
    GithubDark,
    Daybreak,
    Parchment,
    Sky,
    Glass,
    LiquidGlass,
}

/// UI (chrome) font family. The mono font is a free-form id (curated key or
/// `"sys:<Family>"`), so it stays a `String`; the UI font is a closed set.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum UiFont {
    #[default]
    PlexSans,
    System,
    Jakarta,
    PublicSans,
}

/// How a MinIO bucket is laid out.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ObjectLayout {
    List,
    #[default]
    Columns,
    Map,
}

/// How a Consul key-value folder is laid out.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum KvLayout {
    List,
    #[default]
    Columns,
}

/// Vertical density of the data grid.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Density {
    #[default]
    Compact,
    Comfortable,
}

/// Liquid Glass's backdrop image: the bundled default, one the user chose, or
/// none (a flat dark base — the glass still works without an image).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WallpaperChoice {
    #[default]
    Default,
    Custom,
    None,
}

/// Which side of the workspace the object-list sidebar sits on.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SidebarSide {
    #[default]
    Left,
    Right,
}

/// Where the title bar renders, and which side its controls sit on.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TitlebarPosition {
    #[default]
    TopLeftIcon,
    TopRightIcon,
    BottomLeftIcon,
    BottomRightIcon,
}

/// macOS-only custom-titlebar chrome: `Native` = hiddenInset (OS-drawn traffic
/// lights, our inset bar, system-bar menu); `Frameless` = decorations:false (we
/// draw the lights + in-window menu). Ignored on Windows/Linux.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MacChrome {
    #[default]
    Native,
    Frameless,
}

/// Which keybinding set the SQL editor uses. `Default` is CodeMirror's own
/// (VS Code-ish) bindings; `Vim` swaps in modal editing. A renderer concern —
/// mirrored here only so the choice survives a localStorage clear.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EditorKeymap {
    #[default]
    Default,
    Vim,
}

/// First day of the week for calendar-style surfaces. `Auto` defers to the
/// region's own convention (`Intl.Locale.weekInfo` in the renderer).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FirstDay {
    #[default]
    Auto,
    Mon,
    Sun,
    Sat,
}

fn default_theme() -> Theme {
    Theme::default()
}
/// Interface language id (M31). A free-form `String` rather than an enum: the
/// renderer owns the locale catalog and validates against it, so shipping a new
/// translation never needs a backend change.
fn default_locale() -> String {
    "en".to_string()
}
/// `"auto"` (follow the language), a BCP-47 tag, or `"ISO"` for ISO 8601.
fn default_region() -> String {
    "auto".to_string()
}
fn default_first_day() -> FirstDay {
    FirstDay::default()
}
fn default_accent() -> String {
    "auto".to_string()
}
fn default_mono_font() -> String {
    "jetbrains".to_string()
}
fn default_ui_font() -> UiFont {
    UiFont::default()
}
fn default_font_size() -> u8 {
    13
}
fn default_density() -> Density {
    Density::default()
}
fn default_sidebar_side() -> SidebarSide {
    SidebarSide::default()
}
fn default_titlebar_position() -> TitlebarPosition {
    TitlebarPosition::default()
}
fn default_mac_chrome() -> MacChrome {
    MacChrome::default()
}
fn default_default_limit() -> u32 {
    300
}
fn default_auto_refresh_sec() -> u32 {
    10
}
fn default_connect_timeout_sec() -> u32 {
    5
}
fn default_editor_keymap() -> EditorKeymap {
    EditorKeymap::default()
}
fn default_true() -> bool {
    true
}

fn default_ai_provider() -> String {
    "local".to_string()
}
fn default_ai_runtime() -> String {
    "ollama".to_string()
}
fn default_ai_ollama_url() -> String {
    "http://localhost:11434".to_string()
}
fn default_ai_lm_url() -> String {
    "http://localhost:1234/v1".to_string()
}
fn default_ai_custom_url() -> String {
    "http://localhost:8080/v1".to_string()
}
fn default_ai_local_model() -> String {
    "qwen2.5-coder:7b".to_string()
}
fn default_ai_vendor() -> String {
    "anthropic".to_string()
}
fn default_ai_key_url() -> String {
    "https://api.openai.com/v1".to_string()
}
fn default_ai_sample() -> u32 {
    5
}

/// The assistant's keys (M44 §3), flattened into [`Settings`] so they keep
/// their flat `ai*` names on the wire and in `settings.json`.
///
/// Mirrored like the rest of the contract, so the choices survive a
/// localStorage clear. The assistant's commands receive these keys with each
/// call; they do not read this copy back.
///
/// The choice-like keys (`aiProvider`, `aiRuntime`, `aiVendor`) are plain
/// strings rather than enums on purpose: an unexpected value must degrade to
/// "not ready" in the assistant, not fail the whole settings file's parse.
///
/// Secrets are NOT here — API keys live in the OS keychain (`aiCustomKey` only
/// records that one exists).
/// Data masking (M49), flattened into [`Settings`] like [`AiSettings`]: the
/// switch (persisted, so it survives a restart) and the categories to hide.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MaskSettings {
    #[serde(default)]
    pub mask_on: bool,
    #[serde(default = "default_true")]
    pub mask_email: bool,
    #[serde(default = "default_true")]
    pub mask_phone: bool,
    #[serde(default = "default_true")]
    pub mask_secret: bool,
    #[serde(default)]
    pub mask_person: bool,
    /// Extra column names, comma separated; `*` = any text.
    #[serde(default)]
    pub mask_custom: String,
}

impl Default for MaskSettings {
    fn default() -> Self {
        Self {
            mask_on: false,
            mask_email: true,
            mask_phone: true,
            mask_secret: true,
            mask_person: false,
            mask_custom: String::new(),
        }
    }
}

/// Agent access (ADR-0055), flattened into [`Settings`] like [`AiSettings`]:
/// whether outside AI agents may reach ByteTable's connections through the
/// local MCP server at all, whether they may propose changes, and the limits
/// on what a read sends back.
///
/// Both switches default **off**. `mcp_writes` is separate from `mcp_on` on
/// purpose: with it off the write tool is not even offered, so turning agent
/// access on can never, by itself, let an agent change data.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSettings {
    #[serde(default)]
    pub mcp_on: bool,
    #[serde(default)]
    pub mcp_writes: bool,
    /// Mask sensitive values for agents, whatever `mask_on` says for the screen.
    #[serde(default = "default_true")]
    pub mcp_mask: bool,
    /// Rows per call: 100 | 500 | 2000.
    #[serde(default = "default_mcp_row_cap")]
    pub mcp_row_cap: u32,
    /// Seconds before a read is cancelled: 5 | 10 | 30.
    #[serde(default = "default_mcp_timeout")]
    pub mcp_timeout: u32,
    /// Refuse a full scan of a very large table before running it.
    #[serde(default = "default_true")]
    pub mcp_guard: bool,
}

fn default_mcp_row_cap() -> u32 {
    500
}
fn default_mcp_timeout() -> u32 {
    10
}

impl Default for AgentSettings {
    fn default() -> Self {
        Self {
            mcp_on: false,
            mcp_writes: false,
            mcp_mask: true,
            mcp_row_cap: default_mcp_row_cap(),
            mcp_timeout: default_mcp_timeout(),
            mcp_guard: true,
        }
    }
}

/// The change history's settings (M48), flattened into [`Settings`] like
/// [`AiSettings`]: whether to record, and how long / how much / how large.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistorySettings {
    /// Record changes made through ByteTable (global; each connection also
    /// has its own switch, kept with the history).
    #[serde(default = "default_true")]
    pub undo_record: bool,
    /// 1 | 7 | 30 | 90.
    #[serde(default = "default_undo_keep_days")]
    pub undo_keep_days: u32,
    /// Per connection: 100 | 500 | 2000.
    #[serde(default = "default_undo_keep_entries")]
    pub undo_keep_entries: u32,
    /// Larger changes are logged without row values: 100 | 1000 | 10000.
    #[serde(default = "default_undo_max_rows")]
    pub undo_max_rows: u32,
}

fn default_undo_keep_days() -> u32 {
    7
}
fn default_undo_keep_entries() -> u32 {
    500
}
fn default_undo_max_rows() -> u32 {
    1000
}

impl Default for HistorySettings {
    fn default() -> Self {
        Self {
            undo_record: true,
            undo_keep_days: default_undo_keep_days(),
            undo_keep_entries: default_undo_keep_entries(),
            undo_max_rows: default_undo_max_rows(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiSettings {
    /// The switch, per saved connection: `{ [connection id]: true }` means the
    /// assistant is on in that connection's workspaces. Remembered, so a
    /// reconnect comes back as it was; anything not in the map is off, and with
    /// no workspace open nothing is on. While off the assistant makes no
    /// network call at all.
    #[serde(default)]
    pub ai_enabled_for: BTreeMap<String, bool>,
    /// `"local"` (a runtime URL) or `"key"` (a hosted API with the user's key).
    #[serde(default = "default_ai_provider")]
    pub ai_provider: String,
    /// `"ollama"`, `"lmstudio"` or `"custom"`.
    #[serde(default = "default_ai_runtime")]
    pub ai_runtime: String,
    #[serde(default = "default_ai_ollama_url")]
    pub ai_ollama_url: String,
    #[serde(default = "default_ai_lm_url")]
    pub ai_lm_url: String,
    /// Any OpenAI-compatible base URL.
    #[serde(default = "default_ai_custom_url")]
    pub ai_custom_url: String,
    /// Free text; no discovery is assumed for a custom endpoint.
    #[serde(default)]
    pub ai_custom_model: String,
    /// Whether an optional key for the custom URL is in the keychain.
    #[serde(default)]
    pub ai_custom_key: bool,
    /// The selected Ollama model.
    #[serde(default = "default_ai_local_model")]
    pub ai_local_model: String,
    /// The selected LM Studio model; empty = the first one it reports loaded.
    #[serde(default)]
    pub ai_lm_model: String,
    /// `"anthropic"` or `"openai"` (OpenAI-compatible), for `aiProvider: "key"`.
    #[serde(default = "default_ai_vendor")]
    pub ai_vendor: String,
    /// The hosted model; empty = the vendor's default.
    #[serde(default)]
    pub ai_key_model: String,
    /// Base URL for the OpenAI-compatible key provider — OpenAI by default,
    /// any compatible service (Groq, OpenRouter, Together, …) when edited.
    #[serde(default = "default_ai_key_url")]
    pub ai_key_url: String,
    /// Include table/column comments in the schema context.
    #[serde(default = "default_true")]
    pub ai_comments: bool,
    /// Rows per table when the per-message Rows switch is on (5 / 20 / 50).
    #[serde(default = "default_ai_sample")]
    pub ai_sample: u32,
    /// Review before sending. Forced with rows and on production regardless.
    #[serde(default = "default_true")]
    pub ai_review: bool,
    /// Keep the local prompt log.
    #[serde(default = "default_true")]
    pub ai_log: bool,
    /// `{ [saved connection id]: true }` — production workspaces the user
    /// allowed the assistant on.
    #[serde(default)]
    pub ai_allowed: BTreeMap<String, bool>,
}

impl Default for AiSettings {
    fn default() -> Self {
        Self {
            ai_enabled_for: BTreeMap::new(),
            ai_provider: default_ai_provider(),
            ai_runtime: default_ai_runtime(),
            ai_ollama_url: default_ai_ollama_url(),
            ai_lm_url: default_ai_lm_url(),
            ai_custom_url: default_ai_custom_url(),
            ai_custom_model: String::new(),
            ai_custom_key: false,
            ai_local_model: default_ai_local_model(),
            ai_lm_model: String::new(),
            ai_vendor: default_ai_vendor(),
            ai_key_model: String::new(),
            ai_key_url: default_ai_key_url(),
            ai_comments: true,
            ai_sample: default_ai_sample(),
            ai_review: true,
            ai_log: true,
            ai_allowed: BTreeMap::new(),
        }
    }
}

/// The full settings contract. Defaults mirror `DEFAULTS` in `settings.js` /
/// `api.ts` exactly.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    #[serde(default = "default_theme")]
    pub theme: Theme,
    /// `"auto"` (use the theme's own accent) or a `#rrggbb` hex string.
    #[serde(default = "default_accent")]
    pub accent: String,
    /// Curated key (`"jetbrains"`) or a probed system face (`"sys:SF Mono"`).
    #[serde(default = "default_mono_font")]
    pub mono_font: String,
    #[serde(default = "default_ui_font")]
    pub ui_font: UiFont,
    /// Monospace base size in px (editor); the grid renders at `font_size - 1`.
    /// Clamped to 10..=18 by the renderer's `apply`.
    #[serde(default = "default_font_size")]
    pub font_size: u8,
    #[serde(default = "default_density")]
    pub density: Density,
    #[serde(default = "default_true")]
    pub ligatures: bool,
    #[serde(default)]
    pub reduce_motion: bool,
    #[serde(default = "default_true")]
    pub highlight_row: bool,
    #[serde(default)]
    pub relative_time: bool,
    #[serde(default = "default_true")]
    pub confirm_prod: bool,
    /// Ask before a typed statement that wipes a whole table or more runs
    /// (`UPDATE` / `DELETE` with no `WHERE`, `TRUNCATE`, `DROP TABLE`, …).
    #[serde(default = "default_true")]
    pub confirm_risky: bool,
    /// How a MinIO bucket is laid out. Set from the browser's own switch.
    #[serde(default)]
    pub object_layout: ObjectLayout,
    /// How a Consul key-value folder is laid out. Set from its own switch.
    #[serde(default)]
    pub kv_layout: KvLayout,
    /// Rows fetched before paging — 100, 300, or 1000 in the UI.
    #[serde(default = "default_default_limit")]
    pub default_limit: u32,
    /// Keybinding set for the SQL editor (`default` or `vim`).
    #[serde(default = "default_editor_keymap")]
    pub editor_keymap: EditorKeymap,
    #[serde(default = "default_true")]
    pub restore_tabs: bool,
    /// Periodically refresh the sidebar object list (all engines) + the Redis
    /// keyspace. On by default.
    #[serde(default = "default_true")]
    pub auto_refresh: bool,
    /// Auto-refresh cadence in seconds — 5, 10, or 30 in the UI.
    #[serde(default = "default_auto_refresh_sec")]
    pub auto_refresh_sec: u32,
    /// How long a connect attempt may take before it is abandoned, in seconds
    /// — 3, 5, 10, or 30 in the UI.
    ///
    /// Without a cap, a server that is simply not there (a stopped Docker
    /// container is the everyday case) leaves the connect screen spinning for as
    /// long as the driver keeps retrying — sqlx pools retry for 30s, Mongo's
    /// server selection has its own window. This is the budget for the whole
    /// attempt, SSH tunnel and TLS handshake included, so raise it if you reach
    /// databases through a bastion or a slow link.
    #[serde(default = "default_connect_timeout_sec")]
    pub connect_timeout_sec: u32,
    /// List the engine's server-internal schemas (`mysql`, `pg_catalog`,
    /// `sys`, …) in the sidebar's schema switcher alongside user schemas.
    /// On by default — the switcher groups them apart and marks them
    /// read-only, so nothing is hidden that the login can already see.
    #[serde(default = "default_true")]
    pub show_system_schemas: bool,
    /// Which side the object-list sidebar renders on. Left by default.
    #[serde(default = "default_sidebar_side")]
    pub sidebar_side: SidebarSide,
    /// Position of the custom title bar and its controls.
    #[serde(default = "default_titlebar_position")]
    pub titlebar_position: TitlebarPosition,
    /// macOS-only custom-titlebar chrome (hiddenInset vs frameless).
    #[serde(default = "default_mac_chrome")]
    pub mac_chrome: MacChrome,
    /// Which backdrop the Liquid Glass theme paints behind the window. A custom
    /// image is copied into the app data directory; only the CHOICE lives here,
    /// the path lives in its own file (see the wallpaper command) so an image
    /// can never bloat or corrupt the preferences blob.
    #[serde(default)]
    pub wallpaper: WallpaperChoice,
    /// Force opaque surfaces under the material themes, for users whose OS
    /// "reduce transparency" setting is off.
    #[serde(default)]
    pub reduce_transparency: bool,
    /// Interface language (M31) — only the chrome is translated, never schema,
    /// data or SQL. Validated against the renderer's locale catalog on load.
    #[serde(default = "default_locale")]
    pub locale: String,
    /// Date/number format region: `"auto"`, a BCP-47 tag, or `"ISO"`.
    #[serde(default = "default_region")]
    pub region: String,
    /// 12-hour clock instead of 24-hour.
    #[serde(default)]
    pub hour12: bool,
    #[serde(default = "default_first_day")]
    pub first_day: FirstDay,
    /// The assistant's keys (M44), flattened — see [`AiSettings`].
    #[serde(flatten, default)]
    pub ai: AiSettings,
    /// The change history's settings (M48), flattened — see [`HistorySettings`].
    #[serde(flatten, default)]
    pub history: HistorySettings,
    /// Data masking (M49), flattened — see [`MaskSettings`].
    #[serde(flatten, default)]
    pub mask: MaskSettings,
    /// Agent access (ADR-0055), flattened — see [`AgentSettings`].
    #[serde(flatten, default)]
    pub agent: AgentSettings,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            theme: default_theme(),
            accent: default_accent(),
            mono_font: default_mono_font(),
            ui_font: default_ui_font(),
            font_size: default_font_size(),
            density: default_density(),
            ligatures: true,
            reduce_motion: false,
            highlight_row: true,
            relative_time: false,
            confirm_prod: true,
            confirm_risky: true,
            object_layout: ObjectLayout::default(),
            kv_layout: KvLayout::default(),
            default_limit: default_default_limit(),
            editor_keymap: default_editor_keymap(),
            restore_tabs: true,
            auto_refresh: true,
            auto_refresh_sec: default_auto_refresh_sec(),
            connect_timeout_sec: default_connect_timeout_sec(),
            show_system_schemas: true,
            sidebar_side: default_sidebar_side(),
            titlebar_position: default_titlebar_position(),
            mac_chrome: default_mac_chrome(),
            wallpaper: WallpaperChoice::default(),
            reduce_transparency: false,
            locale: default_locale(),
            region: default_region(),
            hour12: false,
            first_day: default_first_day(),
            ai: AiSettings::default(),
            history: HistorySettings::default(),
            mask: MaskSettings::default(),
            agent: AgentSettings::default(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_matches_the_contract() {
        let s = Settings::default();
        assert_eq!(s.theme, Theme::Charcoal);
        assert_eq!(s.accent, "auto");
        assert_eq!(s.mono_font, "jetbrains");
        assert_eq!(s.ui_font, UiFont::PlexSans);
        assert_eq!(s.font_size, 13);
        assert_eq!(s.density, Density::Compact);
        assert!(s.ligatures);
        assert!(!s.reduce_motion);
        assert!(s.highlight_row);
        assert!(!s.relative_time);
        assert!(s.confirm_prod);
        assert!(s.confirm_risky);
        // Agent access is off, and so are agent writes, until the user says so.
        assert!(!s.agent.mcp_on);
        assert!(!s.agent.mcp_writes);
        assert!(s.agent.mcp_mask);
        assert_eq!(s.agent.mcp_row_cap, 500);
        assert_eq!(s.agent.mcp_timeout, 10);
        assert!(s.agent.mcp_guard);
        assert_eq!(s.default_limit, 300);
        assert_eq!(s.editor_keymap, EditorKeymap::Default);
        assert!(s.restore_tabs);
        assert!(s.auto_refresh);
        assert_eq!(s.auto_refresh_sec, 10);
        assert_eq!(s.connect_timeout_sec, 5);
        assert_eq!(s.sidebar_side, SidebarSide::Left);
        assert_eq!(s.titlebar_position, TitlebarPosition::TopLeftIcon);
        assert_eq!(s.mac_chrome, MacChrome::Native);
        assert_eq!(s.locale, "en");
        assert_eq!(s.region, "auto");
        assert!(!s.hour12);
        assert_eq!(s.first_day, FirstDay::Auto);
    }

    #[test]
    fn wire_format_uses_camelcase_keys_and_enum_ids() {
        let json = serde_json::to_string(&Settings {
            theme: Theme::TokyoNight,
            ui_font: UiFont::PublicSans,
            ..Settings::default()
        })
        .expect("serialize");
        assert!(json.contains(r#""theme":"tokyoNight""#), "{json}");
        assert!(json.contains(r#""uiFont":"publicSans""#), "{json}");
        assert!(json.contains(r#""monoFont":"jetbrains""#), "{json}");
        assert!(json.contains(r#""fontSize":13"#), "{json}");
        assert!(json.contains(r#""reduceMotion":false"#), "{json}");
        assert!(json.contains(r#""defaultLimit":300"#), "{json}");
        assert!(json.contains(r#""locale":"en""#), "{json}");
        assert!(json.contains(r#""firstDay":"auto""#), "{json}");
    }

    /// The material theme is a renderer concern — a palette plus the surface
    /// rules keyed on its id — but the id still has to survive the round trip
    /// to disk, or picking it would silently revert on the next launch.
    #[test]
    fn material_theme_id_round_trips() {
        let json = serde_json::to_string(&Settings {
            theme: Theme::Glass,
            ..Settings::default()
        })
        .expect("serialize");
        assert!(json.contains(r#""theme":"glass""#), "{json}");
        let back: Settings = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(back.theme, Theme::Glass);

        // The second material: a multi-word id has to camelCase on the wire to
        // match the renderer's ThemeId, as `tokyoNight` does.
        let json = serde_json::to_string(&Settings {
            theme: Theme::LiquidGlass,
            ..Settings::default()
        })
        .expect("serialize");
        assert!(json.contains(r#""theme":"liquidGlass""#), "{json}");
        let back: Settings = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(back.theme, Theme::LiquidGlass);
    }

    #[test]
    fn round_trip_preserves_every_field() {
        let s = Settings {
            theme: Theme::Dracula,
            accent: "#5aa7f5".to_string(),
            mono_font: "sys:SF Mono".to_string(),
            ui_font: UiFont::Jakarta,
            font_size: 16,
            density: Density::Comfortable,
            ligatures: false,
            reduce_motion: true,
            highlight_row: false,
            relative_time: true,
            confirm_prod: false,
            confirm_risky: false,
            object_layout: ObjectLayout::Map,
            kv_layout: KvLayout::List,
            default_limit: 1000,
            editor_keymap: EditorKeymap::Vim,
            restore_tabs: false,
            auto_refresh: false,
            auto_refresh_sec: 30,
            connect_timeout_sec: 30,
            show_system_schemas: false,
            sidebar_side: SidebarSide::Right,
            titlebar_position: TitlebarPosition::BottomRightIcon,
            mac_chrome: MacChrome::Frameless,
            wallpaper: WallpaperChoice::Custom,
            reduce_transparency: true,
            locale: "zh-Hant".to_string(),
            region: "ISO".to_string(),
            hour12: true,
            first_day: FirstDay::Sat,
            ai: AiSettings {
                ai_enabled_for: BTreeMap::from([("conn-1".to_string(), true)]),
                ai_runtime: "custom".to_string(),
                ai_custom_model: "sqlcoder".to_string(),
                ai_sample: 20,
                ai_allowed: BTreeMap::from([("conn-1".to_string(), true)]),
                ..AiSettings::default()
            },
            history: HistorySettings {
                undo_record: false,
                undo_keep_days: 30,
                ..HistorySettings::default()
            },
            mask: MaskSettings {
                mask_on: true,
                mask_custom: "salary, *_note".to_string(),
                ..MaskSettings::default()
            },
            agent: AgentSettings {
                mcp_on: true,
                mcp_writes: true,
                mcp_mask: false,
                mcp_row_cap: 2000,
                mcp_timeout: 30,
                mcp_guard: false,
            },
        };
        let json = serde_json::to_string(&s).expect("serialize");
        let back: Settings = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(back, s);
    }

    #[test]
    fn partial_json_fills_missing_keys_from_defaults() {
        // A file written by an older build that only knew about theme + accent.
        let back: Settings =
            serde_json::from_str(r##"{"theme":"nord","accent":"#b08cff"}"##).expect("deserialize");
        assert_eq!(back.theme, Theme::Nord);
        assert_eq!(back.accent, "#b08cff");
        // Everything else falls back to the contract defaults.
        assert_eq!(back.mono_font, "jetbrains");
        assert_eq!(back.font_size, 13);
        assert!(back.ligatures);
        assert_eq!(back.default_limit, 300);
        assert_eq!(back.editor_keymap, EditorKeymap::Default);
        assert!(back.restore_tabs);
        // A pre-M31 file has no language keys; the renderer treats a blob with
        // no `locale` as a first run and follows the OS language instead.
        assert_eq!(back.locale, "en");
        assert_eq!(back.region, "auto");
        assert_eq!(back.first_day, FirstDay::Auto);
    }

    #[test]
    fn unknown_or_removed_keys_are_ignored() {
        // `darkness` was a preferences-era key; a future build might drop a key.
        let back: Settings =
            serde_json::from_str(r#"{"theme":"slate","darkness":"black","someFutureKey":42}"#)
                .expect("deserialize");
        assert_eq!(back.theme, Theme::Slate);
        assert_eq!(
            back,
            Settings {
                theme: Theme::Slate,
                ..Settings::default()
            }
        );
    }

    /// M44: the assistant ships off, and its keys keep their flat `ai*` names.
    #[test]
    fn assistant_keys_default_off_and_stay_flat() {
        let s = Settings::default();
        assert!(s.ai.ai_enabled_for.is_empty(), "off everywhere by default");
        assert_eq!(s.ai.ai_provider, "local");
        assert_eq!(s.ai.ai_ollama_url, "http://localhost:11434");
        assert_eq!(s.ai.ai_sample, 5);
        let json = serde_json::to_string(&s).expect("serialize");
        assert!(json.contains(r#""aiEnabledFor":{}"#), "{json}");
        assert!(
            json.contains(r#""aiLmUrl":"http://localhost:1234/v1""#),
            "{json}"
        );
        assert!(json.contains(r#""aiAllowed":{}"#), "{json}");
        assert!(!json.contains(r#""ai":"#), "{json}");

        let back: Settings =
            serde_json::from_str(r#"{"aiEnabledFor":{"c1":true},"aiAllowed":{"p1":true}}"#)
                .expect("de");
        assert_eq!(back.ai.ai_enabled_for.get("c1"), Some(&true));
        assert_eq!(back.ai.ai_allowed.get("p1"), Some(&true));
        assert_eq!(back.ai.ai_runtime, "ollama");
    }

    /// Exactly what the renderer's `settingsSave` sends: every key, including
    /// renderer-only ones the mirror doesn't model, through every shape the
    /// IPC may hand it (a string, an owned `Value`, a borrowed `&Value`).
    #[test]
    fn the_renderers_full_payload_parses() {
        let json = r##"{"theme":"liquidGlass","accent":"#2dd4a7","monoFont":"fira","uiFont":"plexSans","fontSize":13,"density":"comfortable","ligatures":true,"reduceMotion":false,"highlightRow":true,"relativeTime":false,"confirmProd":true,"defaultLimit":300,"sqlHistoryMax":30,"editorKeymap":"default","restoreTabs":true,"autoRefresh":true,"autoRefreshSec":10,"connectTimeoutSec":5,"showSystemSchemas":true,"scopeSwitcher":"dropdown","sidebarSide":"left","titlebarPosition":"topLeftIcon","macChrome":"native","wallpaper":"default","reduceTransparency":false,"locale":"en","region":"auto","hour12":false,"firstDay":"auto","aiEnabledFor":{"c1":true},"aiProvider":"local","aiRuntime":"ollama","aiOllamaUrl":"http://localhost:11434","aiLmUrl":"http://localhost:1234/v1","aiLmModel":"","aiCustomUrl":"http://localhost:8080/v1","aiCustomModel":"","aiCustomKey":false,"aiLocalModel":"qwen2.5-coder:7b","aiVendor":"anthropic","aiKeyModel":"","aiComments":true,"aiSample":5,"aiReview":true,"aiLog":true,"aiAllowed":{}}"##;
        let s: Settings = serde_json::from_str(json).expect("renderer payload must parse");
        assert_eq!(s.ai.ai_enabled_for.get("c1"), Some(&true));
        assert_eq!(s.font_size, 13);
        // Tauri's IPC hands commands a `serde_json::Value`, not a string.
        let value: serde_json::Value = serde_json::from_str(json).unwrap();
        // Tauri's IPC deserializes through a borrowed `&Value`.
        let s = Settings::deserialize(&value).expect("IPC-shaped payload must parse");
        assert_eq!(s.ai.ai_enabled_for.get("c1"), Some(&true));
    }

    #[test]
    fn empty_object_is_all_defaults() {
        let back: Settings = serde_json::from_str("{}").expect("deserialize");
        assert_eq!(back, Settings::default());
    }
}
