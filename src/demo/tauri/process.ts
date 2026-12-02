// Demo stand-in for `@tauri-apps/plugin-process`: quitting (⌘Q, File → Quit)
// quits the demo app for real — the shell takes it from there.

import { shell } from "../bridge";

export async function exit(): Promise<void> {
  shell()?.quitApp();
}

export async function relaunch(): Promise<void> {
  shell()?.quitApp();
}
