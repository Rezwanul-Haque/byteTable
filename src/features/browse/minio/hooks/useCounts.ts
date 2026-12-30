// The sizes a listing does not give. Each count lists everything under a prefix
// in Rust, reports as it goes, and stops when its component goes away.

import { useEffect, useRef, useState } from "react";

import { minioBucketStat, minioStop, minioSummary, type BucketStat, type Summary } from "../api";
import { useMn } from "../context";

export interface FolderCount {
  /** Null until the first report. */
  total: Summary | null;
  done: boolean;
  /** Sub-folders counted so far, by prefix. */
  folders: ReadonlyMap<string, Summary>;
}

const NOTHING: FolderCount = { total: null, done: false, folders: new Map() };

/** Everything under a folder, and under each folder in it. `bucket` null: off. */
export function useSummary(bucket: string | null, folder: string): FolderCount {
  const { handleId, revOf } = useMn();
  const rev = bucket ? revOf(bucket) : 0;
  // What the count is of, so another folder's is never shown for this one.
  const of = handleId + "/" + (bucket ?? "") + "/" + folder;
  const [count, setCount] = useState<{ of: string; value: FolderCount }>({
    of: "",
    value: NOTHING,
  });
  useEffect(() => {
    if (!bucket) return;
    const runId = crypto.randomUUID();
    let live = true;
    let folders = new Map<string, Summary>();
    minioSummary(handleId, bucket, folder, runId, (p) => {
      if (!live) return;
      folders = new Map(folders);
      for (const f of p.folders) folders.set(f.prefix, f);
      setCount({ of, value: { total: p.total, done: p.done, folders } });
    }).catch(() => {
      // A size that cannot be read stays "counting"; the listing itself says
      // what is wrong.
    });
    return () => {
      live = false;
      void minioStop(runId);
    };
  }, [handleId, bucket, folder, of, rev]);
  return count.of === of ? count.value : NOTHING;
}

/** What a bucket really holds, earlier versions and unfinished uploads too. */
export function useBucketStat(bucket: string | null): BucketStat | null {
  const { handleId, revOf } = useMn();
  const rev = bucket ? revOf(bucket) : 0;
  const of = handleId + "/" + (bucket ?? "");
  const [stat, setStat] = useState<{ of: string; value: BucketStat } | null>(null);
  useEffect(() => {
    if (!bucket) return;
    const runId = crypto.randomUUID();
    let live = true;
    const show = (s: BucketStat) => {
      if (live) setStat({ of, value: s });
    };
    minioBucketStat(handleId, bucket, runId, show)
      .then(show)
      .catch(() => {});
    return () => {
      live = false;
      void minioStop(runId);
    };
  }, [handleId, bucket, of, rev]);
  return stat?.of === of ? stat.value : null;
}

/** Every bucket's real size, two at a time, for Storage use. It lists every
 *  object, so it can be stopped. */
export function useAllStats(names: readonly string[]): {
  stats: Record<string, BucketStat>;
  stopped: boolean;
  setStopped: (stopped: boolean) => void;
} {
  const { handleId, revOf } = useMn();
  const [stats, setStats] = useState<Record<string, BucketStat>>({});
  const key = names.map((n) => n + ":" + revOf(n)).join("|");
  const measured = useRef<Record<string, string>>({});
  const [stopped, setStopped] = useState(false);
  useEffect(() => {
    if (stopped) return;
    let live = true;
    const running = new Set<string>();
    const todo = names.filter((n) => measured.current[n] !== n + ":" + revOf(n));
    const worker = async () => {
      for (let n = todo.shift(); n && live; n = todo.shift()) {
        const name = n;
        const mark = name + ":" + revOf(name);
        const runId = crypto.randomUUID();
        running.add(runId);
        const show = (s: BucketStat) => {
          if (live) setStats((prev) => ({ ...prev, [name]: s }));
        };
        try {
          show(await minioBucketStat(handleId, name, runId, show));
          if (live) measured.current[name] = mark;
        } catch {
          // The row keeps its dash.
        }
        running.delete(runId);
      }
    };
    void worker();
    void worker();
    return () => {
      live = false;
      running.forEach((id) => void minioStop(id));
    };
    // `key` is the names and their revisions.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [handleId, key, stopped]);
  return { stats, stopped, setStopped };
}
