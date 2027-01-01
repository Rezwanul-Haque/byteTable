// The pages that tell people which engines ByteTable supports, and how many.
// They are plain text the compiler never sees, so an engine added everywhere
// else was missing from them. This compares them with the real list.

import { describe, expect, it } from "vitest";

import demoPage from "../../../demo.html?raw";
import landingPage from "../../../landing/index.html?raw";
import readme from "../../../README.md?raw";
import catalog from "../../demo/features/catalog.ts?raw";
import recipes from "../../demo/features/recipes.ts?raw";
import { ENGINE_META } from "./engineMeta";

const WORDS =
  "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty".split(
    " ",
  );

/** Every database engine. `csv`, the data-file workspace, is not one, but it
 *  has a tile in the New connection picker, so the count includes it. */
const ENGINES = Object.entries(ENGINE_META)
  .filter(([id]) => id !== "csv")
  .map(([, m]) => m.label);
const COUNT = ENGINES.length + 1;

/** The runs of engine names one after another ("A, B, C and D", "A · B · C")
 *  long enough to be meant as the whole list. */
const lists = (page: string): string[][] => {
  const name = "(?:" + ENGINES.join("|") + ")";
  const run = new RegExp(name + "(?:(?:, and |, | and | · )" + name + "){6,}", "g");
  return [...page.replace(/\s+/g, " ").matchAll(run)].map((m) =>
    ENGINES.filter((e) => new RegExp("\\b" + e + "\\b").test(m[0])),
  );
};

const counts = (page: string) =>
  [...page.matchAll(/\b([a-z]+|\d+) (?:database )?engines\b/gi)]
    .map((m) => m[1]!.toLowerCase())
    .filter((w) => WORDS.includes(w) || /^\d+$/.test(w));

describe.each([
  ["landing/index.html", landingPage, true],
  ["demo.html", demoPage, false],
  ["README.md", readme, true],
  ["src/demo/features/catalog.ts", catalog, true],
  ["src/demo/features/recipes.ts", recipes, true],
])("%s", (_name, page, saysHowMany) => {
  it("names every engine wherever it lists them", () => {
    for (const named of lists(page)) expect(named).toEqual(ENGINES);
  });

  it("counts them right", () => {
    const right = [WORDS[COUNT - 1], String(COUNT)];
    const found = counts(page);
    if (saysHowMany) expect(found.length).toBeGreaterThan(0);
    expect(found.filter((n) => !right.includes(n))).toEqual([]);
  });
});

it("finds the lists it checks", () => {
  expect(lists(landingPage).length).toBeGreaterThanOrEqual(6);
  expect(lists(demoPage).length).toBe(1);
  expect(lists(readme).length).toBeGreaterThanOrEqual(1);
});

it("has every engine among the landing page's keywords", () => {
  const keywords = /name="keywords" content="([^"]*)"/.exec(landingPage)?.[1] ?? "";
  expect(ENGINES.filter((e) => !keywords.includes(e))).toEqual([]);
});

it("gives every engine its pill on the landing page", () => {
  const pills = [
    ...landingPage.matchAll(/class="eng"><i style="background:(#\w+)"><\/i> ([^<]+)</g),
  ];
  expect(pills.map((m) => m[2]!.trim()).sort()).toEqual([...ENGINES, "CSV"].sort());
});
