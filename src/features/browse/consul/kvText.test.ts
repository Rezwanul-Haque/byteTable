import { describe, expect, it } from "vitest";

import { checkJson, foldAllStarts, foldRanges, jsonRuns, kvLang, sortJsonKeys } from "./kvText";

const JSON_DOC = `{
  "loglevel": "info",
  "email": {
    "from": "a@b.c",
    "retries": [
      1,
      2
    ]
  },
  "note": "a { brace in a string"
}`;

describe("kvLang", () => {
  it("reads JSON by its first character", () => {
    expect(kvLang('  {"a":1}')).toBe("json");
    expect(kvLang("[1]")).toBe("json");
  });

  it("reads every single-line value as plain text", () => {
    expect(kvLang("timeout = 30")).toBe("text");
    expect(kvLang("true")).toBe("text");
    expect(kvLang("")).toBe("text");
  });

  it("reads HCL by an assignment or a block line", () => {
    expect(kvLang('name = "web"\nport = 80')).toBe("hcl");
    expect(kvLang('service "web" {\n  port = 80\n}')).toBe("hcl");
  });

  it("reads YAML by name lines or a document marker", () => {
    expect(kvLang("name: web\nport: 80")).toBe("yaml");
    expect(kvLang("---\n- a\n- b")).toBe("yaml");
    expect(kvLang("items:\n  - a")).toBe("yaml");
  });

  it("falls back to plain text", () => {
    expect(kvLang("line one\nline two")).toBe("text");
  });
});

describe("foldRanges", () => {
  it("folds JSON on brackets and ignores brackets inside strings", () => {
    const folds = foldRanges(JSON_DOC.split("\n"), "json");
    expect([...folds.entries()]).toEqual([
      [0, { end: 10 }],
      [2, { end: 8 }],
      [4, { end: 7 }],
    ]);
  });

  it("folds HCL on brackets and ignores a bracket in a comment", () => {
    const lines = [
      'service "web" {',
      "  port = 80  # not a block {",
      "  tags = [",
      '    "a",',
      "  ]",
      "}",
    ];
    expect([...foldRanges(lines, "hcl").entries()]).toEqual([
      [0, { end: 5 }],
      [2, { end: 4 }],
    ]);
  });

  it("folds YAML on indentation, skipping blank lines", () => {
    const lines = [
      "server:",
      "  host: a",
      "",
      "  ports:",
      "    - 1",
      "    - 2",
      "client:",
      "  host: b",
    ];
    expect([...foldRanges(lines, "yaml").entries()]).toEqual([
      [0, { end: 5 }],
      [3, { end: 5 }],
      [6, { end: 7 }],
    ]);
  });

  it("does not fold plain text or a one-line block", () => {
    expect(foldRanges(["a {", "}"], "text").size).toBe(0);
    expect(foldRanges(['{ "a": 1 }'], "json").size).toBe(0);
  });
});

describe("foldAllStarts", () => {
  it("leaves a block that wraps the whole value open", () => {
    expect(foldAllStarts(JSON_DOC, "json")).toEqual([2, 4]);
    // Trailing blank lines do not stop it being the whole value.
    expect(foldAllStarts(JSON_DOC + "\n\n", "json")).toEqual([2, 4]);
  });

  it("folds every top-level block when none wraps the value", () => {
    expect(foldAllStarts("a:\n  b: 1\nc:\n  d: 2", "yaml")).toEqual([0, 2]);
  });
});

describe("checkJson", () => {
  it("accepts valid JSON and returns its value", () => {
    expect(checkJson('{"a":[1,2,{"b":null}]}')).toEqual({
      ok: true,
      value: { a: [1, 2, { b: null }] },
    });
    expect(checkJson("  12  ")).toEqual({ ok: true, value: 12 });
  });

  const bad = (text: string) => {
    const r = checkJson(text);
    if (r.ok) throw new Error("expected invalid: " + text);
    return [r.message, r.line] as const;
  };

  it("names the line of a missing comma", () => {
    expect(bad('{\n  "a": 1\n  "b": 2\n}')).toEqual(["consul.kv.json.expectedComma", 3]);
  });

  it("names the line of a trailing comma", () => {
    expect(bad('{\n  "a": 1,\n}')).toEqual(["consul.kv.json.trailingComma", 3]);
    expect(bad("[1,\n2,\n]")).toEqual(["consul.kv.json.trailingComma", 3]);
    // Not a trailing comma: a value is simply missing.
    expect(bad("[1,,2]")).toEqual(["consul.kv.json.expectedValue", 1]);
    expect(bad('{"a": }')).toEqual(["consul.kv.json.expectedValue", 1]);
  });

  it("names an unquoted word, a missing colon and a bad number", () => {
    expect(bad('{\n  "a": yes\n}')).toEqual(["consul.kv.json.unexpected", 2]);
    expect(bad('{\n  "a" 1\n}')).toEqual(["consul.kv.json.expectedColon", 2]);
    expect(bad('{"a": 01}')[0]).toBe("consul.kv.json.expectedComma");
    expect(bad('{"a": -}')[0]).toBe("consul.kv.json.badNumber");
  });

  it("names an unfinished string on the line it starts", () => {
    expect(bad('{\n  "a": "open\n}')).toEqual(["consul.kv.json.badString", 2]);
    expect(bad('{"a": "bad \\x escape"}')[0]).toBe("consul.kv.json.badString");
  });

  it("names a value that stops early, and text after the value", () => {
    expect(bad('{\n  "a": [1, 2')).toEqual(["consul.kv.json.unexpectedEnd", 2]);
    expect(bad("")).toEqual(["consul.kv.json.unexpectedEnd", 1]);
    expect(bad('{"a":1}\n{"b":2}')).toEqual(["consul.kv.json.extra", 2]);
  });

  it("names a single-quoted name", () => {
    expect(bad("{'a': 1}")).toEqual(["consul.kv.json.expectedName", 1]);
  });
});

describe("sortJsonKeys", () => {
  it("sorts every object's keys and leaves arrays in order", () => {
    const sorted = sortJsonKeys({ b: 1, a: { d: [{ z: 1, y: 2 }], c: 2 } });
    expect(JSON.stringify(sorted)).toBe('{"a":{"c":2,"d":[{"y":2,"z":1}]},"b":1}');
  });
});

describe("jsonRuns", () => {
  it("tells keys from string values and keeps the text whole", () => {
    const text = '[\n  { "key": "a:b", "flags": 0, "on": true, "gone": null }\n]';
    const runs = jsonRuns(text);
    expect(runs.map((r) => r.text).join("")).toBe(text);
    const kinds = runs.filter((r) => r.tok).map((r) => [r.tok, r.text.trim()]);
    expect(kinds).toContainEqual(["key", '"key"']);
    expect(kinds).toContainEqual(["string", '"a:b"']);
    expect(kinds).toContainEqual(["number", "0"]);
    expect(kinds).toContainEqual(["bool", "true"]);
    expect(kinds).toContainEqual(["null", "null"]);
  });

  it("does not end a string at an escaped quote", () => {
    const runs = jsonRuns('{"v": "say \\"hi\\""}');
    expect(runs.find((r) => r.tok === "string")?.text).toBe('"say \\"hi\\""');
  });
});
