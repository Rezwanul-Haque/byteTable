// The key-value data of one datacenter, shared by the sidebar tree and the
// key-value tab: every key name, and the values read so far.
//
// The key names come from one call that returns names only, so the tree and
// the folder counts cost no value read. Values are read per folder, on demand,
// and re-read after a refresh the next time they are shown.

import { useCallback, useEffect, useRef, useState } from "react";

import { appErrorMessage } from "../../../../shared/api/error";
import { t } from "../../../../shared/i18n";
import { consulKvKeys, consulKvValues, type KvEntry } from "../api";

export interface KvData {
  /** Every key name in the datacenter, or null until the first read lands. */
  keys: string[] | null;
  /** Values read so far, by key. A secret's value is always blank here. */
  values: ReadonlyMap<string, KvEntry>;
  /** Why the key names could not be read. */
  error: string | null;
  loading: boolean;
  /** Read the key names again. Values already read stay until re-read. */
  refresh: () => Promise<void>;
  /** Read the values of these keys, skipping the ones already here. */
  ensureValues: (keys: readonly string[]) => void;
}

export function useKvData(handleId: string, dc: string | undefined, enabled: boolean): KvData {
  const [keys, setKeys] = useState<string[] | null>(null);
  const [values, setValues] = useState<ReadonlyMap<string, KvEntry>>(new Map());
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  // Bumped by every refresh and datacenter switch, so a slow read that lands
  // late cannot overwrite a newer one.
  const generation = useRef(0);
  const asked = useRef(new Set<string>());

  const refresh = useCallback(async () => {
    const mine = ++generation.current;
    asked.current = new Set();
    setLoading(true);
    try {
      const list = await consulKvKeys(handleId, dc);
      if (mine !== generation.current) return;
      setKeys(list);
      // Keep what was read for keys that still exist, so the list and the
      // tree do not blank while the folder in view is read again; `asked` was
      // cleared above, so every value is re-read the next time it is shown.
      const still = new Set(list);
      setValues((prev) => new Map([...prev].filter(([key]) => still.has(key))));
      setError(null);
    } catch (e) {
      if (mine !== generation.current) return;
      setKeys([]);
      setValues(new Map());
      setError(appErrorMessage(e, t("consul.kv.err.keys")));
    } finally {
      if (mine === generation.current) setLoading(false);
    }
  }, [handleId, dc]);

  useEffect(() => {
    if (!enabled) return;
    // Another datacenter (or connection) is another store: nothing read from
    // the last one may show here.
    setKeys(null);
    setValues(new Map());
    void refresh();
  }, [enabled, refresh]);

  const ensureValues = useCallback(
    (wanted: readonly string[]) => {
      const missing = wanted.filter((k) => !asked.current.has(k));
      if (!missing.length) return;
      missing.forEach((k) => asked.current.add(k));
      const mine = generation.current;
      void consulKvValues(handleId, dc, missing)
        .then((entries) => {
          if (mine !== generation.current) return;
          setValues((prev) => {
            const next = new Map(prev);
            for (const e of entries) next.set(e.key, e);
            return next;
          });
        })
        .catch(() => {
          // The rows stay without a preview; let a later visit ask again.
          if (mine === generation.current) missing.forEach((k) => asked.current.delete(k));
        });
    },
    [handleId, dc],
  );

  return { keys, values, error, loading, refresh, ensureValues };
}
