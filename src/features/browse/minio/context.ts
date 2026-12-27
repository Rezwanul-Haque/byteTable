// What every MinIO component needs to know about its workspace, and the few
// things they all do the same way: refuse a write with a reason, report a
// failure, and say that a bucket changed.

import { createContext, useContext } from "react";

import { fmtDate, fmtRelative, fmtTime } from "../../../shared/i18n";
import type { Bucket } from "./api";

export interface MnContextValue {
  workspaceId: string;
  handleId: string;
  production: boolean;
  /** It is MinIO and not another S3-compatible store. */
  isMinio: boolean;
  /** The admin API answers this key, so size limits can be read and set. */
  hasLimits: boolean;
  buckets: readonly Bucket[];
  /** Why writing to this bucket is off, or null. */
  blocked: (bucket: string) => string | null;
  /** Report a failed call. A refused write also turns the bucket's write
   *  actions off, unless `mark` is false (one locked version proves nothing
   *  about the bucket). */
  failed: (bucket: string, error: unknown, mark?: boolean) => void;
  /** Say that ByteTable changed a bucket, so everything showing it reads again. */
  touch: (bucket: string) => void;
  revOf: (bucket: string) => number;
  reloadBuckets: () => Promise<void>;
  copy: (text: string, said: string) => void;
}

export const MnContext = createContext<MnContextValue | null>(null);

export function useMn(): MnContextValue {
  const ctx = useContext(MnContext);
  if (!ctx) throw new Error("useMn must be used inside the MinIO workspace");
  return ctx;
}

const STEPS: [Intl.RelativeTimeFormatUnit, number][] = [
  ["month", 30 * 86_400_000],
  ["day", 86_400_000],
  ["hour", 3_600_000],
  ["minute", 60_000],
];

/** "3 days ago", in the user's language. */
export function ago(at: number): string {
  const past = Math.max(0, Date.now() - at);
  const [unit, ms] = STEPS.find(([, m]) => past >= m) ?? ["second", 1000];
  return fmtRelative(-Math.floor(past / ms), unit);
}

/** Whether a lock still holds. */
export const inFuture = (at: number | null): boolean => (at ?? 0) > Date.now();

export const when = (at: number): string => fmtDate(at) + " " + fmtTime(at);
