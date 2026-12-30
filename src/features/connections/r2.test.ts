import { describe, expect, it } from "vitest";

import { bareHost, isR2Account, r2Endpoint, r2ShortHost, readR2Account } from "./r2";

const ID = "7d0c3e5a9b1f42c8a6e4d2b0f9c7a531";

describe("the R2 endpoint", () => {
  it("follows the account and the jurisdiction", () => {
    expect(r2Endpoint(ID, "default")).toBe(`https://${ID}.r2.cloudflarestorage.com`);
    expect(r2Endpoint(ID, "eu")).toBe(`https://${ID}.eu.r2.cloudflarestorage.com`);
    expect(r2Endpoint("", "default")).toContain("<account id>");
  });

  it("is short on a card, and still says which account and jurisdiction", () => {
    expect(r2ShortHost(ID, "default")).toBe("7d0c…a531.r2.cloudflarestorage.com");
    expect(r2ShortHost(ID, "eu")).toBe("7d0c…a531.eu.r2.cloudflarestorage.com");
  });

  it("is understood when pasted whole", () => {
    expect(readR2Account(` ${ID} `)).toEqual({ accountId: ID });
    expect(readR2Account(r2Endpoint(ID, "eu") + "/media")).toEqual({
      accountId: ID,
      jurisdiction: "eu",
    });
    expect(readR2Account(r2Endpoint(ID, "default"))).toEqual({
      accountId: ID,
      jurisdiction: "default",
    });
  });

  it("needs a whole account ID", () => {
    expect(isR2Account(ID)).toBe(true);
    expect(isR2Account(ID.slice(1))).toBe(false);
    expect(isR2Account("evil.example.com/" + "a".repeat(15))).toBe(false);
  });

  it("keeps only the host of a public address", () => {
    expect(bareHost(" https://cdn.example.com/ ")).toBe("cdn.example.com");
  });
});
