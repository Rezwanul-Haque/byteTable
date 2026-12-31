import { expect, it } from "vitest";

import { resultCsv } from "./resultCsv";

it("writes a header and every row in order, quoting only where needed", () => {
  expect(
    resultCsv(
      ["id", "note"],
      [
        [2, "plain"],
        [1, 'a "b", c'],
        [3, null],
        [4, "two\nlines"],
      ],
    ),
  ).toBe('id,note\n2,plain\n1,"a ""b"", c"\n3,\n4,"two\nlines"');
});
