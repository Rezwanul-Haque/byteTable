// The repo's GitHub star count for the demo's menu bar.
//
// Layered so a visitor almost always sees a number without us hammering
// GitHub: a count fetched at build time (with the CI token, so not subject to
// the anonymous 60/hour limit) is baked in as `__DEMO_STARS__`; the page then
// asks GitHub for a fresher one once per hour per visitor, falling back to the
// last cached value or the baked-in one. With none of those, it stays hidden.

declare const __DEMO_STARS__: number | null;

const API = "https://api.github.com/repos/rezwanul-Haque/byteTable";
const KEY = "bytetable-demo.stars.v1";
const TTL_MS = 60 * 60 * 1000;

interface Cached {
  count: number;
  at: number;
}

function readCache(): Cached | null {
  try {
    const raw = localStorage.getItem(KEY);
    const parsed = raw ? (JSON.parse(raw) as Cached) : null;
    return parsed && typeof parsed.count === "number" ? parsed : null;
  } catch {
    return null;
  }
}

function baked(): number | null {
  return typeof __DEMO_STARS__ === "number" ? __DEMO_STARS__ : null;
}

/** Best count available right now, without a network request. */
export function initialStars(): number | null {
  return readCache()?.count ?? baked();
}

/** Refresh from GitHub when the cached count is older than an hour. */
export async function refreshStars(): Promise<number | null> {
  const cached = readCache();
  if (cached && Date.now() - cached.at < TTL_MS) return cached.count;
  try {
    const res = await fetch(API, { headers: { Accept: "application/vnd.github+json" } });
    if (!res.ok) throw new Error(String(res.status));
    const count = ((await res.json()) as { stargazers_count?: unknown }).stargazers_count;
    if (typeof count !== "number") throw new Error("no count");
    try {
      localStorage.setItem(KEY, JSON.stringify({ count, at: Date.now() } satisfies Cached));
    } catch {
      /* storage full or blocked: still show it */
    }
    return count;
  } catch {
    return cached?.count ?? baked();
  }
}

/** 987 → "987", 1234 → "1.2K", 15400 → "15.4K". */
export function formatStars(count: number): string {
  return new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 }).format(
    count,
  );
}
