import { describe, expect, it } from "vitest";

import { formatStars } from "./stars";

describe("formatStars", () => {
  it("keeps small counts exact and compacts large ones", () => {
    expect(formatStars(987)).toBe("987");
    expect(formatStars(1234)).toBe("1.2K");
    expect(formatStars(15_400)).toBe("15.4K");
  });
});
