// Native file pickers for uploads and downloads.

import { open, save } from "@tauri-apps/plugin-dialog";

import type { Destination } from "./api";
import { leaf } from "./objects";

export async function pickUploads(): Promise<string[]> {
  return (await open({ multiple: true, directory: false })) ?? [];
}

/** One object is saved under a name the user picks; several go into a folder. */
export async function pickDestination(keys: readonly string[]): Promise<Destination | null> {
  if (keys.length === 1) {
    const file = await save({ defaultPath: leaf(keys[0]!) });
    return file ? { file } : null;
  }
  const folder = await open({ directory: true, multiple: false });
  return folder ? { folder } : null;
}
