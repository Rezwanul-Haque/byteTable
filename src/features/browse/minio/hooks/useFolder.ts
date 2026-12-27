import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { appErrorMessage } from "../../../../shared/api/error";
import { t } from "../../../../shared/i18n";
import { minioList, type FolderPage, type S3Object } from "../api";
import { useMn } from "../context";

export interface FolderView {
  /** Pages in the order the server gave them, so nothing already on screen
   *  moves when the next one arrives. */
  pages: FolderPage[];
  folders: string[];
  objects: S3Object[];
  hasMore: boolean;
  loading: boolean;
  /** The first page has arrived. */
  ready: boolean;
  error: string | null;
  loadMore: () => void;
}

interface Read {
  /** The folder these pages are of. Another folder's are not shown. */
  of: string;
  pages: FolderPage[];
  error: string | null;
}

const NO_PAGES: FolderPage[] = [];

/** One folder, a page at a time. Reading the same folder again (after a write,
 *  or for another search) keeps its rows until the answer is here. */
export function useFolder(
  bucket: string,
  folder: string,
  startsWith = "",
  withDeleted = false,
): FolderView {
  const { handleId, revOf } = useMn();
  const rev = revOf(bucket);
  const of = handleId + "/" + bucket + "/" + folder;
  const [read, setRead] = useState<Read>({ of: "", pages: NO_PAGES, error: null });
  const [more, setMore] = useState(false);
  // Answers to a question no longer asked are dropped.
  const run = useRef(0);

  const ask = useCallback(
    (token: string | null) =>
      minioList(handleId, bucket, folder, { startsWith, token, withDeleted }),
    [handleId, bucket, folder, startsWith, withDeleted],
  );

  useEffect(() => {
    const mine = ++run.current;
    ask(null)
      .then((page) => {
        if (run.current === mine) setRead({ of, pages: [page], error: null });
      })
      .catch((e: unknown) => {
        if (run.current !== mine) return;
        setRead({ of, pages: NO_PAGES, error: appErrorMessage(e, t("minio.err.list")) });
      })
      .finally(() => {
        if (run.current === mine) setMore(false);
      });
  }, [ask, of, rev]);
  useEffect(
    () => () => {
      run.current = -1;
    },
    [],
  );

  const mine = read.of === of;
  const pages = mine ? read.pages : NO_PAGES;
  const next = pages[pages.length - 1]?.next ?? null;
  const asking = useRef<string | null>(null);
  const loadMore = useCallback(() => {
    if (!next || asking.current === next) return;
    const turn = run.current;
    asking.current = next;
    setMore(true);
    ask(next)
      .then((page) => {
        if (run.current !== turn) return;
        setRead((r) => (r.of === of ? { of, pages: [...r.pages, page], error: null } : r));
      })
      .catch((e: unknown) => {
        if (run.current !== turn) return;
        const error = appErrorMessage(e, t("minio.err.list"));
        setRead((r) => (r.of === of ? { ...r, error } : r));
      })
      .finally(() => {
        asking.current = null;
        if (run.current === turn) setMore(false);
      });
  }, [next, ask, of]);

  return useMemo(
    () => ({
      pages,
      folders: pages.flatMap((p) => p.folders),
      objects: pages.flatMap((p) => p.objects),
      hasMore: next !== null,
      loading: more || !mine,
      ready: mine,
      error: mine ? read.error : null,
      loadMore,
    }),
    [pages, next, more, mine, read.error, loadMore],
  );
}
