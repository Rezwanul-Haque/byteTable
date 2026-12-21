// Load one thing a Consul view needs, and say how that went in the terms the
// views show: still loading, ready, refused by the ACL token, or failed.

import { useEffect, useState } from "react";

import { appErrorMessage } from "../../../../shared/api/error";
import { t } from "../../../../shared/i18n";
import { isUnsupported } from "../api";

export type Loaded<T> =
  | { state: "loading" }
  | { state: "ready"; data: T }
  /** The ACL token may not read this (or the feature is off on the agent). */
  | { state: "denied"; message: string }
  | { state: "error"; message: string };

/**
 * Run `load` now and whenever `deps` change. A result that lands after a newer
 * run started is dropped. `load` must be stable for a given `deps`.
 */
export function useLoad<T>(load: () => Promise<T>, deps: readonly unknown[]): Loaded<T> {
  const [result, setResult] = useState<Loaded<T>>({ state: "loading" });
  useEffect(() => {
    let live = true;
    setResult((prev) => (prev.state === "ready" ? prev : { state: "loading" }));
    load()
      .then((data) => {
        if (live) setResult({ state: "ready", data });
      })
      .catch((e: unknown) => {
        if (!live) return;
        const message = appErrorMessage(e, t("consul.err.load"));
        setResult(isUnsupported(e) ? { state: "denied", message } : { state: "error", message });
      });
    return () => {
      live = false;
    };
    // The caller names what the load depends on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  return result;
}
