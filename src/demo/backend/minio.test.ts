import { beforeEach, describe, expect, it } from "vitest";

import type { Bucket, FolderPage, ObjectVersion } from "../../features/browse/minio/api";
import { minioHandlers, resetMinio } from "./minio";
import { route } from "./router";

const run = <T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> =>
  Promise.resolve(minioHandlers[cmd]!(args) as T);
const ls = (bucket: string, folder: string, more = {}) =>
  run<FolderPage>("minio_list", { bucket, folder, ...more });

beforeEach(resetMinio);

describe("the demo's MinIO", () => {
  it("folds keys into folders and matches the start of a name", async () => {
    const top = await ls("byteshop-media", "");
    expect(top.folders).toEqual(["banners/", "brand/", "products/"]);
    expect(top.objects.map((o) => o.key)).toEqual(["robots.txt"]);
    const some = await ls("byteshop-media", "products/", { startsWith: "p-1002" });
    expect(some.objects).toHaveLength(1);
    expect((await ls("byteshop-media", "products/", { startsWith: "front" })).objects).toEqual([]);
  });

  it("keeps an empty folder and does not list its marker", async () => {
    await run("minio_new_folder", { bucket: "tmp-uploads", folder: "a/" });
    expect((await ls("tmp-uploads", "")).folders).toEqual(["a/"]);
    expect((await ls("tmp-uploads", "a/")).objects).toEqual([]);
  });

  it("deletes with a marker when versioned, and for good when not", async () => {
    const bucket = "byteshop-backups";
    const key = "postgres/latest.json";
    await run("minio_delete", { bucket, keys: [key] });
    expect((await ls(bucket, "postgres/")).objects).toEqual([]);
    const shown = (await ls(bucket, "postgres/", { withDeleted: true })).objects;
    expect(shown).toMatchObject([{ key, deleted: true, versions: 4 }]);
    await run("minio_undelete", { bucket, key });
    expect((await run<ObjectVersion[]>("minio_versions", { bucket, key })).length).toBe(3);

    await run("minio_delete", { bucket: "byteshop-media", keys: ["robots.txt"] });
    await expect(
      (async () => run("minio_undelete", { bucket: "byteshop-media", key: "robots.txt" }))(),
    ).rejects.toMatchObject({ kind: "notFound" });
  });

  it("really deletes what was written while versioning was paused", async () => {
    const bucket = "byteshop-exports";
    const key = "reports/monthly-revenue.json";
    await run("minio_set_versioning", { bucket, on: true });
    await run("minio_set_versioning", { bucket, on: false });
    await run("minio_delete", { bucket, keys: [key] });
    const left = await run<ObjectVersion[]>("minio_versions", { bucket, key });
    expect(left).toMatchObject([{ marker: true }]);
  });

  it("finds by name, size and age", async () => {
    const find = (query: object) =>
      run<{ objects: { key: string }[]; count: number }>("minio_find", {
        bucket: "byteshop-logs",
        prefix: "",
        query: { sort: "name", limit: 2, ...query },
      });
    const big = await find({ larger: 200 * 1024 * 1024, sort: "size" });
    expect(big.objects[0]!.key).toBe("app/2026/09/08/api-00.jsonl.gz");
    expect(big).toMatchObject({ count: 5, objects: { length: 2 } });
    expect((await find({ name: "worker-??.jsonl.gz" })).count).toBe(3);
  });

  it("refuses to rename over an object", async () => {
    await expect(
      (async () =>
        run("minio_relocate", {
          bucket: "byteshop-media",
          from: "robots.txt",
          to: "brand/logo.svg",
          keep: false,
        }))(),
    ).rejects.toMatchObject({ kind: "invalid" });
  });

  it("keeps R2's buckets apart and never says they are versioned", async () => {
    const names = (handleId: string) => run<string[]>("minio_bucket_names", { handleId });
    expect(await names("demo-r2")).toEqual([
      "byteshop-cdn",
      "byteshop-offsite",
      "byteshop-uploads",
    ]);
    expect(await names("demo-minio")).not.toContain("byteshop-cdn");
    const bucket = "byteshop-cdn";
    const key = "products/p-1001-front.jpg";
    await run("minio_set_class", { bucket, key, class: "STANDARD_IA" });
    const shown = (await ls(bucket, "products/", { startsWith: "p-1001" })).objects;
    expect(shown).toMatchObject([{ storageClass: "STANDARD_IA" }]);
    await run("minio_delete", { bucket, keys: [key] });
    expect(await run<ObjectVersion[]>("minio_versions", { bucket, key })).toEqual([]);
  });

  it("counts an S3 bucket as public only while nothing blocks it", async () => {
    const flags = async (name: string) =>
      (await run<Bucket[]>("minio_list_buckets", { handleId: "demo-s3" })).find(
        (b) => b.name === name,
      );
    const bucket = "byteshop-static-site";
    expect(await flags(bucket)).toMatchObject({ open: true, access: "public-read" });
    await run("minio_set_public_block", { bucket, on: true });
    expect(await flags(bucket)).toMatchObject({
      open: false,
      openBehindBlock: true,
      access: "private",
    });
  });

  it("is refused by a read-only session", async () => {
    await route("connection_open", { id: "demo-files", readOnly: true });
    await expect(
      route("minio_delete", { handleId: "demo-minio", bucket: "byteshop-media", keys: ["x"] }),
    ).rejects.toMatchObject({ kind: "readOnly" });
    await expect(
      route("minio_list", { handleId: "demo-minio", bucket: "byteshop-media", folder: "" }),
    ).resolves.toBeTruthy();
    await route("connection_open", { id: "demo-files", readOnly: false });
  });
});
