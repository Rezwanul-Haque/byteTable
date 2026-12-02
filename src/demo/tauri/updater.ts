// Demo stand-in for `@tauri-apps/plugin-updater`: never an update to install.
export type Update = never;

export async function check(): Promise<null> {
  return null;
}
