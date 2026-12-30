// Typed invoke() wrappers for the object-storage slice, plus the TS mirrors of
// the Rust wire types in `src-tauri/src/shared/ports/object_store.rs` and
// `src-tauri/src/features/object_store`. Times are milliseconds since the epoch.
//
// Three things to know before using these:
//
// 1. **A bucket is flat.** A "folder" is a prefix ending in a slash; "" is the
//    top of the bucket.
// 2. **A write the access key may not make throws `unsupported`.** That is what
//    turns a bucket's write actions off (see `useWriteGate`).
// 3. **Counts stream.** `minioSummary` and `minioBucketStat` list everything
//    under a prefix. They report as they go and take a `runId` to stop them.

import { Channel, convertFileSrc, invoke } from "@tauri-apps/api/core";

import { isAppErrorPayload } from "../../../shared/api/error";
import type { Group } from "./objects";

/** Block public access, S3's switch over every policy. */
export type PublicBlock = "on" | "partly" | "off" | "account" | "unknown";
/** An archived object's restore. S3 tells no speed and no progress. */
export interface Restore {
  ongoing: boolean;
  /** Until when the finished copy can be read. */
  until: number | null;
}
export type RestoreSpeed = "expedited" | "standard" | "bulk";
export type BucketAccess = "private" | "public-read" | "public-write" | "custom" | "unknown";
export type Versioning = "off" | "on" | "paused" | "unknown";

export interface LockRule {
  /** `governance` / `compliance`; "" when the bucket has no default rule. */
  mode: string;
  days: number;
}

export interface BucketFlags {
  access: BucketAccess;
  /** Public, and anyone may list the names in it too. */
  listable: boolean;
  versioning: Versioning;
  lock: LockRule | null;
  /** Which of the store's places it is in, when the store says. */
  place: string | null;
  /** The host its objects can be downloaded from without a key, where known. */
  publicAddress: string | null;
  /** Anyone can read something in it now. */
  open: boolean;
  /** Null where the store has no such switch. */
  block: PublicBlock | null;
  /** A public policy that only the block holds back. */
  openBehindBlock: boolean;
  /** Why the bucket cannot be used at all, when that is known. */
  problem: string | null;
}

export interface Bucket extends BucketFlags {
  name: string;
  created: number | null;
}

export interface S3Object {
  key: string;
  size: number;
  modified: number;
  etag: string;
  storageClass: string;
  restore: Restore | null;
  /** Its latest version is a delete marker; `modified` is then when. */
  deleted: boolean;
  /** 0 when the listing did not look. */
  versions: number;
}

export interface FolderPage {
  folders: string[];
  objects: S3Object[];
  next: string | null;
}

export interface ObjectHead {
  key: string;
  size: number;
  modified: number;
  etag: string;
  contentType: string;
  storageClass: string;
  metadata: Record<string, string>;
  tags: Record<string, string>;
  tagsKnown: boolean;
  lockMode: string | null;
  lockUntil: number | null;
  legalHold: boolean;
  versionId: string | null;
  restore: Restore | null;
}

export interface ObjectVersion {
  key: string;
  id: string;
  size: number;
  modified: number;
  latest: boolean;
  marker: boolean;
  storageClass: string;
  restore: Restore | null;
}

export interface GroupTotal {
  group: Group;
  size: number;
  count: number;
}

export interface Summary {
  count: number;
  size: number;
  newest: number;
  groups: GroupTotal[];
}

export interface SummaryProgress {
  total: Summary;
  /** Sub-folders finished since the last report. */
  folders: (Summary & { prefix: string })[];
  done: boolean;
}

export interface UnfinishedUpload {
  key: string;
  id: string;
  started: number;
  parts: number;
  size: number;
}

export interface BucketStat {
  objects: number;
  size: number;
  hidden: number;
  versions: number;
  markers: number;
  uploads: UnfinishedUpload[];
  lockedUntil: number | null;
  done: boolean;
}

export interface LifecycleRule {
  id: string;
  prefix: string;
  enabled: boolean;
  expireDays: number | null;
  noncurrentDays: number | null;
  abortDays: number | null;
  /** Moves objects to this storage class, `moveDays` after they were made. */
  moveTo: string | null;
  moveDays: number | null;
  other: boolean;
}

/** A setting, or why it could not be read. */
export interface Answer<T> {
  value: T | null;
  error: string | null;
}

export type Quota = { kind: "unavailable" } | { kind: "known"; limit: number | null };

export interface BucketSettings {
  flags: BucketFlags;
  policy: Answer<string | null>;
  rules: Answer<LifecycleRule[]>;
  tags: Answer<Record<string, string>>;
  quota: Quota;
}

export interface ServerUsage {
  drives: number;
  capacity: number;
  used: number;
  buckets: Record<string, { size: number; objects: number }>;
}

export interface Deleted {
  count: number;
  failed: number;
  firstFailure: { key: string; message: string } | null;
}

export interface TextPreview {
  text: string;
  partial: boolean;
  binary: boolean;
}

export interface LocalFile {
  path: string;
  name: string;
  size: number;
}

export interface Transfer {
  id: string;
  dir: "up" | "down";
  bucket: string;
  key: string;
  path: string;
  size: number;
  done: number;
  state: "queued" | "active" | "paused" | "failed" | "done" | "cancelled";
  parts: number;
  partsDone: number;
  rate: number;
  error: string | null;
  denied: boolean;
}

export interface FindQuery {
  name?: string;
  /** Anywhere in the key, folders included, whatever the capitals. */
  contains?: string;
  larger?: number;
  smaller?: number;
  /** Changed before / after this moment. */
  before?: number;
  after?: number;
  sort: "name" | "size" | "age";
  limit: number;
}

export interface Found {
  objects: Pick<S3Object, "key" | "size" | "modified" | "storageClass" | "restore">[];
  /** Every match, also those past the limit. */
  count: number;
  size: number;
  scanned: number;
  stopped: boolean;
}

export type RuleKind = "objects" | "versions" | "uploads" | "class";
export interface NewRule {
  kind: RuleKind;
  days: number;
  prefix: string;
  /** For `class`: the one to move to. */
  class?: string;
}
export type Destination = { file: string } | { folder: string };

/** True when a call failed because the access key may not make it. */
export function isDenied(error: unknown): boolean {
  return isAppErrorPayload(error) && error.kind === "unsupported";
}

function channel<T>(onMessage: (m: T) => void): Channel<T> {
  const c = new Channel<T>();
  c.onmessage = onMessage;
  return c;
}

// -- Reading ----------------------------------------------------------------

export function minioListBuckets(handleId: string): Promise<Bucket[]> {
  return invoke("minio_list_buckets", { handleId });
}

/** The names alone, sorted: one request, for the automatic refresh. */
export function minioBucketNames(handleId: string): Promise<string[]> {
  return invoke("minio_bucket_names", { handleId });
}

/** What MinIO's own admin API says, or null when there is none to ask. */
export function minioServerUsage(handleId: string): Promise<ServerUsage | null> {
  return invoke("minio_server_usage", { handleId });
}

export function minioList(
  handleId: string,
  bucket: string,
  folder: string,
  opts: { startsWith?: string; token?: string | null; withDeleted?: boolean } = {},
): Promise<FolderPage> {
  return invoke("minio_list", {
    handleId,
    bucket,
    folder,
    startsWith: opts.startsWith ?? "",
    token: opts.token ?? null,
    withDeleted: opts.withDeleted ?? false,
  });
}

export function minioHead(
  handleId: string,
  bucket: string,
  key: string,
  version?: string,
): Promise<ObjectHead> {
  return invoke("minio_head", { handleId, bucket, key, version: version ?? null });
}

export function minioVersions(
  handleId: string,
  bucket: string,
  key: string,
): Promise<ObjectVersion[]> {
  return invoke("minio_versions", { handleId, bucket, key });
}

/** Which of these keys are already there. */
export function minioExisting(handleId: string, bucket: string, keys: string[]): Promise<string[]> {
  return invoke("minio_existing", { handleId, bucket, keys });
}

export function minioReadText(handleId: string, bucket: string, key: string): Promise<TextPreview> {
  return invoke("minio_read_text", { handleId, bucket, key });
}

/** Where an `<img>` or a player loads an object from. Rust answers it, so it
 *  works behind a tunnel and with a private CA. `etag` defeats the cache. */
export function minioObjectSrc(
  handleId: string,
  bucket: string,
  key: string,
  etag: string,
): string {
  const src = convertFileSrc(handleId + "/" + bucket + "/" + key, "btobject");
  return src.startsWith("data:") ? src : src + "?v=" + encodeURIComponent(etag);
}

export function minioSummary(
  handleId: string,
  bucket: string,
  folder: string,
  runId: string,
  onProgress: (p: SummaryProgress) => void,
  fresh = false,
): Promise<Summary> {
  return invoke("minio_summary", {
    handleId,
    bucket,
    folder,
    fresh,
    runId,
    onProgress: channel(onProgress),
  });
}

export function minioBucketStat(
  handleId: string,
  bucket: string,
  runId: string,
  onProgress: (s: BucketStat) => void,
): Promise<BucketStat> {
  return invoke("minio_bucket_stat", { handleId, bucket, runId, onProgress: channel(onProgress) });
}

export function minioCountOlder(
  handleId: string,
  bucket: string,
  prefix: string,
  days: number,
  runId: string,
): Promise<number> {
  return invoke("minio_count_older", { handleId, bucket, prefix, days, runId });
}

/** Stop a running count, folder delete or bucket empty. */
export function minioStop(runId: string): Promise<void> {
  return invoke("minio_stop", { runId });
}

/** The console's `find`: every object under a prefix, looked at one by one. */
export function minioFind(
  handleId: string,
  bucket: string,
  prefix: string,
  query: FindQuery,
  runId: string,
  onProgress: (scanned: number) => void,
): Promise<Found> {
  return invoke("minio_find", {
    handleId,
    bucket,
    prefix,
    query,
    runId,
    onProgress: channel(onProgress),
  });
}

export function minioPresign(
  handleId: string,
  bucket: string,
  key: string,
  seconds: number,
): Promise<string> {
  return invoke("minio_presign", { handleId, bucket, key, seconds });
}

export function minioBucketSettings(handleId: string, bucket: string): Promise<BucketSettings> {
  return invoke("minio_bucket_settings", { handleId, bucket });
}

// -- Objects ----------------------------------------------------------------

export function minioNewFolder(handleId: string, bucket: string, folder: string): Promise<void> {
  return invoke("minio_new_folder", { handleId, bucket, folder });
}

/** Rename or move; with `keep`, duplicate. */
export function minioRelocate(
  handleId: string,
  bucket: string,
  from: string,
  to: string,
  keep: boolean,
): Promise<void> {
  return invoke("minio_relocate", { handleId, bucket, from, to, keep });
}

export function minioDelete(handleId: string, bucket: string, keys: string[]): Promise<Deleted> {
  return invoke("minio_delete", { handleId, bucket, keys });
}

export function minioDeleteFolder(
  handleId: string,
  bucket: string,
  folder: string,
  runId: string,
  onProgress: (count: number) => void,
): Promise<Deleted> {
  return invoke("minio_delete_folder", {
    handleId,
    bucket,
    folder,
    runId,
    onProgress: channel(onProgress),
  });
}

export function minioUndelete(handleId: string, bucket: string, key: string): Promise<void> {
  return invoke("minio_undelete", { handleId, bucket, key });
}

export function minioMakeCurrent(
  handleId: string,
  bucket: string,
  key: string,
  version: string,
): Promise<void> {
  return invoke("minio_make_current", { handleId, bucket, key, version });
}

export function minioRemoveVersion(
  handleId: string,
  bucket: string,
  key: string,
  version: string,
): Promise<void> {
  return invoke("minio_remove_version", { handleId, bucket, key, version });
}

export function minioSetMetadata(
  handleId: string,
  bucket: string,
  key: string,
  metadata: Record<string, string>,
): Promise<void> {
  return invoke("minio_set_metadata", { handleId, bucket, key, metadata });
}

/** Move an object to another storage class: a copy onto itself on the server. */
export function minioSetClass(
  handleId: string,
  bucket: string,
  key: string,
  storageClass: string,
): Promise<void> {
  return invoke("minio_set_class", { handleId, bucket, key, class: storageClass });
}

/** Ask for a readable copy of an archived object. It takes minutes to hours. */
export function minioRestore(
  handleId: string,
  bucket: string,
  key: string,
  days: number,
  speed: RestoreSpeed,
): Promise<void> {
  return invoke("minio_restore", { handleId, bucket, key, days, speed });
}

/** All four settings of Block public access together. */
export function minioSetPublicBlock(handleId: string, bucket: string, on: boolean): Promise<void> {
  return invoke("minio_set_public_block", { handleId, bucket, on });
}

export function minioSetTags(
  handleId: string,
  bucket: string,
  key: string,
  tags: Record<string, string>,
): Promise<void> {
  return invoke("minio_set_tags", { handleId, bucket, key, tags });
}

// -- Buckets ----------------------------------------------------------------

/** Resolves to why the size limit was not set, when only that failed. */
export function minioCreateBucket(
  handleId: string,
  bucket: {
    name: string;
    versioning: boolean;
    lock: boolean;
    limit: number | null;
    /** One of the store's places; null leaves it to the store. */
    place: string | null;
  },
): Promise<string | null> {
  return invoke("minio_create_bucket", { handleId, ...bucket });
}

/** Empty a bucket; with `remove`, delete it too. */
export function minioEmptyBucket(
  handleId: string,
  bucket: string,
  remove: boolean,
  runId: string,
  onProgress: (count: number) => void,
): Promise<Deleted> {
  return invoke("minio_empty_bucket", {
    handleId,
    bucket,
    remove,
    runId,
    onProgress: channel(onProgress),
  });
}

/** Public read, or private. `replace` drops a hand-written policy for good. */
export function minioSetPublic(
  handleId: string,
  bucket: string,
  on: boolean,
  replace = false,
): Promise<void> {
  return invoke("minio_set_public", { handleId, bucket, public: on, replace });
}

export function minioSetVersioning(handleId: string, bucket: string, on: boolean): Promise<void> {
  return invoke("minio_set_versioning", { handleId, bucket, on });
}

export function minioAddRule(handleId: string, bucket: string, rule: NewRule): Promise<void> {
  return invoke("minio_add_rule", { handleId, bucket, ...rule });
}

export function minioRemoveRule(handleId: string, bucket: string, id: string): Promise<void> {
  return invoke("minio_remove_rule", { handleId, bucket, id });
}

export function minioSetBucketTags(
  handleId: string,
  bucket: string,
  tags: Record<string, string>,
): Promise<void> {
  return invoke("minio_set_bucket_tags", { handleId, bucket, tags });
}

export function minioSetQuota(
  handleId: string,
  bucket: string,
  limit: number | null,
): Promise<void> {
  return invoke("minio_set_quota", { handleId, bucket, limit });
}

/** Clear one unfinished upload, or all of them. Resolves to how many. */
export function minioClearUploads(handleId: string, bucket: string, id?: string): Promise<number> {
  return invoke("minio_clear_uploads", { handleId, bucket, id: id ?? null });
}

// -- Transfers --------------------------------------------------------------

/** The files behind chosen or dropped paths; folders are walked. */
export function minioLocalFiles(paths: string[]): Promise<LocalFile[]> {
  return invoke("minio_local_files", { paths });
}

export function minioUpload(
  handleId: string,
  bucket: string,
  folder: string,
  files: LocalFile[],
): Promise<void> {
  return invoke("minio_upload", { handleId, bucket, folder, files });
}

export function minioDownload(
  handleId: string,
  bucket: string,
  objects: { key: string; size: number }[],
  to: Destination,
): Promise<void> {
  return invoke("minio_download", { handleId, bucket, objects, to });
}

/** Resolves when a newer watcher takes over or the workspace closes. */
export function minioTransfersWatch(
  handleId: string,
  onChange: (list: Transfer[]) => void,
): Promise<void> {
  return invoke("minio_transfers_watch", { handleId, onChange: channel(onChange) });
}

export function minioTransferPause(handleId: string, id: string): Promise<void> {
  return invoke("minio_transfer_pause", { handleId, id });
}
export function minioTransferResume(handleId: string, id: string): Promise<void> {
  return invoke("minio_transfer_resume", { handleId, id });
}
export function minioTransferCancel(handleId: string, id: string): Promise<void> {
  return invoke("minio_transfer_cancel", { handleId, id });
}
export function minioTransfersClear(handleId: string): Promise<void> {
  return invoke("minio_transfers_clear", { handleId });
}
/** Cancel every transfer of a workspace that is closing. */
export function minioTransfersStop(handleId: string): Promise<void> {
  return invoke("minio_transfers_stop", { handleId });
}
