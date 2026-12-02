// Demo stand-in for `@tauri-apps/plugin-os`: the demo always looks like macOS,
// so shortcuts render as ⌘ and the title bar takes its macOS layout.
export function platform(): string {
  return "macos";
}

export function type(): string {
  return "macos";
}

export function version(): string {
  return "15.0.0";
}

export function arch(): string {
  return "aarch64";
}

export function locale(): Promise<string | null> {
  return Promise.resolve(navigator.language ?? null);
}
