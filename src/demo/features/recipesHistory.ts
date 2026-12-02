// Show me recipes for the Features drawer's change-history items (record, undo, settings).
// Merged into RECIPES in recipes.ts; see that file for the Recipe contract.
// The log behind them is the demo backend's seeded one (backend/history.ts).

import { replayable } from "../backend/history";
import { app, open, sleep, store, waitFor, type Recipe } from "./recipes";

/** ByteShop's Change history tab, once its list has loaded. */
async function openHistory(): Promise<void> {
  await open("sqlite");
  store().openHistoryTab();
  await waitFor(() => app.has(".ul-item"), 4000).catch(() => undefined);
}

/** Select a list entry by its title text and wait for its action bar. */
async function pick(target: string): Promise<boolean> {
  if (!app.click(target)) return false;
  return waitFor(() => app.has(".ul-actions"), 3000).catch(() => false);
}

export const HISTORY_RECIPES: Record<string, Recipe> = {
  // The list of today's recorded changes, then one entry's Undo and an undone
  // entry's Redo.
  historyLog: {
    ring: ".ul-list",
    run: openHistory,
    after: async () => {
      if (await pick(".ul-item|Updated 2 rows")) {
        void app.spotlight(".ul-actions .btn-filled");
        await sleep(1500);
      }
      if (await pick(".ul-item.s-undone")) {
        await sleep(200);
        void app.spotlight(".ul-actions .btn-filled");
        await sleep(1500);
        void app.spotlight(".ul-hist");
      }
    },
  },
  // The shipped-orders UPDATE: per-row preview (one row skipped, changed since),
  // the exact statements, Undo, then the outcome.
  historyUndo: {
    ring: ".ul-item|Updated 3 rows",
    run: async () => {
      // A second play in the same visit finds those rows already undone:
      // put them back first so Undo is there to press again.
      replayable("UPDATE orders SET status");
      await openHistory();
      await pick(".ul-item|Updated 3 rows");
    },
    after: async () => {
      void app.spotlight(".ul-rows");
      await sleep(1500);
      if (app.has(".ul-row.conflict")) {
        void app.spotlight(".ul-row.conflict");
        await sleep(1500);
      }
      app.click(".ul-disc");
      if (await waitFor(() => app.has(".ul-disc[aria-expanded=true]"), 2000).catch(() => false)) {
        await sleep(150);
        void app.spotlight(".ul-block:has(.ul-disc) .ul-sql");
        await sleep(1600);
      }
      void app.spotlight(".ul-actions .btn-filled");
      await sleep(1100);
      if (!app.click(".ul-actions .btn-filled:not([disabled])")) return;
      if (await waitFor(() => app.has(".ul-hist"), 3000).catch(() => false)) {
        await sleep(200);
        void app.spotlight(".ul-d-head");
        await sleep(1300);
        void app.spotlight(".ul-hist");
      }
    },
  },
  // Settings → Change history: retention limits, then the tab's per-connection
  // "Record on this connection" switch.
  historySettings: {
    ring: ".set-modal .set-row|Keep changes for",
    run: async () => {
      await open("sqlite");
      app.settings.getState().openSettings("history");
    },
    after: async () => {
      void app.spotlight(".set-modal .set-row|Keep at most");
      await sleep(1300);
      void app.spotlight(".set-modal .set-row|Largest change");
      await sleep(1300);
      void app.spotlight(".set-modal .set-row|Record changes");
      await sleep(1300);
      app.settings.getState().closeSettings();
      await openHistory();
      await sleep(200);
      void app.spotlight(".ul-rec");
    },
  },
};
