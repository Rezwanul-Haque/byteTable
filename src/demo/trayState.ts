// What the app last pushed to the tray via `tray_update` (saved connections
// flagged `open`, plus the labels in the active language). The desktop shell's
// tray menu renders from this, the way the Rust tray rebuilds its native menu.

export interface TrayItem {
  id: string;
  name: string;
  open: boolean;
}

export interface TrayLabels {
  show: string;
  workspaces: string;
  noConnections: string;
  quit: string;
}

export interface TrayState {
  items: TrayItem[];
  labels: TrayLabels;
}

let state: TrayState = {
  items: [],
  labels: {
    show: "Show ByteTable",
    workspaces: "Workspaces",
    noConnections: "No saved connections",
    quit: "Quit ByteTable",
  },
};
const listeners = new Set<() => void>();

export function getTrayState(): TrayState {
  return state;
}

export function setTrayState(next: TrayState): void {
  state = next;
  for (const fn of listeners) fn();
}

export function subscribeTrayState(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
