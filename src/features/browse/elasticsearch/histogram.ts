// Matches over time: how wide a slice of time each bar covers. Pure.

const M = 60_000;
const H = 60 * M;
const D = 24 * H;

export interface Step {
  ms: number;
  /** Elasticsearch's `fixed_interval`. */
  interval: string;
}

export const STEPS = [
  { ms: M, interval: "1m" },
  { ms: 5 * M, interval: "5m" },
  { ms: 15 * M, interval: "15m" },
  { ms: H, interval: "1h" },
  { ms: 3 * H, interval: "3h" },
  { ms: 12 * H, interval: "12h" },
  { ms: D, interval: "1d" },
  { ms: 7 * D, interval: "7d" },
  { ms: 30 * D, interval: "30d" },
] as const satisfies readonly Step[];

export type Interval = (typeof STEPS)[number]["interval"];

/** At most this many bars, unless even the widest slice makes more. */
export const MAX_BARS = 48;

/** The narrowest slice that keeps the chart under {@link MAX_BARS}. Slices are
 *  counted from the epoch, so a range can touch one more than its length. */
export function stepFor(from: number, to: number): (typeof STEPS)[number] {
  const bars = (ms: number) => Math.floor(to / ms) - Math.floor(from / ms) + 1;
  return STEPS.find((s) => bars(s.ms) <= MAX_BARS) ?? STEPS[STEPS.length - 1]!;
}

/** The moment a slice starts, as short as its width allows. */
export function sliceLabel(t: number, step: number, locale?: string): string {
  const at = new Date(t);
  const day = at.toLocaleDateString(locale, {
    day: "numeric",
    month: "short",
    ...(step >= 7 * D ? { year: "numeric" } : {}),
  });
  return step >= D ? day : day + ", " + timeLabel(t, locale);
}

export const timeLabel = (t: number, locale?: string): string =>
  new Date(t).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
