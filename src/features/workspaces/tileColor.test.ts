// Rail tiles cycle the workspace palette; a connection's saved color only
// overrides that when it is a deliberate pick, not the env default every
// connection is saved with.

import { describe, expect, it } from "vitest";

import { customTileColor } from "./state";
import { ENV_COLOR } from "../../shared/ui/envColors";

describe("customTileColor", () => {
  it("ignores the env's default swatch, whatever its case", () => {
    expect(customTileColor(ENV_COLOR.production, "production")).toBeUndefined();
    expect(customTileColor(ENV_COLOR.dev.toUpperCase(), "dev")).toBeUndefined();
  });

  it("keeps a swatch the user chose over the default", () => {
    expect(customTileColor("#b08cff", "production")).toBe("#b08cff");
    // Another env's default is still a choice for this one.
    expect(customTileColor(ENV_COLOR.staging, "production")).toBe(ENV_COLOR.staging);
  });

  it("is undefined with no saved color", () => {
    expect(customTileColor(undefined, "dev")).toBeUndefined();
  });
});
