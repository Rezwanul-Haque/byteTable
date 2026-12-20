// Zustand store for the settings slice (M20). localStorage is the source of
// truth; the Tauri JSON file is a mirror that survives a localStorage clear and
// is editable on disk.
//
// Persistence on every change writes both: the localStorage fast-path (read
// before mount next launch) and the disk mirror (best-effort; absent in plain
// browser dev).

import { create } from "zustand";

import { DEFAULTS, initialSettings, settingsLoad, settingsSave, type Settings } from "./api";
import { applySettings } from "./apply";
import { readCachedSettings, writeCachedSettings } from "./cache";
import { broadcastSettings } from "./sync";
import { applyZoom } from "./zoom";

/** The Settings modal's tabs. Lives here, not in the component, so any surface
 *  can ask for a specific one (the sidebar's language chip opens "language"). */
export type SettingsTabId =
  | "appearance"
  | "fonts"
  | "grid"
  | "language"
  | "behavior"
  | "masking"
  | "history"
  | "ai"
  | "agents";

interface SettingsFeatureState {
  settings: Settings;
  loaded: boolean;
  /**
   * Which tab the Settings modal is open on, or `null` when it is closed.
   * Modal visibility lives in the store rather than in App's local state
   * because openers are scattered across the tree — the rail gear, ⌘,, the
   * title-bar menu, and (M31) the language chip in every engine sidebar.
   */
  settingsTab: SettingsTabId | null;
  /** Open the modal on `tab` (Appearance by default). */
  openSettings: (tab?: SettingsTabId) => void;
  closeSettings: () => void;
  /** ⌘, semantics: open on Appearance, or close if already open. */
  toggleSettings: () => void;
  /** Reconcile the localStorage fast-path with the on-disk mirror and apply. */
  load: () => Promise<void>;
  /** Change one setting: apply, cache, and mirror to disk. */
  setSetting: <K extends keyof Settings>(key: K, value: Settings[K]) => void;
  /** Restore every setting to DEFAULTS. */
  reset: () => void;
  /** Adopt settings broadcast by another window: apply + cache, but do NOT
   *  re-save or re-broadcast (that would loop). */
  syncExternal: (settings: Settings) => void;
}

/** Apply + persist a fully-resolved settings object (both fast-path + mirror)
 *  and broadcast it to other windows. */
function persist(settings: Settings): void {
  applySettings(settings);
  applyZoom(settings.fontSize);
  writeCachedSettings(settings);
  // Best-effort disk mirror: the in-memory state + cache stay valid either way.
  // A failure is logged rather than swallowed — the backend reads this copy
  // (the connect timeout), so a mirror that silently stopped updating is a bug
  // worth seeing. Plain browser dev (no Tauri) logs it too, harmlessly.
  void settingsSave(settings).catch((err: unknown) => {
    console.warn("settings: could not save the on-disk mirror", err);
  });
  // Tell other windows to re-apply (desktop multi-window; no-op elsewhere).
  broadcastSettings(settings);
}

export const useSettingsStore = create<SettingsFeatureState>((set, get) => ({
  // No cache at all = a fresh profile: start from the OS language (M31), which
  // is exactly what the pre-mount bootstrap already applied.
  settings: readCachedSettings() ?? initialSettings(),
  loaded: false,

  settingsTab: null,
  openSettings: (tab = "appearance") => set({ settingsTab: tab }),
  closeSettings: () => set({ settingsTab: null }),
  toggleSettings: () => set((s) => ({ settingsTab: s.settingsTab ? null : "appearance" })),

  load: async () => {
    const cached = readCachedSettings();
    if (cached) {
      // localStorage wins. Re-apply so body-class hooks (which the pre-mount
      // bootstrap may have skipped before <body> existed) are set, and refresh
      // the disk mirror so an out-of-sync file catches up.
      set((state) => (state.loaded ? state : { settings: cached, loaded: true }));
      if (get().settings === cached) persist(cached);
      return;
    }

    // No cache (fresh profile, or localStorage was cleared): fall back to the
    // on-disk mirror so settings survive a clear. In plain browser dev the
    // command rejects and we keep DEFAULTS.
    let fromDisk = DEFAULTS;
    try {
      fromDisk = await settingsLoad();
    } catch {
      // Not running inside Tauri, or the backend failed — DEFAULTS already
      // applied by the bootstrap; nothing more to do.
    }
    let applied = false;
    set((state) => {
      if (state.loaded) return state;
      applied = true;
      return { settings: fromDisk, loaded: true };
    });
    if (applied) {
      applySettings(fromDisk);
      applyZoom(fromDisk.fontSize);
      writeCachedSettings(fromDisk); // seed the fast-path for next launch.
    }
  },

  setSetting: (key, value) => {
    const next: Settings = { ...get().settings, [key]: value };
    set({ settings: next, loaded: true });
    persist(next);
  },

  reset: () => {
    const next = { ...DEFAULTS };
    set({ settings: next, loaded: true });
    persist(next);
  },

  syncExternal: (settings) => {
    set({ settings, loaded: true });
    applySettings(settings);
    applyZoom(settings.fontSize);
    writeCachedSettings(settings);
    // Deliberately no settingsSave / broadcast — the originating window
    // already did both; echoing would loop.
  },
}));
