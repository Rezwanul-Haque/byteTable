// What each Copy to local tab holds. Kept outside the component because only
// the active tab is mounted: a running copy, its result and the choices behind
// it must survive a look at another tab.

import { create } from "zustand";

import { appErrorMessage } from "../../shared/api/error";
import { t } from "../../shared/i18n";
import { currentLimits, recordingFor } from "../change_history/recording";
import { useHistoryStore } from "../change_history/state";
import {
  subsetCancel,
  subsetCopy,
  type Choices,
  type CopyResult,
  type Destination,
  type Progress,
  type Rule,
  type Selection,
  type WriteMode,
} from "./api";
import type { Start } from "./model";

export interface Run {
  id: string;
  /** The latest word on each table. */
  tables: Record<string, Progress>;
  stopping: boolean;
}

export interface Session extends Start {
  rules: Record<string, Rule>;
  allCols: boolean;
  destId: string;
  writeMode: WriteMode;
  ack: boolean;
  /** "Read every row in one go" was agreed to. */
  bulk: boolean;
  /** The last "Copy rows to local…" request this tab acted on. */
  asked?: number;
  run: Run | null;
  done: (CopyResult & { destination: string }) | null;
  failed: string | null;
}

export const EMPTY: Session = {
  root: "",
  mode: "latest",
  take: 20,
  where: "",
  skip: [],
  perTable: 1000,
  rules: {},
  allCols: false,
  destId: "",
  writeMode: "replace",
  ack: false,
  bulk: false,
  run: null,
  done: null,
  failed: null,
};

interface SubsetState {
  sessions: Record<string, Session>;
  patch: (tabId: string, patch: Partial<Session>) => void;
  /** A step changed: whatever was copied before no longer matches it. */
  change: (tabId: string, patch: Partial<Session>) => void;
  copy: (
    tabId: string,
    args: {
      handleId: string;
      schema: string;
      destination: Destination;
      selection: Selection;
      choices: Choices;
    },
  ) => Promise<CopyResult | null>;
  stop: (tabId: string) => void;
}

export const useSubsetStore = create<SubsetState>((set, get) => {
  const patch = (tabId: string, p: Partial<Session>) =>
    set((s) => ({
      sessions: { ...s.sessions, [tabId]: { ...(s.sessions[tabId] ?? EMPTY), ...p } },
    }));
  return {
    sessions: {},
    patch,
    change: (tabId, p) => patch(tabId, { ...p, done: null, failed: null }),
    copy: async (tabId, { destination, ...args }) => {
      const runId = crypto.randomUUID();
      patch(tabId, {
        run: { id: runId, tables: {}, stopping: false },
        done: null,
        failed: null,
      });
      try {
        const limits = (await recordingFor(destination.id)) ? currentLimits() : null;
        const result = await subsetCopy(
          { ...args, destinationId: destination.id, limits, runId },
          (p) => {
            const run = get().sessions[tabId]?.run;
            if (run?.id !== runId) return;
            patch(tabId, { run: { ...run, tables: { ...run.tables, [p.table]: p } } });
          },
        );
        if (result.cancelled) {
          patch(tabId, { run: null, failed: t("subset.stopped") });
          return null;
        }
        patch(tabId, { run: null, done: { ...result, destination: destination.name } });
        // A workspace open on the destination shows the new rows.
        if (result.entry) useHistoryStore.getState().bump();
        useHistoryStore.getState().noteApplied(destination.id);
        return result;
      } catch (err) {
        patch(tabId, { run: null, failed: appErrorMessage(err, t("subset.failed")) });
        return null;
      }
    },
    stop: (tabId) => {
      const run = get().sessions[tabId]?.run;
      if (!run) return;
      patch(tabId, { run: { ...run, stopping: true } });
      void subsetCancel(run.id);
    },
  };
});
