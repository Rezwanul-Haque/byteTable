// What a data file's board, recent notebooks and assistant switch are keyed by.
//
// `durableId` (workspaces/types) names the key: the file's path, or — pasted
// text and the samples have none — the open workspace itself. The second kind
// must not outlive that workspace, so it is swept here; and a save that gives
// the workspace another path moves what belongs to it along.

import { boardKey } from "../brainstorm_board/persist";
import { forgetRecent } from "../notebooks/files";
import { useSettingsStore } from "../settings/state";
import { useWorkspacesStore } from "../workspaces/state";
import { durableId, UNSAVED_FILE_ID, type Workspace } from "../workspaces/types";

/** A data file's one board (a file has no schemas to have one each). */
export const BOARD_SCOPE = "";

/** Without the entries of unsaved files that are no longer open. */
export function withoutClosed(
  map: Record<string, boolean>,
  open: ReadonlySet<string>,
): Record<string, boolean> {
  const kept = Object.entries(map).filter(
    ([id]) => !id.startsWith(UNSAVED_FILE_ID) || open.has(id),
  );
  return kept.length === Object.keys(map).length ? map : Object.fromEntries(kept);
}

/** Drop what unsaved files left behind once their workspaces are gone. */
export function sweepUnsavedFiles(): void {
  const open = new Set(useWorkspacesStore.getState().workspaces.map(durableId));
  const { settings, setSetting } = useSettingsStore.getState();
  const enabled = withoutClosed(settings.aiEnabledFor, open);
  if (enabled !== settings.aiEnabledFor) setSetting("aiEnabledFor", enabled);
  forgetRecent((id) => id.startsWith(UNSAVED_FILE_ID) && !open.has(id));
  try {
    const keep = new Set([...open].map((id) => boardKey(id, BOARD_SCOPE)));
    // The key minus its scope part: every unsaved file's board starts with it.
    const prefix = boardKey(UNSAVED_FILE_ID, BOARD_SCOPE).slice(0, -1);
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith(prefix) && !keep.has(key)) localStorage.removeItem(key);
    }
  } catch {
    /* storage unavailable: nothing was kept there either */
  }
}

/**
 * The workspace now shows the same contents under another path (Save a copy).
 * Its board and its assistant switch come along; a board already drawn for the
 * target file is left as it is.
 */
export function carryIdentity(from: string, to: string): void {
  if (from === to) return;
  const { settings, setSetting } = useSettingsStore.getState();
  if (settings.aiEnabledFor[from]) {
    setSetting("aiEnabledFor", { ...settings.aiEnabledFor, [to]: true });
  }
  try {
    const board = localStorage.getItem(boardKey(from, BOARD_SCOPE));
    const target = boardKey(to, BOARD_SCOPE);
    if (board && localStorage.getItem(target) === null) localStorage.setItem(target, board);
  } catch {
    /* storage unavailable */
  }
}

/** {@link durableId} for the workspace once it shows the file at `path`. */
export const idAt = (ws: Workspace, path: string): string =>
  durableId({ ...ws, file: ws.file && { ...ws.file, path } });
