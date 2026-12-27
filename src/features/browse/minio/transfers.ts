// The transfer list, kept per connection handle and outside React: transfers
// run in Rust and go on while another tab, bucket or workspace is showing.

import { create } from "zustand";

import { registerCloseGuard } from "../../workspaces/closeGuards";
import { useWorkspacesStore } from "../../workspaces/state";
import { minioTransfersStop, minioTransfersWatch, type Transfer } from "./api";

export const isOpen = (t: Transfer): boolean => t.state !== "done" && t.state !== "cancelled";

interface Store {
  byHandle: Record<string, Transfer[]>;
  /** A workspace close waiting for "transfers are running" to be answered. */
  pendingClose: { handleId: string; name: string; close: () => void } | null;
}

export const useTransfersStore = create<Store>(() => ({ byHandle: {}, pendingClose: null }));

const NONE: Transfer[] = [];
export const useTransfers = (handleId: string): Transfer[] =>
  useTransfersStore((s) => s.byHandle[handleId] ?? NONE);

const watching = new Set<string>();

/** Follow a connection's transfers until it closes. Safe to call again. */
export function followTransfers(handleId: string): void {
  if (watching.has(handleId)) return;
  watching.add(handleId);
  minioTransfersWatch(handleId, (list) =>
    useTransfersStore.setState((s) => ({ byHandle: { ...s.byHandle, [handleId]: list } })),
  )
    .catch(() => {})
    .finally(() => watching.delete(handleId));
}

/** Cancel what a closing connection still has, then forget it. */
export async function stopTransfers(handleId: string): Promise<void> {
  await minioTransfersStop(handleId).catch(() => {});
  useTransfersStore.setState((s) => {
    const byHandle = { ...s.byHandle };
    delete byHandle[handleId];
    return { byHandle };
  });
}

registerCloseGuard((workspaceId, close) => {
  const ws = useWorkspacesStore.getState().workspaces.find((w) => w.id === workspaceId);
  if (ws?.kind !== "minio") return false;
  const list = useTransfersStore.getState().byHandle[ws.handleId] ?? NONE;
  if (!list.some(isOpen)) {
    void stopTransfers(ws.handleId);
    return false;
  }
  useTransfersStore.setState({ pendingClose: { handleId: ws.handleId, name: ws.name, close } });
  return true;
});
