import { describe, expect, it } from "vitest";

import { detectOs, DOWNLOADS } from "./downloads";

describe("detectOs", () => {
  it("reads the platform and user agent", () => {
    expect(detectOs({ platform: "MacIntel" })).toBe("macos");
    expect(detectOs({ platform: "Win32" })).toBe("windows");
    expect(detectOs({ platform: "Linux x86_64" })).toBe("linux");
    expect(detectOs({ userAgent: "Something Darwin/23.0" })).toBe("macos");
    expect(
      detectOs({ userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" }),
    ).toBe("windows");
    expect(detectOs({ userAgent: "Mozilla/5.0 (X11; Ubuntu; Linux x86_64)" })).toBe("linux");
  });

  it("falls back to macOS", () => {
    expect(detectOs(undefined)).toBe("macos");
    expect(detectOs({})).toBe("macos");
  });
});

describe("DOWNLOADS", () => {
  it("offers at least one install command per OS", () => {
    for (const os of Object.values(DOWNLOADS)) {
      expect(os.commands.length).toBeGreaterThan(0);
    }
  });
});
