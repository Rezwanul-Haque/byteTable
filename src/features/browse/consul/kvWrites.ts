// The key-value writes, as the components make them.
//
// Consul keeps no earlier values, so every write goes through the change
// history when it is recording for this connection: the same write is made,
// and what it replaced is kept so it can be undone. When recording is off the
// plain command runs and nothing is kept.

import { historyConsulEarlier, type ConsulEarlier } from "../../change_history/api";
import { consulEditIfOn } from "../../change_history/documentWrites";
import { workspaceForHandle } from "../../change_history/recording";
import {
  consulKvDelete,
  consulKvImport,
  consulKvMove,
  consulKvPut,
  type ImportItem,
  type KvEntry,
  type PutOutcome,
} from "./api";

/** Where a write goes. */
export interface KvTarget {
  handleId: string;
  /** The datacenter to send; undefined means the agent's own. */
  dc: string | undefined;
}

/**
 * Write a value. `cas` is the `modifyIndex` the editor last saw (0 means "only
 * if the key does not exist"); `undefined` writes whatever the key holds.
 */
export async function kvPut(
  at: KvTarget,
  key: string,
  value: string,
  cas: number | undefined,
): Promise<PutOutcome> {
  const rec = await consulEditIfOn(at.handleId, at.dc, {
    op: "put",
    key,
    value,
    ...(cas === undefined ? {} : { cas }),
  });
  return rec ? (rec.result as PutOutcome) : consulKvPut(at.handleId, at.dc, key, value, cas);
}

/** Delete a key, or with `recurse` a folder. Resolves to how many keys went. */
export async function kvDelete(at: KvTarget, key: string, recurse: boolean): Promise<number> {
  const rec = await consulEditIfOn(at.handleId, at.dc, { op: "delete", key, recurse });
  return rec ? (rec.result as number) : consulKvDelete(at.handleId, at.dc, key, recurse);
}

/** Rename (one transaction) or, with `copy`, duplicate. */
export async function kvMove(
  at: KvTarget,
  from: string,
  to: string,
  copy: boolean,
): Promise<KvEntry> {
  const rec = await consulEditIfOn(at.handleId, at.dc, { op: "move", from, to, copy });
  return rec ? (rec.result as KvEntry) : consulKvMove(at.handleId, at.dc, from, to, copy);
}

/** Write imported keys. Resolves to how many were written. */
export async function kvImport(at: KvTarget, items: ImportItem[]): Promise<number> {
  const rec = await consulEditIfOn(at.handleId, at.dc, { op: "import", items });
  return rec ? (rec.result as number) : consulKvImport(at.handleId, at.dc, items);
}

/**
 * The values ByteTable replaced for one key, newest first, from the change
 * history. Empty when the connection is not saved, and for writes made while
 * recording was off.
 */
export async function kvEarlier(
  handleId: string,
  dcName: string,
  key: string,
): Promise<ConsulEarlier[]> {
  const ws = workspaceForHandle(handleId);
  return ws ? historyConsulEarlier(ws.saved.id, dcName, key) : [];
}
