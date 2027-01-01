// The demo's saved-connection registry: three fixed connections, one per engine
// the demo runs. Opening one hands back the same `OpenResult` shape the Rust
// `connection_open` command does, with a fixed handle id per engine.

import type { OpenResult, SavedConnection } from "../../features/connections/api";
import { consulOpenResult, resetConsul } from "./consul";
import { elasticOpenResult, resetElastic } from "./elasticsearch";
import { minioOpenResult, r2OpenResult, resetMinio, s3OpenResult } from "./minio";
import { mongoOpenResult, resetMongo } from "./mongo";
import { openMysql, resetMysql } from "./mysql";
import { redisOpenResult, resetRedis } from "./redis";
import { closeScratch, openScratch, openSqlite, resetSqlite, sqliteVersion } from "./sqlite";
import { resetSubset } from "./subset";
import { CONN_ID, desktopOnly, fail, HANDLE, type HandlerTable } from "./types";

const CREATED = Date.UTC(2026, 0, 12);

export const DEMO_CONNECTIONS: SavedConnection[] = [
  {
    id: CONN_ID.sqlite,
    name: "ByteShop",
    engine: "sqlite",
    params: { engine: "sqlite", path: "~/demo/byteshop.db" },
    env: "dev",
    project: "ByteShop",
    createdAt: CREATED,
  },
  {
    id: CONN_ID.mysql,
    name: "Billing",
    engine: "mysql",
    params: {
      engine: "mysql",
      host: "billing.byteshop.local",
      port: 3306,
      database: "billing",
      user: "app",
      tlsMode: "prefer",
    },
    env: "production",
    project: "ByteShop",
    createdAt: CREATED,
  },
  {
    id: CONN_ID.redis,
    name: "Cache",
    engine: "redis",
    params: {
      engine: "redis",
      host: "cache.byteshop.local",
      port: 6379,
      dbIndex: 0,
      tlsMode: "disable",
    },
    env: "staging",
    project: "ByteShop",
    createdAt: CREATED,
  },
  {
    id: CONN_ID.mongo,
    name: "Catalog",
    engine: "mongodb",
    params: {
      engine: "mongodb",
      host: "catalog.byteshop.local",
      port: 27017,
      database: "byteshop",
      tlsMode: "disable",
    },
    env: "production",
    project: "ByteShop",
    createdAt: CREATED,
  },
  {
    id: CONN_ID.consul,
    name: "Mesh",
    engine: "consul",
    params: {
      engine: "consul",
      protocol: "http",
      host: "consul.byteshop.local",
      port: 8500,
    },
    env: "staging",
    project: "ByteShop",
    createdAt: CREATED,
  },
  {
    id: CONN_ID.elasticsearch,
    name: "Search",
    engine: "elasticsearch",
    params: {
      engine: "elasticsearch",
      protocol: "https",
      host: "search.byteshop.local",
      port: 9200,
      auth: { mode: "apiKey" },
    },
    env: "staging",
    project: "ByteShop",
    createdAt: CREATED,
  },
  {
    id: CONN_ID.minio,
    name: "Files",
    engine: "minio",
    params: {
      engine: "minio",
      protocol: "https",
      host: "files.byteshop.local",
      port: 9000,
      accessKey: "byteshop",
      pathStyle: true,
    },
    env: "production",
    project: "ByteShop",
    createdAt: CREATED,
  },
  {
    id: CONN_ID.s3,
    name: "Assets",
    engine: "s3",
    params: {
      engine: "s3",
      region: "eu-central-1",
      auth: { mode: "profile", profile: "byteshop" },
    },
    env: "production",
    project: "ByteShop",
    createdAt: CREATED,
  },
  {
    id: CONN_ID.r2,
    name: "CDN",
    engine: "r2",
    params: {
      engine: "r2",
      accountId: "7d0c3e5a9b1f42c8a6e4d2b0f9c7a531",
      jurisdiction: "default",
      accessKey: "byteshop",
      publicAddresses: [
        { bucket: "byteshop-cdn", address: "cdn.byteshop.dev" },
        { bucket: "byteshop-uploads", address: "pub-5c1f0e9a7b3d4e21.r2.dev" },
      ],
    },
    env: "production",
    project: "ByteShop",
    createdAt: CREATED,
  },
];

/** Session read-only flags, keyed by handle id (the backend's "teeth"). */
const readOnly = new Map<string, boolean>();

export function isReadOnly(handleId: unknown): boolean {
  return typeof handleId === "string" && readOnly.get(handleId) === true;
}

async function open(id: string | undefined, wantReadOnly: boolean): Promise<OpenResult> {
  switch (id) {
    case CONN_ID.sqlite: {
      const d = await openSqlite();
      readOnly.set(HANDLE.sqlite, wantReadOnly);
      const tableCount = d.exec(
        "select count(*) from sqlite_master where type = 'table' and name not like 'sqlite_%'",
      )[0]?.values[0]?.[0];
      return {
        handleId: HANDLE.sqlite,
        engineInfo: { engine: "sqlite", serverVersion: sqliteVersion() },
        kind: "sql",
        schemas: [
          {
            name: "main",
            tableCount: typeof tableCount === "number" ? tableCount : null,
            isSystem: false,
          },
        ],
        readOnly: wantReadOnly,
      };
    }
    case CONN_ID.mysql:
      readOnly.set(HANDLE.mysql, wantReadOnly);
      return openMysql(wantReadOnly);
    case CONN_ID.redis:
      readOnly.set(HANDLE.redis, wantReadOnly);
      return redisOpenResult(wantReadOnly);
    case CONN_ID.mongo:
      readOnly.set(HANDLE.mongo, wantReadOnly);
      return mongoOpenResult(wantReadOnly);
    case CONN_ID.consul:
      readOnly.set(HANDLE.consul, wantReadOnly);
      return consulOpenResult(wantReadOnly);
    case CONN_ID.elasticsearch:
      readOnly.set(HANDLE.elasticsearch, wantReadOnly);
      return elasticOpenResult(wantReadOnly);
    case CONN_ID.minio:
      readOnly.set(HANDLE.minio, wantReadOnly);
      return minioOpenResult(wantReadOnly);
    case CONN_ID.s3:
      readOnly.set(HANDLE.s3, wantReadOnly);
      return s3OpenResult(wantReadOnly);
    case CONN_ID.r2:
      readOnly.set(HANDLE.r2, wantReadOnly);
      return r2OpenResult(wantReadOnly);
    default:
      return desktopOnly("Opening your own databases");
  }
}

/** `:memory:`, the scratch database a data file (CSV) is loaded into. */
async function openMemory(wantReadOnly: boolean): Promise<OpenResult> {
  const { handleId, version } = await openScratch();
  readOnly.set(handleId, wantReadOnly);
  return {
    handleId,
    engineInfo: { engine: "sqlite", serverVersion: version },
    kind: "sql",
    schemas: [{ name: "main", tableCount: 0, isSystem: false }],
    readOnly: wantReadOnly,
  };
}

/** Put every backend back to its fixture state (menu bar "Reset demo"). */
export function resetBackends(): void {
  resetSqlite();
  resetMysql();
  resetSubset();
  resetRedis();
  resetMongo();
  resetConsul();
  resetMinio();
  resetElastic();
  readOnly.clear();
}

export const connectionHandlers: HandlerTable = {
  connection_list: () => DEMO_CONNECTIONS,
  connection_list_unsupported: () => [],
  connection_open: (a) =>
    !a.id && a.params?.engine === "sqlite" && a.params.path === ":memory:"
      ? openMemory(a.readOnly === true)
      : open(a.id, a.readOnly === true),
  connection_close: (a) => {
    readOnly.delete(a.handleId);
    closeScratch(String(a.handleId));
  },
  connection_set_read_only: (a) => {
    if (!readOnly.has(a.handleId)) fail("notFound", "Connection is not open.");
    readOnly.set(a.handleId, a.readOnly === true);
  },
  connection_test: () => desktopOnly("Connecting to your own databases"),
  connection_save: () => desktopOnly("Saving connections"),
  connection_duplicate: () => desktopOnly("Saving connections"),
  connection_delete: () => desktopOnly("Deleting connections"),
  connection_bundle_export: () => desktopOnly("Exporting connections"),
  connection_bundle_import: () => desktopOnly("Importing connections"),
  connection_bundle_inspect: () => desktopOnly("Importing connections"),
};
