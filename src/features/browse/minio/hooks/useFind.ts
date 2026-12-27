import { useEffect, useState } from "react";

import { appErrorMessage } from "../../../../shared/api/error";
import { t } from "../../../../shared/i18n";
import { minioFind, minioStop, type Found } from "../api";
import { useMn } from "../context";

/** Matches shown; the rest are counted. */
const SHOWN = 500;

export interface FindView {
  /** Null while it is still looking. */
  found: Found | null;
  /** Names looked at so far. */
  scanned: number;
  error: string | null;
  stop: () => void;
}

/**
 * Every file in a bucket whose key contains `text`, whatever the capitals. The
 * store has no index, so this goes through every name; another text, or leaving,
 * stops it. `text` empty: off.
 */
export function useFind(bucket: string, text: string): FindView {
  const { handleId, revOf } = useMn();
  const rev = revOf(bucket);
  // What the answer is to, so an old one is never shown for a new question.
  const of = bucket + "/" + text;
  const [state, setState] = useState<{
    of: string;
    runId: string;
    found: Found | null;
    scanned: number;
    error: string | null;
  } | null>(null);
  useEffect(() => {
    if (!text) return;
    const runId = crypto.randomUUID();
    let live = true;
    const base = { of, runId, found: null, scanned: 0, error: null };
    minioFind(
      handleId,
      bucket,
      "",
      { contains: text, sort: "name", limit: SHOWN },
      runId,
      (scanned) => live && setState({ ...base, scanned }),
    )
      .then((found) => live && setState({ ...base, found, scanned: found.scanned }))
      .catch(
        (e: unknown) =>
          live && setState({ ...base, error: appErrorMessage(e, t("minio.err.failed")) }),
      );
    return () => {
      live = false;
      void minioStop(runId);
    };
  }, [handleId, bucket, text, of, rev]);
  const mine = state?.of === of ? state : null;
  return {
    found: mine?.found ?? null,
    scanned: mine?.scanned ?? 0,
    error: mine?.error ?? null,
    stop: () => {
      if (mine) void minioStop(mine.runId);
    },
  };
}
