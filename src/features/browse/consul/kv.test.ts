import { describe, expect, it } from "vitest";

import type { KvEntry } from "./api";
import {
  bytes,
  keyIcon,
  KIND_ICON,
  dirOf,
  fmtBytes,
  foldersAbove,
  freshFolders,
  isMarker,
  isSecret,
  jsonSize,
  keyProblem,
  kvCount,
  kvList,
  kvNameMatches,
  kvTarget,
  kvTree,
  matchSnippet,
  matchStarts,
  leafOf,
  oneLine,
  parentOf,
  sameKind,
  shellQuote,
  valueKind,
} from "./kv";

const KEYS = [
  "byteshop/web/feature/new_nav",
  "byteshop/web/feature/beta",
  "byteshop/web/timeout_ms",
  "byteshop/notifications/config",
  "byteshop/empty/",
  "service/checkout/leader",
  "top",
];

describe("key names", () => {
  it("splits a key into its folder and its name", () => {
    expect(dirOf("a/b/c")).toBe("a/b/");
    expect(leafOf("a/b/c")).toBe("c");
    expect(dirOf("top")).toBe("");
    expect(parentOf("a/b/")).toBe("a/");
    expect(parentOf("a/")).toBe("");
  });

  it("knows a folder marker", () => {
    expect(isMarker("a/b/")).toBe(true);
    expect(isMarker("a/b")).toBe(false);
  });

  it("finds secrets by folder and by name, as the Rust domain does", () => {
    for (const k of [
      "secret/db",
      "app/secrets/key",
      "app/db_password",
      "app/DB_PASSWORD",
      "svc/api_token",
      "svc/private_key",
      "svc/stripe_api_key",
      "svc/client_secret",
      "svc/passwd",
    ]) {
      expect(isSecret(k), k).toBe(true);
    }
    for (const k of ["app/config", "app/secretary/name", "tokens/count", "app/secret_santa/list"]) {
      expect(isSecret(k), k).toBe(false);
    }
  });

  it("checks a key name", () => {
    expect(keyProblem("app/config/timeout_ms")).toBeNull();
    expect(keyProblem("a.b-c_d:e,f@g/h")).toBeNull();
    expect(keyProblem("")).toBe("consul.kv.key.empty");
    expect(keyProblem("/app")).toBe("consul.kv.key.leadingSlash");
    expect(keyProblem("app//x")).toBe("consul.kv.key.doubleSlash");
    expect(keyProblem("app/a b")).toBe("consul.kv.key.spaces");
    expect(keyProblem("app/a?b")).toBe("consul.kv.key.chars");
    expect(keyProblem("app/é")).toBe("consul.kv.key.chars");
  });
});

describe("values", () => {
  it("reads the kind of a value", () => {
    expect(valueKind('{"a":1}')).toBe("json");
    expect(valueKind("[1, 2]")).toBe("json");
    expect(valueKind("{not json")).toBe("text");
    expect(valueKind("TRUE")).toBe("bool");
    expect(valueKind("-12.5")).toBe("number");
    expect(valueKind("https://x.dev")).toBe("url");
    expect(valueKind("a\nb")).toBe("multiline");
    expect(valueKind("hello")).toBe("text");
    expect(valueKind("")).toBe("text");
  });

  it("treats text and multi-line text as one kind", () => {
    expect(sameKind("text", "multiline")).toBe(true);
    expect(sameKind("number", "text")).toBe(false);
    expect(sameKind("json", "json")).toBe(true);
  });

  it("counts bytes as UTF-8", () => {
    expect(bytes("abc")).toBe(3);
    expect(bytes("é")).toBe(2);
    expect(bytes("日本")).toBe(6);
    expect(bytes("😀")).toBe(4);
  });

  it("formats sizes", () => {
    expect(fmtBytes(512)).toBe("512 B");
    expect(fmtBytes(2048)).toBe("2.0 KB");
    expect(fmtBytes(512 * 1024)).toBe("512 KB");
    expect(fmtBytes(3 * 1048576)).toBe("3.0 MB");
  });

  it("cuts a value to one short line", () => {
    expect(oneLine("first\nsecond")).toBe("first");
    expect(oneLine("abcdef", 3)).toBe("abc…");
    expect(oneLine(null)).toBe("");
  });

  it("finds every match, ignoring case", () => {
    expect(matchStarts("Onboard, onboarding, ONBOARD", "onboa")).toEqual([0, 9, 21]);
    expect(matchStarts("abc", "  ")).toEqual([]);
    expect(matchStarts("aaaa", "aa")).toEqual([0, 2]);
  });

  it("shows the line a search text is on, not the start of the value", () => {
    const value =
      '{\n  "name": "Forest",\n  "onboardingurl": "https://x.dev/start",\n  "onboardretry": 3\n}';
    expect(matchSnippet(value, "ONBOA")).toEqual({
      before: '"',
      match: "onboa",
      after: 'rdingurl": "https://x.dev/st…',
      line: 3,
      count: 2,
    });
  });

  it("cuts a long line on both sides of the match", () => {
    const s = matchSnippet("x".repeat(50) + "needle" + "y".repeat(50), "needle", 5)!;
    expect([s.before, s.match, s.after, s.line]).toEqual(["…xxxxx", "needle", "yyyyy…", 1]);
  });

  it("is null when the value does not contain the text", () => {
    expect(matchSnippet("abc", "zzz")).toBeNull();
    expect(matchSnippet("abc", "")).toBeNull();
  });

  it("sizes a JSON value", () => {
    expect(jsonSize('{"a":1,"b":2}')).toEqual({ count: 2, array: false });
    expect(jsonSize("[1,2,3]")).toEqual({ count: 3, array: true });
    expect(jsonSize("12")).toBeNull();
    expect(jsonSize("{oops")).toBeNull();
  });

  it("quotes a value for a shell", () => {
    expect(shellQuote("it's")).toBe("'it'\\''s'");
  });
});

describe("folders", () => {
  it("does not count folder markers as keys", () => {
    expect(kvCount(KEYS)).toBe(6);
  });

  it("builds the tree from key names, with counts at every level", () => {
    const tree = kvTree(KEYS);
    expect(tree.keys).toBe(6);
    expect(tree.leaves).toEqual(["top"]);
    expect(tree.dirs.map((d) => [d.name, d.keys])).toEqual([
      ["byteshop", 4],
      ["service", 1],
    ]);
    const byteshop = tree.dirs[0]!;
    // The marker keeps the empty folder visible, with no key in it.
    expect(byteshop.dirs.map((d) => [d.path, d.keys])).toEqual([
      ["byteshop/empty/", 0],
      ["byteshop/notifications/", 1],
      ["byteshop/web/", 3],
    ]);
    expect(byteshop.dirs[2]!.leaves).toEqual(["byteshop/web/timeout_ms"]);
  });

  it("filters the tree by key name", () => {
    const tree = kvTree(KEYS, "FEATURE");
    expect(tree.keys).toBe(2);
    expect(tree.dirs.map((d) => d.name)).toEqual(["byteshop"]);
  });

  it("lists one folder's own contents", () => {
    const top = kvList(KEYS, "");
    expect(top.dirs).toEqual([
      { name: "byteshop", path: "byteshop/", keys: 4 },
      { name: "service", path: "service/", keys: 1 },
    ]);
    expect(top.leaves).toEqual(["top"]);

    const web = kvList(KEYS, "byteshop/web/");
    expect(web.dirs).toEqual([{ name: "feature", path: "byteshop/web/feature/", keys: 2 }]);
    expect(web.leaves).toEqual(["byteshop/web/timeout_ms"]);

    // An empty folder lists nothing, and is not its own child.
    expect(kvList(KEYS, "byteshop/empty/")).toEqual({
      prefix: "byteshop/empty/",
      dirs: [],
      leaves: [],
    });
  });

  it("matches key names for search, without markers", () => {
    expect(kvNameMatches(KEYS, "  ")).toEqual([]);
    expect(kvNameMatches(KEYS, "empty")).toEqual([]);
    expect(kvNameMatches(KEYS, "web/feature")).toEqual([
      "byteshop/web/feature/beta",
      "byteshop/web/feature/new_nav",
    ]);
  });

  it("names the folders a new key would make", () => {
    expect(freshFolders(KEYS, "byteshop/web/x")).toEqual([]);
    expect(freshFolders(KEYS, "byteshop/api/v2/key")).toEqual([
      "byteshop/api/",
      "byteshop/api/v2/",
    ]);
    expect(freshFolders(KEYS, "key")).toEqual([]);
  });

  it("names the folders above a key or folder", () => {
    expect(foldersAbove("a/b/c")).toEqual(["a/", "a/b/"]);
    expect(foldersAbove("a/b/")).toEqual(["a/", "a/b/"]);
    expect(foldersAbove("top")).toEqual([]);
  });

  it("resolves where openKv lands", () => {
    expect(kvTarget("")).toEqual({ path: "", sel: null });
    expect(kvTarget("a/b/")).toEqual({ path: "a/b/", sel: null });
    expect(kvTarget("a/b/key")).toEqual({ path: "a/b/", sel: "a/b/key" });
    expect(kvTarget("a/b/", "a/b/key")).toEqual({ path: "a/b/", sel: "a/b/key" });
  });
});

describe("keyIcon", () => {
  const entry = (over: Partial<KvEntry>): KvEntry => ({
    key: "a",
    value: "x",
    binary: false,
    size: 1,
    flags: 0,
    createIndex: 1,
    modifyIndex: 1,
    lockIndex: 0,
    ...over,
  });

  it("goes by the name until the value has been read", () => {
    expect(keyIcon("app/name", undefined)).toEqual({ name: "notes", lock: false });
    expect(keyIcon("app/db_password", undefined)).toEqual({ name: "key", lock: false });
  });

  it("goes by the value, a lock first", () => {
    expect(keyIcon("app/name", entry({ value: "true" })).name).toBe(KIND_ICON.bool);
    expect(keyIcon("app/db_password", entry({ lockIndex: 2 }))).toEqual({
      name: "lock",
      lock: true,
    });
    expect(keyIcon("app/name", entry({ binary: true })).name).toBe("notes");
  });
});
