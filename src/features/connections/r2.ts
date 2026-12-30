// Cloudflare R2's endpoint: built from an account ID and a jurisdiction, never
// typed. Mirrors `Jurisdiction::r2_host` in the Rust core.

import type { Jurisdiction } from "./api";

export const JURISDICTIONS: readonly { id: Jurisdiction; label: string }[] = [
  { id: "default", label: "Default" },
  { id: "eu", label: "EU" },
  { id: "us", label: "US" },
  { id: "fedramp", label: "FedRAMP" },
];

export function r2Endpoint(accountId: string, jurisdiction: Jurisdiction): string {
  const at = jurisdiction === "default" ? "" : "." + jurisdiction;
  return "https://" + (accountId || "<account id>") + at + ".r2.cloudflarestorage.com";
}

/** The host with the middle of the account ID left out, for a card or a header. */
export const r2ShortHost = (accountId: string, jurisdiction: Jurisdiction): string =>
  r2Endpoint(accountId.replace(/^(.{4}).{8,}(.{4})$/, "$1…$2"), jurisdiction).slice(
    "https://".length,
  );

export const isR2Account = (id: string): boolean => /^[0-9a-f]{32}$/i.test(id);

/** What was put in the Account ID field. Cloudflare shows the whole endpoint to
 *  copy, so one of those fills in the jurisdiction as well. */
export function readR2Account(text: string): { accountId: string; jurisdiction?: Jurisdiction } {
  const m = /([0-9a-f]{32})(?:\.(eu|us|fedramp))?\.r2\.cloudflarestorage\.com/i.exec(text);
  if (!m) return { accountId: text.trim() };
  return {
    accountId: m[1]!,
    jurisdiction: (m[2]?.toLowerCase() as Jurisdiction | undefined) ?? "default",
  };
}

/** "https://cdn.example.com/" → "cdn.example.com". */
export const bareHost = (address: string): string =>
  address
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "");
