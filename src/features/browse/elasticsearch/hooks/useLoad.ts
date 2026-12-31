// Load one thing a view needs, keeping what it showed while it reads again.

import { useEffect, useState } from "react";

import { appErrorMessage } from "../../../../shared/api/error";
import { t } from "../../../../shared/i18n";

export interface Loaded<T> {
  /** The last answer, also while the next one is on its way. */
  data: T | null;
  /** Why the last run failed, in Elasticsearch's words. */
  error: string | null;
  loading: boolean;
}

/**
 * Run `load` now and whenever `key` changes. A result that lands after a newer
 * run started is dropped. A null `key` runs nothing.
 */
export function useLoad<T>(key: string | null, load: () => Promise<T>): Loaded<T> {
  const [state, setState] = useState<Loaded<T>>({ data: null, error: null, loading: true });
  useEffect(() => {
    if (key === null) return;
    let live = true;
    setState((s) => ({ ...s, loading: true }));
    load().then(
      (data) => {
        if (live) setState({ data, error: null, loading: false });
      },
      (e: unknown) => {
        if (!live) return;
        const error = appErrorMessage(e, t("elastic.err.failed"));
        setState({ data: null, error, loading: false });
      },
    );
    return () => {
      live = false;
    };
    // `key` names everything the load depends on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return state;
}
