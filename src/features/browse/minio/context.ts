// What every MinIO component needs to know about its workspace, and the few
// things they all do the same way: refuse a write with a reason, report a
// failure, and say that a bucket changed.

import { createContext, useContext } from "react";

import { fmtDate, fmtRelative, fmtTime, type StringKey } from "../../../shared/i18n";
import type { useT } from "../../../shared/i18n/useT";
import type { StoreProfile } from "../../connections/api";
import type { Bucket } from "./api";

export interface MnContextValue {
  workspaceId: string;
  handleId: string;
  production: boolean;
  /** What this store can do. Ask this, never which provider it is. */
  store: StoreProfile;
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

/** The long names of the places a provider has. */
const PLACE_NAME: Record<string, StringKey> = {
  "": "objstore.r2.place.auto",
  WNAM: "objstore.r2.place.wnam",
  ENAM: "objstore.r2.place.enam",
  WEUR: "objstore.r2.place.weur",
  EEUR: "objstore.r2.place.eeur",
  APAC: "objstore.r2.place.apac",
  OC: "objstore.r2.place.oc",
};

/** "region eu-west-1", or "location WEUR" where a place is only a hint. */
export const placeIn = (
  t: ReturnType<typeof useT>,
  store: StoreProfile,
  place: string,
  long = false,
): string =>
  t(store.homePlace ? "objstore.s3.region" : "minio.place.in", {
    place: long ? placeName(t, place) : place,
  });

/** Why no policy can open this bucket, or null. */
export function blockedPublic(t: ReturnType<typeof useT>, bucket: Bucket): string | null {
  if (bucket.block === "account") return t("objstore.s3.blockedAccount");
  return bucket.block === "on" ? t("objstore.s3.blockedHere") : null;
}

/** "WEUR · Western Europe"; the plain code when it has no name here. */
export function placeName(t: ReturnType<typeof useT>, place: string): string {
  const key = PLACE_NAME[place];
  if (!key) return place;
  return place ? place + " · " + t(key) : t(key);
}
