import { describe, expect, it } from "vitest";

import { jsonToYaml, yamlToJson } from "./kvConvert";

describe("jsonToYaml", () => {
  it("keeps key order and round-trips to the same value", async () => {
    const json = '{\n  "name": "web",\n  "port": "8080",\n  "ports": [80, 443],\n  "tls": true\n}';
    const y = await jsonToYaml(json);
    expect(y.ok).toBe(true);
    if (!y.ok) return;
    expect(y.text.split("\n")[0]).toBe("name: web");
    // A string that looks like a number stays a string.
    expect(y.text).toContain('port: "8080"');
    const back = await yamlToJson(y.text);
    expect(back.ok && JSON.parse(back.text)).toEqual(JSON.parse(json));
  });

  it("quotes the words a YAML 1.1 reader would read as booleans", async () => {
    const y = await jsonToYaml('{"answer": "yes", "mode": "0755", "flag": "on"}');
    expect(y.ok).toBe(true);
    if (!y.ok) return;
    const back = await yamlToJson(y.text);
    expect(back.ok && JSON.parse(back.text)).toEqual({ answer: "yes", mode: "0755", flag: "on" });
    expect(y.text).not.toMatch(/: yes$/m);
  });

  it("refuses an integer a JavaScript number would round", async () => {
    expect(await jsonToYaml('{"id": 9007199254740993}')).toEqual({ ok: false, reason: "bigInt" });
  });

  it("refuses text that is not JSON", async () => {
    const r = await jsonToYaml("{ nope");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("invalid");
  });
});

describe("yamlToJson", () => {
  it("converts nested maps and lists", async () => {
    const r = await yamlToJson("app:\n  replicas: 3\n  hosts:\n    - a\n    - b\n");
    expect(r).toEqual({
      ok: true,
      text: JSON.stringify({ app: { replicas: 3, hosts: ["a", "b"] } }, null, 2),
      notes: [],
    });
  });

  it("says what JSON drops: comments and anchors", async () => {
    const r = await yamlToJson("# top\nbase: &b\n  x: 1 # inline\ncopy: *b\n");
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.notes).toEqual(["comments", "aliases"]);
    expect(JSON.parse(r.text)).toEqual({ base: { x: 1 }, copy: { x: 1 } });
  });

  it("refuses several documents, values JSON cannot hold, and broken YAML", async () => {
    expect(await yamlToJson("a: 1\n---\nb: 2\n")).toEqual({ ok: false, reason: "multiDoc" });
    expect(await yamlToJson("rate: .inf\n")).toEqual({ ok: false, reason: "nonJson" });
    expect(await yamlToJson("id: 9007199254740993\n")).toEqual({ ok: false, reason: "bigInt" });
    const bad = await yamlToJson("a: [1, 2\n");
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.reason).toBe("invalid");
    expect(await yamlToJson("   \n")).toEqual({ ok: false, reason: "empty" });
  });
});
