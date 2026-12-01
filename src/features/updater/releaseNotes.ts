// Pure release-notes helpers shared by the Update and About modals: the tiny
// markdown parser behind <ReleaseNotes>, the release-date formatter, and the
// version comparison that decides whether the About modal shows "you're behind".

export type NotesBlock = { kind: "h" | "p" | "hr"; text: string } | { kind: "ul"; items: string[] };

/** Tiny markdown → blocks. Handles ATX headings (`#`–`######`), `-`/`*` bullet
 *  lists, and horizontal rules (`---`/`***`/`___`). The release notes come from
 *  the pipeline's changelog, which leads with a `## What's changed` heading and
 *  may carry a `---` divider — so `##` and `---` must render as chrome, not
 *  literal text. */
export function parseNotes(body: string): NotesBlock[] {
  const blocks: NotesBlock[] = [];
  let list: { kind: "ul"; items: string[] } | null = null;
  const flush = () => {
    if (list) {
      blocks.push(list);
      list = null;
    }
  };
  for (const line of body.split("\n")) {
    if (/^#{1,6}\s/.test(line)) {
      flush();
      blocks.push({ kind: "h", text: line.replace(/^#{1,6}\s+/, "") });
    } else if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
      // A run of 3+ of the same -, *, or _ (optional surrounding space) is an
      // <hr>, checked before the bullet rule so `---` isn't read as a "- " item.
      flush();
      blocks.push({ kind: "hr", text: "" });
    } else if (/^[-*]\s/.test(line)) {
      if (!list) list = { kind: "ul", items: [] };
      list.items.push(line.replace(/^[-*]\s/, ""));
    } else if (line.trim()) {
      flush();
      blocks.push({ kind: "p", text: line });
    }
  }
  flush();
  return blocks;
}

/** Format a release date (Tauri gives e.g. "2026-06-14 9:00:00.0 +00:00:00",
 *  latest.json gives RFC 3339); fall back to the raw string if Date can't
 *  parse it. */
export function formatReleaseDate(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const d = new Date(raw.replace(" ", "T").replace(/ /g, ""));
  if (Number.isNaN(d.getTime())) return raw;
  return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

/** True when `current` is strictly older than `latest`. Compares dotted numeric
 *  parts (a leading `v` and any `-pre`/`+build` suffix are ignored); a version
 *  that doesn't parse is never reported as older. */
export function isOlderVersion(current: string, latest: string): boolean {
  const parts = (v: string) => {
    const core = v.trim().replace(/^v/, "").split(/[-+]/)[0] ?? "";
    const nums = core.split(".").map((p) => Number(p));
    return core && nums.every((n) => Number.isInteger(n) && n >= 0) ? nums : null;
  };
  const a = parts(current);
  const b = parts(latest);
  if (!a || !b) return false;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x < y;
  }
  return false;
}
