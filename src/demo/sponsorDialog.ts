// Open/closed state for the Sponsor dialog (the dock's coffee).

let open = false;
const listeners = new Set<() => void>();

function set(next: boolean): void {
  if (open === next) return;
  open = next;
  for (const fn of listeners) fn();
}

export const getSponsorOpen = (): boolean => open;
export const openSponsor = (): void => set(true);
export const closeSponsor = (): void => set(false);

export function subscribeSponsor(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
