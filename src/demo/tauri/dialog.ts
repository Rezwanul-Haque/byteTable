// Demo stand-in for `@tauri-apps/plugin-dialog`. There is no file system in the
// browser demo: file pickers report "cancelled" after telling the shell why.

import { shell } from "../bridge";

function noFiles(): null {
  shell()?.announce("dialog", "Files on your disk need the desktop app.");
  return null;
}

export async function open(): Promise<null> {
  return noFiles();
}

export async function save(): Promise<null> {
  return noFiles();
}

export async function ask(message: string): Promise<boolean> {
  return window.confirm(message);
}

export async function confirm(message: string): Promise<boolean> {
  return window.confirm(message);
}

export async function message(text: string): Promise<void> {
  window.alert(text);
}
