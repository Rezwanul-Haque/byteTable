import { describe, expect, it } from "vitest";

import { parseMinioCommand, parseAge, parseSize, quoted } from "./consoleCommand";

const ok = (line: string) => {
  const p = parseMinioCommand(line);
  if (!p.ok) throw new Error(line + ": " + JSON.stringify(p.problem));
  return p.command;
};
const why = (line: string) => {
  const p = parseMinioCommand(line);
  return p.ok ? "ok" : p.problem.why;
};

describe("parseMinioCommand", () => {
  it("reads places with or without mc, s3:// and a last slash", () => {
    expect(ok("ls")).toEqual({ op: "buckets" });
    const want = { op: "ls", bucket: "media", prefix: "a/b/" };
    for (const l of ["ls media/a/b", "mc ls media/a/b/", "aws s3 ls s3://media/a/b/"])
      expect(ok(l)).toEqual(want);
    expect(ok("du media")).toEqual({ op: "du", bucket: "media", prefix: "" });
    expect(ok('stat "media/a b/c.txt"')).toMatchObject({ key: "a b/c.txt" });
    expect(ok("stat media/a\\ b.txt")).toMatchObject({ key: "a b.txt" });
  });

  it("reads find's options in either form", () => {
    expect(
      ok("find logs/app/ --name '*.gz' --larger=100MB --older-than 30d --sort size --limit 5"),
    ).toEqual({
      op: "find",
      bucket: "logs",
      prefix: "app/",
      find: { name: "*.gz", larger: 104_857_600, olderThan: 2_592_000, sort: "size", limit: 5 },
    });
    // A find may start in the middle of a name.
    expect(ok("find logs/app/api-")).toMatchObject({ prefix: "app/api-" });
    expect(ok("find logs --limit 999999")).toMatchObject({ find: { limit: 1000 } });
  });

  it("says what is wrong", () => {
    expect(why("rm media/a.txt")).toBe("writes");
    expect(why("mc mv a/b c/d")).toBe("writes");
    expect(why("grep x")).toBe("unknown");
    expect(why("find")).toBe("bucket");
    expect(why("stat media")).toBe("key");
    expect(why("stat media/a/")).toBe("key");
    expect(why("find media --colour red")).toBe("option");
    expect(why("find media --larger")).toBe("option");
    expect(why("find media --larger big")).toBe("size");
    expect(why("find media --older-than 30")).toBe("age");
    expect(why("find media other")).toBe("extra");
    expect(why('stat "media/a')).toBe("quote");
    expect(why("stat media/<key>")).toBe("hole");
    expect(why("share media/a --expire 8d")).toBe("age");
    expect(ok("share media/a")).toMatchObject({ seconds: 3600 });
  });
});

it("reads sizes and ages", () => {
  expect(parseSize("1.5GiB")).toBe(1.5 * 1024 ** 3);
  expect(parseSize("500")).toBe(500);
  expect(parseSize("-1")).toBeNull();
  expect(parseAge("2w")).toBe(1_209_600);
});

it("quotes a place so it parses back", () => {
  for (const p of ["media/a b.txt", "media/plain.txt"])
    expect(ok("stat " + quoted(p))).toMatchObject({ key: p.slice(6) });
});
