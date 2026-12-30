// In-memory MinIO backend for the /v2 demo.
//
// Serves the `minio_*` commands from `src/features/browse/minio/api.ts` over
// five small MinIO buckets and four Amazon S3 ones and three Cloudflare R2 ones; bucket names are
// unique across them, so only a listing asks which connection it is for. It follows S3's own rules where the workspace leans on
// them: a listing folds keys at the next slash and matches the start of a name,
// a delete in a versioned bucket adds a marker, a paused bucket replaces its
// `null` version, and only removing a version frees space.
//
// A read-only session is refused by the router, like every other demo backend.
// Every answer is a fresh object: React drops an update with the same reference.

import type {
  Bucket,
  BucketFlags,
  BucketSettings,
  BucketStat,
  Deleted,
  FindQuery,
  FolderPage,
  Found,
  LifecycleRule,
  LocalFile,
  ObjectHead,
  ObjectVersion,
  RuleKind,
  S3Object,
  ServerUsage,
  Summary,
  SummaryProgress,
  TextPreview,
  Transfer,
  UnfinishedUpload,
} from "../../features/browse/minio/api";
import { groupOf, partCount, PART } from "../../features/browse/minio/objects";
import type { OpenResult } from "../../features/connections/api";
import { HANDLE, fail, type HandlerTable, type InvokeArgs } from "./types";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const KB = 1024;
const MB = 1024 * KB;
const PREVIEW = 256 * KB;

interface Stored extends ObjectVersion {
  type: string;
  body: string | null;
  metadata: Record<string, string>;
  tags: Record<string, string>;
  etag: string;
  storageClass: string;
}

interface Store {
  /** The connection it belongs to. */
  handle: string;
  info: Bucket;
  /** Newest first, per key. */
  keys: Map<string, Stored[]>;
  rules: LifecycleRule[];
  tags: Record<string, string>;
  limit: number | null;
  uploads: UnfinishedUpload[];
}

const TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  webp: "image/webp",
  svg: "image/svg+xml",
  txt: "text/plain",
  log: "text/plain",
  json: "application/json",
  csv: "text/csv",
  pdf: "application/pdf",
  gz: "application/gzip",
};
const typeOf = (key: string) =>
  TYPES[key.split(".").pop()?.toLowerCase() ?? ""] ?? "application/octet-stream";

let serial = 0;
/** Ids that look like the real thing and are the same on every load. */
function hex(length: number): string {
  let x = Math.imul(++serial, 2654435761) >>> 0;
  let s = "";
  while (s.length < length) {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0;
    s += ((x >>> 16) & 15).toString(16);
  }
  return s;
}

function version(key: string, size: number, at: number, extra: Partial<Stored> = {}): Stored {
  return {
    key,
    id: "null",
    size,
    modified: at,
    latest: true,
    marker: false,
    restore: null,
    type: typeOf(key),
    body: null,
    metadata: {},
    tags: {},
    etag: hex(32),
    storageClass: "STANDARD",
    ...extra,
  };
}

const text = (body: string, extra: Partial<Stored> = {}): Partial<Stored> => ({ body, ...extra });

function bucket(name: string, ageDays: number, extra: Partial<Bucket> = {}): Store {
  return {
    handle: HANDLE.minio,
    info: {
      name,
      created: Date.now() - ageDays * DAY,
      access: "private",
      listable: false,
      versioning: "off",
      lock: null,
      place: null,
      publicAddress: null,
      open: false,
      block: null,
      openBehindBlock: false,
      problem: null,
      ...extra,
    },
    keys: new Map(),
    rules: [],
    tags: {},
    limit: null,
    uploads: [],
  };
}

const rule = (
  kind: RuleKind,
  days: number,
  prefix: string,
  moveTo: string | null = null,
): LifecycleRule => ({
  id: "rule-" + hex(8),
  prefix,
  enabled: true,
  expireDays: kind === "objects" ? days : null,
  noncurrentDays: kind === "versions" ? days : null,
  abortDays: kind === "uploads" ? days : null,
  moveTo: kind === "class" ? moveTo : null,
  moveDays: kind === "class" ? days : null,
  other: false,
});

let buckets = new Map<string, Store>();
let transfers: Transfer[] = [];
/** One per open connection, by handle. */
let watchers: Record<string, (list: Transfer[]) => void> = {};
let ticking: ReturnType<typeof setInterval> | undefined;

function seed(): Map<string, Store> {
  serial = 0;
  const now = Date.now();
  const add = (b: Store, key: string, size: number, hours: number, extra?: Partial<Stored>) =>
    b.keys.set(key, [
      version(key, extra?.body ? Math.max(size, extra.body.length) : size, now - hours * HOUR, {
        ...(b.info.versioning === "on" ? { id: hex(8) + "-" + hex(4) } : {}),
        ...extra,
      }),
    ]);

  const media = bucket("byteshop-media", 420, { access: "public-read" });
  media.tags = { team: "storefront" };
  add(
    media,
    "robots.txt",
    0,
    2100,
    text("User-agent: *\nAllow: /products/\nDisallow: /brand/internal/\n"),
  );
  add(media, "brand/logo.svg", 312, 5200);
  add(media, "brand/favicon.ico", 15 * KB, 5200);
  add(media, "banners/summer-sale.png", 1.2 * MB, 310, {
    metadata: { "cache-control": "public, max-age=86400", "uploaded-by": "cms" },
    tags: { campaign: "summer-26" },
  });
  add(media, "banners/hero.mp4", 18.4 * MB, 310, { type: "video/mp4" });
  for (const [i, kb] of [284, 301, 96, 742, 255, 268].entries()) {
    const id = "p-" + (1001 + i);
    add(media, "products/" + id + "-front.jpg", kb * KB, 52 - i * 8);
    add(media, "products/thumbs/" + id + "-200.webp", 9 * KB, 52 - i * 8);
  }

  const backups = bucket("byteshop-backups", 400, {
    versioning: "on",
    lock: { mode: "governance", days: 30 },
  });
  backups.tags = { team: "platform", tier: "critical" };
  backups.rules = [rule("versions", 30, "")];
  const manifest = (day: string, mb: number) =>
    JSON.stringify(
      {
        database: "byteshop_prod",
        engine: "postgres 16.4",
        file: "postgres/2026-09-" + day + "/byteshop_prod.sql.gz",
        bytes: mb * MB,
        tables: 41,
      },
      null,
      2,
    );
  const latest = [manifest("10", 431), manifest("09", 428), manifest("08", 425)];
  backups.keys.set(
    "postgres/latest.json",
    latest.map((body, i) =>
      version("postgres/latest.json", body.length, now - (9 + 24 * i) * HOUR, {
        id: hex(8) + "-" + hex(4),
        latest: i === 0,
        body,
      }),
    ),
  );
  add(backups, "postgres/2026-09-10/byteshop_prod.sql.gz", 431 * MB, 9);
  add(backups, "postgres/2026-09-09/byteshop_prod.sql.gz", 428 * MB, 33);
  add(backups, "postgres/2026-09-08/byteshop_prod.sql.gz", 425 * MB, 57);
  add(backups, "redis/dump-2026-09-10.rdb", 86 * MB, 8);
  add(backups, "redis/dump-2026-09-09.rdb", 84 * MB, 32);
  const lost = "postgres/2026-09-07/byteshop_prod.sql.gz";
  backups.keys.set(lost, [
    version(lost, 0, now - 50 * HOUR, { id: hex(8) + "-" + hex(4), marker: true }),
    version(lost, 422 * MB, now - 81 * HOUR, { id: hex(8) + "-" + hex(4), latest: false }),
  ]);

  const exports = bucket("byteshop-exports", 180);
  exports.rules = [rule("objects", 7, "orders/")];
  const csv =
    "id,user_id,status,total,created_at\n" +
    Array.from(
      { length: 40 },
      (_, i) =>
        [
          1042 + i,
          (i * 13) % 97,
          ["delivered", "shipped", "pending", "cancelled"][i % 4],
          ((i * 37.7) % 420).toFixed(2),
          "2026-09-10T08:14:02Z",
        ].join(",") + "\n",
    ).join("");
  add(exports, "orders/2026-09/orders-2026-09-10.csv", 2.3 * MB, 14, text(csv));
  add(exports, "orders/2026-09/orders-2026-09-10.parquet", 3.1 * MB, 14);
  add(exports, "orders/2026-09/orders-2026-09-09.csv", 2.2 * MB, 38, text(csv));
  add(
    exports,
    "reports/monthly-revenue.json",
    0,
    200,
    text(
      JSON.stringify(
        { month: "2026-08", currency: "EUR", orders: 4812, revenue: 318420.55 },
        null,
        2,
      ),
    ),
  );
  add(exports, "reports/monthly-revenue.pdf", 412 * KB, 200);
  add(exports, "invoices/INV-1042.pdf", 88 * KB, 26);

  const logs = bucket("byteshop-logs", 300);
  logs.limit = 1.5 * KB * MB;
  logs.rules = [rule("objects", 30, "")];
  logs.tags = { team: "platform" };
  add(
    logs,
    "nginx/access.log",
    14 * MB,
    1,
    text(
      Array.from(
        { length: 60 },
        (_, i) =>
          "10.0.4." +
          (i % 40) +
          ' - - [10/Sep/2026:11:58:02] "GET /api/products?page=' +
          i +
          '" 200',
      ).join("\n") + "\n",
    ),
  );
  for (const [i, day] of ["10", "09", "08"].entries()) {
    add(logs, "app/2026/09/" + day + "/api-00.jsonl.gz", (212 + i * 4) * MB, 12 + 24 * i);
    add(logs, "app/2026/09/" + day + "/api-01.jsonl.gz", (198 + i * 4) * MB, 6 + 24 * i);
    add(logs, "app/2026/09/" + day + "/worker-00.jsonl.gz", (74 + i * 3) * MB, 11 + 24 * i);
  }

  const tmp = bucket("tmp-uploads", 20);
  tmp.uploads = [
    {
      key: "imports/customers-full.csv",
      id: hex(16),
      started: now - 6 * DAY,
      parts: 61,
      size: 976 * MB,
    },
    { key: "video/launch-raw.mov", id: hex(16), started: now - 3 * DAY, parts: 28, size: 448 * MB },
  ];

  const r2 = (name: string, ageDays: number, place: string, publicAddress: string | null) => ({
    ...bucket(name, ageDays, {
      place,
      publicAddress,
      access: publicAddress ? "public-read" : "private",
    }),
    handle: HANDLE.r2,
  });
  const cdn = r2("byteshop-cdn", 240, "WEUR", "cdn.byteshop.dev");
  add(cdn, "brand/logo.svg", 312, 5200);
  add(cdn, "banners/hero.mp4", 18.4 * MB, 310, { type: "video/mp4" });
  for (const [i, kb] of [284, 301, 96, 742, 255, 268].entries()) {
    add(cdn, "products/p-" + (1001 + i) + "-front.jpg", kb * KB, 52 - i * 8, {
      metadata: { "cache-control": "public, max-age=86400" },
    });
  }
  const avatars = r2("byteshop-uploads", 120, "ENAM", "pub-5c1f0e9a7b3d4e21.r2.dev");
  avatars.rules = [rule("objects", 3, "tmp/"), rule("uploads", 7, "")];
  avatars.uploads = [
    {
      key: "avatars/import-batch.zip",
      id: hex(16),
      started: now - 30 * HOUR,
      parts: 9,
      size: 144 * MB,
    },
  ];
  add(avatars, "avatars/u-17.webp", 44 * KB, 30);
  add(avatars, "avatars/u-22.webp", 39 * KB, 52);
  add(avatars, "returns/RMA-2041-photo.jpg", 1.8 * MB, 70);
  add(avatars, "tmp/resize-9f2c.bin", 6 * MB, 2);
  const offsite = r2("byteshop-offsite", 90, "EEUR", null);
  offsite.rules = [rule("class", 30, "", "STANDARD_IA"), rule("objects", 14, "redis/")];
  const cold = { storageClass: "STANDARD_IA" };
  add(offsite, "postgres/2026-09-10/byteshop_prod.sql.gz", 431 * MB, 9);
  add(offsite, "postgres/2026-09-09/byteshop_prod.sql.gz", 428 * MB, 33);
  add(offsite, "postgres/2026-08-10/byteshop_prod.sql.gz", 402 * MB, 24 * 31, cold);
  add(offsite, "postgres/2026-07-10/byteshop_prod.sql.gz", 388 * MB, 24 * 62, cold);
  add(offsite, "redis/dump-2026-09-10.rdb", 86 * MB, 8);

  const s3 = (name: string, ageDays: number, place: string, extra: Partial<Bucket> = {}) => ({
    ...bucket(name, ageDays, { place, block: "on", ...extra }),
    handle: HANDLE.s3,
  });
  const assets = s3("byteshop-assets-prod", 610, "eu-central-1", { versioning: "on" });
  assets.tags = { team: "storefront", env: "prod" };
  assets.rules = [rule("class", 90, "products/", "STANDARD_IA"), rule("versions", 60, "")];
  add(assets, "brand/logo.svg", 312, 5200);
  add(assets, "banners/hero.mp4", 18.4 * MB, 310, { type: "video/mp4", ...cold });
  for (const [i, kb] of [284, 301, 96, 742, 255, 268].entries()) {
    add(assets, "products/p-" + (1001 + i) + "-front.jpg", kb * KB, 52 - i * 8, {
      ...(i % 4 === 1 ? cold : {}),
      tags: { range: "autumn" },
    });
  }
  const site = s3("byteshop-static-site", 300, "us-east-1", {
    access: "public-read",
    block: "off",
  });
  add(site, "index.html", 4 * KB, 40, {
    type: "text/html",
    ...text("<!doctype html>\n<title>ByteShop</title>\n<h1>ByteShop</h1>\n"),
  });
  add(site, "assets/logo.svg", 312, 400);
  add(site, "assets/app.js", 212 * KB, 40);
  const archive = s3("byteshop-archive", 900, "eu-west-1", {
    versioning: "on",
    lock: { mode: "compliance", days: 365 },
  });
  archive.rules = [rule("class", 180, "postgres/", "DEEP_ARCHIVE")];
  const dump = (month: string, mb: number, days: number, extra: Partial<Stored>) =>
    add(archive, `postgres/${month}/byteshop_prod-${month}-01.sql.gz`, mb * MB, 24 * days, extra);
  dump("2026-09", 418, 10, { storageClass: "GLACIER_IR" });
  dump("2026-06", 402, 100, { storageClass: "GLACIER" });
  dump("2026-03", 391, 190, { storageClass: "DEEP_ARCHIVE" });
  dump("2025-12", 377, 280, {
    storageClass: "DEEP_ARCHIVE",
    restore: { ongoing: false, until: now + 3 * DAY },
  });
  dump("2025-09", 360, 370, {
    storageClass: "DEEP_ARCHIVE",
    restore: { ongoing: true, until: null },
  });
  add(
    archive,
    "README.txt",
    0,
    24 * 400,
    text("Cold backups. Monthly dumps move to Deep Archive after 180 days.\n"),
  );
  const lake = s3("byteshop-data-lake", 200, "eu-central-1");
  lake.rules = [rule("uploads", 7, "")];
  lake.uploads = [
    {
      key: "orders/dt=2026-09-10/part-0003.parquet",
      id: hex(16),
      started: now - 2 * DAY,
      parts: 12,
      size: 192 * MB,
    },
  ];
  for (const [i, day] of ["10", "09", "08"].entries()) {
    for (const n of [0, 1, 2]) {
      add(lake, `orders/dt=2026-09-${day}/part-000${n}.parquet`, (118 + n * 9) * MB, 6 + 24 * i, {
        storageClass: "INTELLIGENT_TIERING",
      });
    }
  }

  return new Map(
    [backups, exports, logs, media, tmp, assets, site, archive, lake, cdn, offsite, avatars].map(
      (b) => [b.info.name, b] as const,
    ),
  );
}

export function resetMinio(): void {
  buckets = seed();
  transfers = [];
  clearInterval(ticking);
  ticking = undefined;
  tell();
}
buckets = seed();

export function minioOpenResult(wantReadOnly: boolean): OpenResult {
  return {
    handleId: HANDLE.minio,
    engineInfo: { engine: "minio", serverVersion: "MinIO 2026-08-04" },
    kind: "minio",
    schemas: [],
    store: {
      name: "MinIO",
      shortName: "MinIO",
      versioning: true,
      lock: true,
      tags: true,
      bucketTags: true,
      quota: true,
      access: "policy",
      classes: ["STANDARD"],
      archived: [],
      minimumStorage: false,
      homePlace: null,
      globalNames: false,
      paidRequests: false,
      places: [],
      abortRule: false,
      scansUsage: true,
      pathStyle: true,
      dashboard: null,
    },
    readOnly: wantReadOnly,
  };
}

export function s3OpenResult(wantReadOnly: boolean): OpenResult {
  return {
    handleId: HANDLE.s3,
    engineInfo: { engine: "s3", serverVersion: "S3 API" },
    kind: "minio",
    schemas: [],
    store: {
      name: "Amazon S3",
      shortName: "S3",
      versioning: true,
      lock: true,
      tags: true,
      bucketTags: true,
      quota: false,
      access: "guarded",
      classes: [
        "STANDARD",
        "INTELLIGENT_TIERING",
        "STANDARD_IA",
        "GLACIER_IR",
        "GLACIER",
        "DEEP_ARCHIVE",
      ],
      archived: ["GLACIER", "DEEP_ARCHIVE"],
      minimumStorage: true,
      places: [
        "us-east-1",
        "us-west-2",
        "eu-west-1",
        "eu-central-1",
        "ap-south-1",
        "ap-southeast-1",
      ],
      homePlace: "eu-central-1",
      globalNames: true,
      abortRule: true,
      scansUsage: false,
      paidRequests: true,
      pathStyle: false,
      dashboard: null,
    },
    readOnly: wantReadOnly,
  };
}

export function r2OpenResult(wantReadOnly: boolean): OpenResult {
  return {
    handleId: HANDLE.r2,
    engineInfo: { engine: "r2", serverVersion: "S3 API" },
    kind: "minio",
    schemas: [],
    store: {
      name: "Cloudflare R2",
      shortName: "R2",
      versioning: false,
      lock: false,
      tags: false,
      bucketTags: false,
      quota: false,
      access: "external",
      classes: ["STANDARD", "STANDARD_IA"],
      archived: [],
      minimumStorage: false,
      homePlace: null,
      globalNames: false,
      paidRequests: false,
      places: ["WNAM", "ENAM", "WEUR", "EEUR", "APAC", "OC"],
      abortRule: true,
      scansUsage: false,
      pathStyle: true,
      dashboard: "https://dash.cloudflare.com/7d0c3e5a9b1f42c8a6e4d2b0f9c7a531/r2/default/buckets/",
    },
    readOnly: wantReadOnly,
  };
}

// ---------------------------------------------------------------- store rules

const of = (name: unknown): Store =>
  buckets.get(String(name)) ?? fail("notFound", "Not found: This bucket no longer exists.");
/** Where a share link to a bucket's object starts. */
function linkBase({ handle, info: { name, place } }: Store): string {
  if (handle === HANDLE.s3) return `https://${name}.s3.${place}.amazonaws.com/`;
  return handle === HANDLE.r2
    ? `https://7d0c3e5a9b1f42c8a6e4d2b0f9c7a531.r2.cloudflarestorage.com/${name}/`
    : `https://files.byteshop.local:9000/${name}/`;
}

/** What a bucket is set to, as the screens read it: a public policy does not
 *  count while Block public access holds it back. */
function flagsOf({ info }: Store): BucketFlags {
  const { access, listable, versioning, lock, place, publicAddress, block } = info;
  const isPublic = access === "public-read";
  const held = block === "on";
  return {
    access: isPublic && held ? "private" : access,
    listable,
    versioning,
    lock,
    place,
    publicAddress,
    block,
    open: isPublic && !held,
    openBehindBlock: isPublic && held,
    problem: null,
  };
}

/** One connection's buckets, by name. */
const mine = (handleId: unknown): Store[] =>
  [...buckets.values()]
    .filter((b) => b.handle === (handleId ?? HANDLE.minio))
    .sort((x, y) => x.info.name.localeCompare(y.info.name));
const gone = (): never => fail("notFound", "Not found: This object no longer exists.");
const isFolder = (v: Stored) => v.key.endsWith("/") && v.size === 0;

/** The object a plain read sees, or undefined when it is deleted. */
function current(b: Store, key: string): Stored | undefined {
  const top = b.keys.get(key)?.[0];
  return top && !top.marker ? top : undefined;
}

/** Put a version on top. Off and paused both write the `null` version, which
 *  replaces the one already there. */
function push(b: Store, v: Stored): void {
  const on = b.info.versioning === "on";
  const id = on ? hex(8) + "-" + hex(4) : "null";
  const under =
    b.info.versioning === "off"
      ? []
      : (b.keys.get(v.key) ?? []).filter((x) => on || x.id !== "null");
  b.keys.set(v.key, [{ ...v, id, latest: true }, ...under.map((x) => ({ ...x, latest: false }))]);
}

function drop(b: Store, key: string): void {
  if (!b.keys.has(key)) return;
  if (b.info.versioning === "off") b.keys.delete(key);
  else push(b, version(key, 0, Date.now(), { marker: true }));
}

function removeVersion(b: Store, key: string, id: string): void {
  const all = b.keys.get(key) ?? gone();
  const v = all.find((x) => x.id === id) ?? gone();
  if (!v.marker && lockedUntil(b, v) > Date.now()) {
    fail("unsupported", "This access key is not allowed to delete this.");
  }
  const left = all.filter((x) => x !== v).map((x, i) => ({ ...x, latest: i === 0 }));
  if (left.length) b.keys.set(key, left);
  else b.keys.delete(key);
}

const lockedUntil = (b: Store, v: Stored) =>
  b.info.lock?.days ? v.modified + b.info.lock.days * DAY : 0;

const entry = (v: Stored, deleted: boolean, versions: number, size = v.size): S3Object => ({
  key: v.key,
  size,
  modified: v.modified,
  etag: v.etag,
  storageClass: v.storageClass,
  restore: v.restore,
  deleted,
  versions,
});

function list(a: InvokeArgs): FolderPage {
  const b = of(a.bucket);
  const folder = String(a.folder);
  const start = folder + String(a.startsWith ?? "");
  const folders = new Set<string>();
  const objects: S3Object[] = [];
  for (const key of [...b.keys.keys()].sort()) {
    if (!key.startsWith(start) || key === folder) continue;
    const all = b.keys.get(key)!;
    const top = all[0]!;
    if (top.marker && !a.withDeleted) continue;
    const slash = key.indexOf("/", folder.length);
    if (slash >= 0) folders.add(key.slice(0, slash + 1));
    else {
      const size = top.marker ? (all.find((v) => !v.marker)?.size ?? 0) : top.size;
      objects.push(entry(top, top.marker, a.withDeleted ? all.length : 0, size));
    }
  }
  return { folders: [...folders], objects, next: null };
}

/** What is in a bucket now: the assistant's sample. */
export const minioObjects = (name: string): { key: string; size: number }[] => {
  const b = of(name);
  return [...b.keys.keys()]
    .flatMap((k) => current(b, k) ?? [])
    .filter((v) => !isFolder(v))
    .map(({ key, size }) => ({ key, size }));
};

function summarize(b: Store, prefix: string): Summary {
  const live = [...b.keys.keys()]
    .filter((k) => k.startsWith(prefix))
    .flatMap((k) => current(b, k) ?? [])
    .filter((v) => !isFolder(v));
  const groups = new Map<string, { size: number; count: number }>();
  for (const v of live) {
    const g = groups.get(groupOf(v.key)) ?? { size: 0, count: 0 };
    groups.set(groupOf(v.key), { size: g.size + v.size, count: g.count + 1 });
  }
  return {
    count: live.length,
    size: live.reduce((n, v) => n + v.size, 0),
    newest: Math.max(0, ...live.map((v) => v.modified)),
    groups: [...groups]
      .map(([group, g]) => ({ group: group as Summary["groups"][number]["group"], ...g }))
      .sort((x, y) => y.size - x.size),
  };
}

function stat(b: Store): BucketStat {
  const s = summarize(b, "");
  const all = [...b.keys.values()].flat();
  const data = all.filter((v) => !v.marker);
  const until = Math.max(0, ...data.map((v) => lockedUntil(b, v)));
  return {
    objects: s.count,
    size: s.size,
    hidden: data.filter((v) => !v.latest).reduce((n, v) => n + v.size, 0),
    versions: b.info.versioning === "off" ? 0 : data.length,
    markers: all.length - data.length,
    uploads: b.uploads.map((u) => ({ ...u })),
    lockedUntil: until > Date.now() ? until : null,
    done: true,
  };
}

const deleted = (count: number): Deleted => ({ count, failed: 0, firstFailure: null });
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

function send<T>(channel: unknown, message: T): void {
  (channel as { onmessage?: (m: T) => void } | undefined)?.onmessage?.(message);
}

// ---------------------------------------------------------------- transfers

function tell(): void {
  for (const [handle, watch] of Object.entries(watchers)) {
    watch(transfers.filter((x) => handleOf(x) === handle).map((x) => ({ ...x })));
  }
}
const handleOf = (x: Transfer) => buckets.get(x.bucket)?.handle ?? HANDLE.minio;

/** Move every active transfer along, a few a second, as the real one reports. */
function tick(): void {
  let active = false;
  for (const x of transfers) {
    if (x.state !== "active") continue;
    x.done = Math.min(x.size, x.done + Math.max(x.rate / 4, x.size / 60));
    x.partsDone = x.parts > 1 ? Math.floor(x.done / PART) : 0;
    if (x.done < x.size) active = true;
    else {
      x.state = "done";
      const b = buckets.get(x.bucket);
      if (x.dir === "up" && b) push(b, version(x.key, x.size, Date.now()));
    }
  }
  tell();
  if (!active) {
    clearInterval(ticking);
    ticking = undefined;
  }
}

function begin(list: Pick<Transfer, "dir" | "bucket" | "key" | "path" | "size">[]): void {
  const added = list.map(
    (x): Transfer => ({
      ...x,
      id: hex(12),
      done: 0,
      state: "active",
      parts: x.dir === "up" ? partCount(x.size) : 1,
      partsDone: 0,
      rate: 6 * MB,
      error: null,
      denied: false,
    }),
  );
  transfers = [...added, ...transfers];
  tell();
  ticking ??= setInterval(tick, 250);
}

function setTransfer(id: unknown, state: Transfer["state"]): void {
  const x = transfers.find((t) => t.id === id);
  if (x) x.state = state;
  tell();
  if (state === "active") ticking ??= setInterval(tick, 250);
}

// ---------------------------------------------------------------- commands

export const minioHandlers: HandlerTable = {
  minio_stop: () => undefined,
  minio_list_buckets: (a) => mine(a.handleId).map((b) => ({ ...b.info, ...flagsOf(b) })),
  minio_bucket_names: (a) => mine(a.handleId).map((b) => b.info.name),
  minio_server_usage: (a): ServerUsage | null =>
    a.handleId === HANDLE.r2 || a.handleId === HANDLE.s3
      ? null
      : {
          drives: 4,
          capacity: 40 * KB * MB,
          used: 11 * KB * MB,
          buckets: Object.fromEntries(
            mine(a.handleId).map((b) => {
              const s = stat(b);
              return [b.info.name, { size: s.size + s.hidden, objects: s.objects }];
            }),
          ),
        },
  minio_list: (a) => list(a),
  minio_head: (a): ObjectHead => {
    const b = of(a.bucket);
    const v = a.version
      ? (b.keys.get(a.key)?.find((x) => x.id === a.version) ?? gone())
      : (current(b, a.key) ?? gone());
    const until = lockedUntil(b, v);
    return {
      key: v.key,
      size: v.size,
      modified: v.modified,
      etag: v.etag,
      contentType: v.type,
      storageClass: v.storageClass,
      metadata: { ...v.metadata },
      tags: { ...v.tags },
      tagsKnown: true,
      lockMode: until ? (b.info.lock?.mode ?? null) : null,
      lockUntil: until || null,
      legalHold: false,
      versionId: v.id,
      restore: v.restore,
    };
  },
  minio_versions: (a): ObjectVersion[] =>
    (of(a.bucket).keys.get(a.key) ?? []).map(
      ({ key, id, size, modified, latest, marker, storageClass, restore }) => ({
        key,
        id,
        size,
        modified,
        latest,
        marker,
        storageClass,
        restore,
      }),
    ),
  minio_existing: (a) => {
    const b = of(a.bucket);
    return (a.keys as string[]).filter((k) => current(b, k));
  },
  minio_read_text: (a): TextPreview => {
    const v = current(of(a.bucket), a.key) ?? gone();
    return {
      text: v.body ?? "",
      partial: v.size > Math.min(PREVIEW, (v.body ?? "").length),
      binary: v.body === null,
    };
  },
  minio_summary: async (a): Promise<Summary> => {
    const b = of(a.bucket);
    const folder = String(a.folder);
    await pause(60);
    const total = summarize(b, folder);
    const folders = list({ bucket: a.bucket, folder }).folders.map((prefix) => ({
      prefix,
      ...summarize(b, prefix),
    }));
    send<SummaryProgress>(a.onProgress, { total, folders, done: true });
    return total;
  },
  minio_bucket_stat: async (a) => {
    await pause(60);
    return stat(of(a.bucket));
  },
  minio_count_older: (a) => {
    const before = Date.now() - Number(a.days) * DAY;
    const b = of(a.bucket);
    return [...b.keys.keys()].filter(
      (k) => k.startsWith(String(a.prefix)) && (current(b, k)?.modified ?? before) < before,
    ).length;
  },
  minio_find: async (a): Promise<Found> => {
    await pause(150);
    const b = of(a.bucket);
    const q = a.query as FindQuery;
    const glob =
      q.name &&
      new RegExp(
        "^" +
          q.name
            .replace(/[.+^${}()|[\]\\]/g, "\\$&")
            .replace(/\*/g, ".*")
            .replace(/\?/g, ".") +
          "$",
      );
    const all = [...b.keys.keys()]
      .sort()
      .filter((k) => k.startsWith(String(a.prefix)))
      .flatMap((k) => current(b, k) ?? []);
    const hits = all.filter(
      (v) =>
        !isFolder(v) &&
        (q.larger === undefined || v.size > q.larger) &&
        (q.smaller === undefined || v.size < q.smaller) &&
        (q.before === undefined || v.modified < q.before) &&
        (q.after === undefined || v.modified > q.after) &&
        (!q.contains || v.key.toLowerCase().includes(q.contains.toLowerCase())) &&
        (!glob || glob.test(v.key.slice(v.key.lastIndexOf("/") + 1))),
    );
    if (q.sort === "size") hits.sort((x, y) => y.size - x.size);
    if (q.sort === "age") hits.sort((x, y) => y.modified - x.modified);
    return {
      objects: hits.slice(0, q.limit).map((v) => entry(v, false, 0)),
      count: hits.length,
      size: hits.reduce((n, v) => n + v.size, 0),
      scanned: all.length,
      stopped: false,
    };
  },
  minio_presign: (a) =>
    linkBase(of(a.bucket)) +
    String(a.key).split("/").map(encodeURIComponent).join("/") +
    "?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Expires=" +
    a.seconds +
    "&X-Amz-SignedHeaders=host&X-Amz-Signature=" +
    hex(64),
  minio_bucket_settings: (a): BucketSettings => {
    const b = of(a.bucket);
    const flags = flagsOf(b);
    const { access, publicAddress } = b.info;
    const policy = {
      Version: "2012-10-17",
      Statement: [
        {
          Effect: "Allow",
          Principal: { AWS: ["*"] },
          Action: ["s3:GetObject"],
          Resource: ["arn:aws:s3:::" + b.info.name + "/*"],
        },
      ],
    };
    return {
      flags,
      policy: {
        value: access === "public-read" && !publicAddress ? JSON.stringify(policy, null, 2) : null,
        error: null,
      },
      rules: { value: b.rules.map((r) => ({ ...r })), error: null },
      tags: { value: { ...b.tags }, error: null },
      quota:
        b.handle !== HANDLE.minio ? { kind: "unavailable" } : { kind: "known", limit: b.limit },
    };
  },

  minio_new_folder: (a) => push(of(a.bucket), version(a.folder, 0, Date.now())),
  minio_relocate: (a) => {
    const b = of(a.bucket);
    const from = current(b, a.from) ?? gone();
    if (current(b, a.to)) fail("invalid", "Invalid: an object named " + a.to + " already exists");
    push(b, { ...from, key: a.to, modified: Date.now() });
    if (!a.keep) drop(b, a.from);
  },
  minio_delete: (a) => {
    (a.keys as string[]).forEach((k) => drop(of(a.bucket), k));
    return deleted(a.keys.length);
  },
  minio_delete_folder: (a) => {
    const b = of(a.bucket);
    const under = [...b.keys.keys()].filter((k) => k.startsWith(a.folder) && current(b, k));
    under.forEach((k) => drop(b, k));
    return deleted(under.length);
  },
  minio_undelete: (a) => {
    const b = of(a.bucket);
    const left = (b.keys.get(a.key) ?? []).slice();
    while (left[0]?.marker) left.shift();
    if (!left.length) gone();
    b.keys.set(
      a.key,
      left.map((v, i) => ({ ...v, latest: i === 0 })),
    );
  },
  minio_make_current: (a) => {
    const b = of(a.bucket);
    const v = b.keys.get(a.key)?.find((x) => x.id === a.version) ?? gone();
    push(b, { ...v, modified: Date.now() });
  },
  minio_remove_version: (a) => removeVersion(of(a.bucket), a.key, a.version),
  minio_set_metadata: (a) => {
    const b = of(a.bucket);
    const v = current(b, a.key) ?? gone();
    push(b, { ...v, metadata: { ...a.metadata }, modified: Date.now() });
  },
  minio_set_class: (a) => {
    const b = of(a.bucket);
    const v = current(b, a.key) ?? gone();
    push(b, { ...v, storageClass: String(a.class), restore: null, modified: Date.now() });
  },
  minio_restore: (a) => {
    const v = current(of(a.bucket), a.key) ?? gone();
    v.restore = { ongoing: true, until: null };
  },
  minio_set_public_block: (a) => {
    of(a.bucket).info.block = a.on ? "on" : "off";
  },
  minio_set_tags: (a) => {
    const v = current(of(a.bucket), a.key) ?? gone();
    v.tags = { ...a.tags };
  },

  minio_create_bucket: (a) => {
    const name = String(a.name);
    if (buckets.has(name)) fail("invalid", "Invalid: a bucket with this name already exists");
    const b = bucket(name, 0, {
      versioning: a.versioning || a.lock ? "on" : "off",
      lock: a.lock ? { mode: "", days: 0 } : null,
      place: a.place ?? null,
      block: a.handleId === HANDLE.s3 ? "on" : null,
    });
    b.handle = a.handleId ?? HANDLE.minio;
    b.limit = a.limit ?? null;
    buckets = new Map([...buckets, [name, b] as const].sort(([x], [y]) => x.localeCompare(y)));
    return null;
  },
  minio_empty_bucket: (a) => {
    const b = of(a.bucket);
    if (stat(b).lockedUntil) {
      fail("invalid", "Invalid: object lock keeps every version in this bucket");
    }
    const n = [...b.keys.values()].flat().length;
    b.keys.clear();
    b.uploads = [];
    if (a.remove) buckets.delete(b.info.name);
    return deleted(n);
  },
  minio_set_public: (a) => {
    of(a.bucket).info.access = a.public ? "public-read" : "private";
  },
  minio_set_versioning: (a) => {
    of(a.bucket).info.versioning = a.on ? "on" : "paused";
  },
  minio_add_rule: (a) => {
    const b = of(a.bucket);
    b.rules = [
      ...b.rules,
      rule(a.kind as RuleKind, Number(a.days), String(a.prefix), a.class ?? null),
    ];
  },
  minio_remove_rule: (a) => {
    const b = of(a.bucket);
    b.rules = b.rules.filter((r) => r.id !== a.id);
  },
  minio_set_bucket_tags: (a) => {
    of(a.bucket).tags = { ...a.tags };
  },
  minio_set_quota: (a) => {
    of(a.bucket).limit = a.limit ?? null;
  },
  minio_clear_uploads: (a) => {
    const b = of(a.bucket);
    const before = b.uploads.length;
    b.uploads = a.id ? b.uploads.filter((u) => u.id !== a.id) : [];
    return before - b.uploads.length;
  },

  // The browser demo has no files to give, so nothing is ever picked.
  minio_local_files: (): LocalFile[] => [],
  minio_upload: (a) =>
    begin(
      (a.files as LocalFile[]).map((f) => ({
        dir: "up",
        bucket: a.bucket,
        key: a.folder + f.name,
        path: f.path,
        size: f.size,
      })),
    ),
  minio_download: (a) =>
    begin(
      (a.objects as { key: string; size: number }[]).map((o) => ({
        dir: "down",
        bucket: a.bucket,
        key: o.key,
        path: "~/Downloads/" + o.key.split("/").pop(),
        size: o.size,
      })),
    ),
  minio_transfers_watch: (a) => {
    watchers = { ...watchers, [a.handleId]: (list) => send(a.onChange, list) };
    tell();
    // Resolves only when the workspace closes, which the demo never waits for.
    return new Promise<void>(() => {});
  },
  minio_transfer_pause: (a) => setTransfer(a.id, "paused"),
  minio_transfer_resume: (a) => setTransfer(a.id, "active"),
  minio_transfer_cancel: (a) => setTransfer(a.id, "cancelled"),
  minio_transfers_clear: (a) => {
    transfers = transfers.filter(
      (x) => handleOf(x) !== a.handleId || (x.state !== "done" && x.state !== "cancelled"),
    );
    tell();
  },
  minio_transfers_stop: (a) => {
    transfers = transfers.filter((x) => handleOf(x) !== a.handleId);
    tell();
  },
};
