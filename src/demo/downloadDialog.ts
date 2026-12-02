// Open/closed state for the Download dialog, which every Download entry point
// in the shell (menu bar, ByteTable menu, dock, Features, notices, the desktop's
// Windows / Linux icons) opens. An entry point may ask for a specific OS tab.

import type { Os } from "./downloads";

let open = false;
let requestedOs: Os | null = null;
/** Bumped on every open, so the dialog can start each opening fresh. */
let session = 0;
const listeners = new Set<() => void>();

function emit(): void {
  for (const fn of listeners) fn();
}

export const getDownloadOpen = (): boolean => open;

/** The OS tab the opener asked for (null: the visitor's own OS). */
export const getRequestedOs = (): Os | null => requestedOs;

export const getDownloadSession = (): number => session;

export function openDownload(os: Os | null = null): void {
  requestedOs = os;
  session++;
  open = true;
  emit();
}

export function closeDownload(): void {
  if (!open) return;
  open = false;
  emit();
}

export function subscribeDownload(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
