// How the key-value workspace words when an earlier value was replaced.

import { t } from "../../../shared/i18n";

/** When a recorded change happened, as a person would say it: "just now",
 *  "5 min ago", the time today, or the date and time before that. */
export function changeWhen(at: number, now: number = Date.now()): string {
  const seconds = Math.round((now - at) / 1000);
  if (seconds < 60) return t("consul.kv.when.now");
  if (seconds < 3600) return t("consul.kv.when.min", { count: Math.round(seconds / 60) });
  const then = new Date(at);
  const today = new Date(now);
  const sameDay =
    then.getFullYear() === today.getFullYear() &&
    then.getMonth() === today.getMonth() &&
    then.getDate() === today.getDate();
  const time = then.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return sameDay
    ? time
    : then.toLocaleDateString([], { month: "short", day: "numeric" }) + " " + time;
}
