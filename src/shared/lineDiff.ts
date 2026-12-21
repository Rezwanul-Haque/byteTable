// Pure line-by-line comparison of two texts: the alignment, and from it the
// short list of changed lines a review shows ("these lines go, these come").
// Used wherever a long text value changes: the Consul value editor, and the
// change history's undo review.

/** One row of a side-by-side view. `an` / `bn` are 1-based line numbers. */
export type DiffRow =
  | { t: "same"; a: string; b: string; an: number; bn: number }
  | { t: "chg"; a: string; b: string; an: number; bn: number }
  | { t: "del"; a: string; an: number }
  | { t: "add"; b: string; bn: number };

/** Past this many cell comparisons the two sides are shown in order instead of
 *  being aligned line by line. */
const ALIGN_LIMIT = 4_000_000;

/** Rows for a side-by-side view of two texts. */
export function diffLines(left: string, right: string): DiffRow[] {
  const A = left.split("\n");
  const B = right.split("\n");
  const n = A.length;
  const m = B.length;
  const out: DiffRow[] = [];
  if (n * m > ALIGN_LIMIT) {
    for (let i = 0; i < Math.max(n, m); i++) {
      if (i < n && i < m) {
        out.push({ t: A[i] === B[i] ? "same" : "chg", a: A[i]!, b: B[i]!, an: i + 1, bn: i + 1 });
      } else if (i < n) out.push({ t: "del", a: A[i]!, an: i + 1 });
      else out.push({ t: "add", b: B[i]!, bn: i + 1 });
    }
    return out;
  }

  // Longest common subsequence, filled from the end.
  const w = m + 1;
  const L = new Int32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      L[i * w + j] =
        A[i] === B[j]
          ? L[(i + 1) * w + j + 1]! + 1
          : Math.max(L[(i + 1) * w + j]!, L[i * w + j + 1]!);
    }
  }
  const raw: DiffRow[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) {
      raw.push({ t: "same", a: A[i]!, b: B[j]!, an: i + 1, bn: j + 1 });
      i++;
      j++;
    } else if (L[(i + 1) * w + j]! >= L[i * w + j + 1]!) {
      raw.push({ t: "del", a: A[i]!, an: i + 1 });
      i++;
    } else {
      raw.push({ t: "add", b: B[j]!, bn: j + 1 });
      j++;
    }
  }
  for (; i < n; i++) raw.push({ t: "del", a: A[i]!, an: i + 1 });
  for (; j < m; j++) raw.push({ t: "add", b: B[j]!, bn: j + 1 });

  // A removed run followed by an added run reads better as changed lines,
  // side by side.
  for (let k = 0; k < raw.length; k++) {
    const row = raw[k]!;
    if (row.t !== "del") {
      out.push(row);
      continue;
    }
    let d = k;
    while (d < raw.length && raw[d]!.t === "del") d++;
    let a2 = d;
    while (a2 < raw.length && raw[a2]!.t === "add") a2++;
    const dels = raw.slice(k, d) as Extract<DiffRow, { t: "del" }>[];
    const adds = raw.slice(d, a2) as Extract<DiffRow, { t: "add" }>[];
    for (let x = 0; x < Math.max(dels.length, adds.length); x++) {
      const dl = dels[x];
      const ad = adds[x];
      if (dl && ad) out.push({ t: "chg", a: dl.a, an: dl.an, b: ad.b, bn: ad.bn });
      else out.push((dl ?? ad)!);
    }
    k = a2 - 1;
  }
  return out;
}

/** One row of a list of changed lines. `line` is 1-based: the old
 *  line number for a removed line, the new one for an added line. */
export type ReviewRow =
  | { t: "same"; n: number }
  | { t: "gone"; line: number; text: string }
  | { t: "came"; line: number; text: string };

export interface Review {
  rows: ReviewRow[];
  /** Removed and added lines left out once `cap` of each were listed. */
  moreGone: number;
  moreCame: number;
}

/**
 * What a write will change: only the lines that differ, each run of removed
 * lines followed by the lines that replace it, with the unchanged runs between
 * them counted rather than listed. At most `cap` removed and `cap` added lines
 * are listed; the rest are counted.
 */
export function review(before: string, after: string, cap = 14): Review {
  const out: Review = { rows: [], moreGone: 0, moreCame: 0 };
  let same = 0;
  let gone = 0;
  let came = 0;
  let hunk: DiffRow[] = [];
  const flushHunk = () => {
    for (const r of hunk) {
      if (r.t !== "del" && r.t !== "chg") continue;
      if (gone++ < cap) out.rows.push({ t: "gone", line: r.an, text: r.a });
      else out.moreGone++;
    }
    for (const r of hunk) {
      if (r.t !== "add" && r.t !== "chg") continue;
      if (came++ < cap) out.rows.push({ t: "came", line: r.bn, text: r.b });
      else out.moreCame++;
    }
    hunk = [];
  };
  for (const row of diffLines(before, after)) {
    if (row.t === "same") {
      flushHunk();
      same++;
      continue;
    }
    if (same) {
      out.rows.push({ t: "same", n: same });
      same = 0;
    }
    hunk.push(row);
  }
  flushHunk();
  if (same) out.rows.push({ t: "same", n: same });
  return out;
}
