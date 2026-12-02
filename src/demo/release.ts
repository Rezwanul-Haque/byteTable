// The latest release for the About modal's "What's new" (`release_latest`).
// On desktop the Rust core reads it from the updater manifest; here it is the
// latest GitHub release, baked in at build time (`__DEMO_RELEASE__`, fetched
// with the CI token) and otherwise fetched once per page load from GitHub's
// public API. Same shape as the Rust `LatestRelease`.

import type { LatestRelease } from "../features/updater/api";
import { fail } from "./backend/types";

declare const __DEMO_RELEASE__: LatestRelease | null;

const API = "https://api.github.com/repos/rezwanul-Haque/byteTable/releases/latest";

let pending: Promise<LatestRelease> | null = null;

async function fetchLatest(): Promise<LatestRelease> {
  const res = await fetch(API, { headers: { Accept: "application/vnd.github+json" } });
  if (!res.ok) throw new Error(String(res.status));
  const rel = (await res.json()) as { tag_name?: unknown; body?: unknown; published_at?: unknown };
  if (typeof rel.tag_name !== "string") throw new Error("no release");
  return {
    version: rel.tag_name.replace(/^v/, ""),
    notes: typeof rel.body === "string" ? rel.body : "",
    date: typeof rel.published_at === "string" ? rel.published_at : null,
  };
}

export function latestRelease(): Promise<LatestRelease> {
  const baked = typeof __DEMO_RELEASE__ === "undefined" ? null : __DEMO_RELEASE__;
  if (baked) return Promise.resolve(baked);
  pending ??= fetchLatest().catch(() => {
    pending = null; // let a reopened About modal retry
    return fail("io", "Couldn't reach GitHub for the release notes.");
  });
  return pending;
}
