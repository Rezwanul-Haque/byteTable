// The demo opens in Liquid Glass with ByteTable's green accent. Imported by appMain.tsx BEFORE the settings
// bootstrap, which reads localStorage synchronously: on a visitor's first
// visit (nothing stored yet) seed a partial settings blob with just the theme
// and accent.
// The app merges it over its defaults, so everything else — including the
// interface language following the OS — stays as on a fresh install. Any
// theme or accent the visitor picks afterwards is theirs and is never
// overwritten.

import { STORAGE_KEY } from "../features/settings/cache";

export const DEMO_THEME = "liquidGlass";
/** The brand green: the first preset after "Auto" in Settings → Appearance. */
export const DEMO_ACCENT = "#2dd4a7";

try {
  if (localStorage.getItem(STORAGE_KEY) === null) {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ theme: DEMO_THEME, accent: DEMO_ACCENT }));
  }
} catch {
  /* storage blocked: the settings mirror (misc.ts) still defaults to it */
}
