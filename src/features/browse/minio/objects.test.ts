import { describe, expect, it } from "vitest";

import {
  bucketProblem,
  capBlocks,
  classLabel,
  classMark,
  csvRows,
  deleteWord,
  dirOf,
  fmtBytes,
  groupOf,
  isArchived,
  keyProblem,
  kindOf,
  leaf,
  levelsOf,
  parseGb,
  partCount,
  publicUrl,
  RESTORE_SPEEDS,
  splitMatch,
  treemap,
} from "./objects";

const MB = 1024 * 1024;

describe("keys and folders", () => {
  it("splits a key into its folder and its name", () => {
    expect(leaf("a/b/c.txt")).toBe("c.txt");
    expect(leaf("a/b/")).toBe("b");
    expect(dirOf("a/b/c.txt")).toBe("a/b/");
    expect(dirOf("a/b/")).toBe("a/");
    expect(dirOf("a/")).toBe("");
    expect(dirOf("top.txt")).toBe("");
    expect(levelsOf("a/b/")).toEqual(["", "a/", "a/b/"]);
    expect(levelsOf("")).toEqual([""]);
  });

  it("tells a kind from the type first, then from the last extension", () => {
    expect(kindOf("a.png/readme")).toBe("other");
    expect(kindOf("x/api.jsonl.gz")).toBe("archive");
    expect(kindOf("photo", "image/jpeg")).toBe("image");
    expect(kindOf("data.csv", "application/octet-stream")).toBe("csv");
    expect(kindOf("notes", "text/plain")).toBe("text");
    expect(groupOf("a/ORDERS.CSV")).toBe("data");
  });
});

describe("names", () => {
  it("follows the bucket rules", () => {
    expect(bucketProblem("", [])).toBeNull();
    expect(bucketProblem("ab", [])).toBe("minio.name.length");
    expect(bucketProblem("Media", [])).toBe("minio.name.chars");
    expect(bucketProblem("-media", [])).toBe("minio.name.ends");
    expect(bucketProblem("10.0.0.1", [])).toBe("minio.name.ip");
    expect(bucketProblem("a..b", [])).toBe("minio.name.ip");
    expect(bucketProblem("media", ["media"])).toBe("minio.name.taken");
    expect(bucketProblem("media-2", ["media"])).toBeNull();
  });

  it("follows the key rules, counting bytes and not letters", () => {
    expect(keyProblem("")).toBe("minio.key.empty");
    expect(keyProblem("/a")).toBe("minio.key.slash");
    expect(keyProblem("a//b")).toBe("minio.key.double");
    expect(keyProblem("é".repeat(513))).toBe("minio.key.long");
    expect(keyProblem("é".repeat(512))).toBeNull();
  });
});

describe("deleteWord", () => {
  it("asks for ten or more anywhere, and sooner on production", () => {
    expect(deleteWord({ count: 9, production: false })).toBeNull();
    expect(deleteWord({ count: 10, production: false })).toBe("delete");
    expect(deleteWord({ count: 1, production: true })).toBeNull();
    expect(deleteWord({ count: 2, production: true })).toBe("delete");
    expect(deleteWord({ folder: "a/logs/", count: 1, production: true })).toBe("logs");
    expect(deleteWord({ folder: "a/logs/", count: 3, production: false })).toBeNull();
  });

  it("asks while a folder is still being counted", () => {
    expect(deleteWord({ folder: "a/logs/", count: null, production: false })).toBe("logs");
  });
});

describe("sizes", () => {
  it("reads at a glance", () => {
    expect(fmtBytes(0)).toBe("0 B");
    expect(fmtBytes(1536)).toBe("1.5 KB");
    expect(fmtBytes(431 * MB)).toBe("431 MB");
    expect(fmtBytes(2.5 * 1024 * MB)).toBe("2.50 GB");
  });

  it("reads a limit typed in GB", () => {
    expect(parseGb(" ")).toBeNull();
    expect(parseGb("2")).toBe(2 * 1024 * MB);
    expect(parseGb("1,5")).toBe(1.5 * 1024 * MB);
    expect(parseGb("0")).toBeNaN();
    expect(parseGb("lots")).toBeNaN();
  });

  it("never needs more parts than S3 takes", () => {
    expect(partCount(16 * MB)).toBe(1);
    expect(partCount(240 * MB)).toBe(15);
    expect(partCount(5 * 1024 * 1024 * MB)).toBeLessThanOrEqual(10_000);
  });
});

describe("csvRows", () => {
  it("handles quotes, line breaks inside them, and a cut last row", () => {
    expect(csvRows('a,b\n"x,1","say ""hi"""\n"two\nlines",3\n', 10, false)).toEqual([
      ["a", "b"],
      ["x,1", 'say "hi"'],
      ["two\nlines", "3"],
    ]);
    expect(csvRows("a,b\n1,2\n3,", 10, true)).toEqual([
      ["a", "b"],
      ["1", "2"],
    ]);
    expect(csvRows("a,b\n1,2", 10, false)).toHaveLength(2);
    expect(csvRows("a\tb\n1\t2\n", 1, false)).toEqual([["a", "b"]]);
  });
});

describe("treemap", () => {
  it("gives each weight its share of the area, inside the box", () => {
    const weights = [5, 1, 3, 0, 1];
    const r = treemap(weights, 200, 100);
    weights.forEach((w, i) => expect(r[i]!.w * r[i]!.h).toBeCloseTo((w / 10) * 20_000, 3));
    for (const b of r) {
      expect(b.x + b.w).toBeLessThanOrEqual(200.001);
      expect(b.y + b.h).toBeLessThanOrEqual(100.001);
    }
  });

  it("draws nothing in no space", () => {
    expect(treemap([1, 2], 0, 100).every((b) => b.w === 0)).toBe(true);
    expect(treemap([], 100, 100)).toEqual([]);
  });
});

it("splitMatch finds text whatever the capitals", () => {
  expect(splitMatch("Cover-Photo.png", "photo")).toEqual(["Cover-", "Photo", ".png"]);
  expect(splitMatch("a", "b")).toBeNull();
  expect(splitMatch("a", "")).toBeNull();
});

it("capBlocks keeps the largest and folds the rest", () => {
  const blocks = Array.from({ length: 10 }, (_, i) => ({ size: i }));
  const { shown, rest } = capBlocks(blocks, 4);
  expect(shown.map((b) => b.size)).toEqual([9, 8, 7]);
  expect(rest).toHaveLength(7);
});

describe("what only some stores have", () => {
  it("marks every class but the ordinary one, and invents no name", () => {
    expect(classMark("STANDARD")).toBeNull();
    expect(classMark("STANDARD_IA")).toBe("IA");
    expect(classLabel("STANDARD_IA")).toBe("minio.class.standardIa");
    expect(classLabel("SOMETHING_ELSE")).toBeNull();
  });

  it("takes an object for archived until a restored copy is there, and after it ran out", () => {
    const archived = (storageClass: string, restore: Parameters<typeof isArchived>[1]["restore"]) =>
      isArchived(["GLACIER", "DEEP_ARCHIVE"], { storageClass, restore });
    const day = 86_400_000;
    expect(archived("STANDARD", null)).toBe(false);
    expect(archived("GLACIER_IR", null)).toBe(false);
    expect(archived("GLACIER", null)).toBe(true);
    expect(archived("GLACIER", { ongoing: true, until: null })).toBe(true);
    expect(archived("GLACIER", { ongoing: false, until: Date.now() + day })).toBe(false);
    expect(archived("GLACIER", { ongoing: false, until: Date.now() - day })).toBe(true);
    // A store without archives never has one, whatever the class is called.
    expect(isArchived([], { storageClass: "GLACIER", restore: null })).toBe(false);
  });

  it("offers no expedited restore from Deep Archive", () => {
    const speeds = (c: string) => RESTORE_SPEEDS[c]!.map(([s]) => s);
    expect(speeds("GLACIER")).toEqual(["expedited", "standard", "bulk"]);
    expect(speeds("DEEP_ARCHIVE")).toEqual(["standard", "bulk"]);
  });

  it("builds a public address a browser can open", () => {
    expect(publicUrl("cdn.example.com", "a b/c#1.jpg")).toBe(
      "https://cdn.example.com/a%20b/c%231.jpg",
    );
  });
});
