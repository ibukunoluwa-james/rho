import { formatMoney } from "@rho/core";
import type { ActivityItem } from "@rho/engine";
import { describeHistory } from "./history.ts";

const TOGETHER = 10 * 60_000;

export interface Moment {
  id: number;
  at: Date;
  membershipId: string | null;
  memberName: string | null;
  text: string;
}

/**
 * One line for things that happened to one person at about the same time. Paying, getting time and
 * getting in are three records, but one event for the creator.
 */
export function groupActivity(items: readonly ActivityItem[], max: number): Moment[] {
  const groups: ActivityItem[][] = [];
  for (const item of items) {
    const near = item.membershipId
      ? groups.find(
          (g) =>
            g[0]?.membershipId === item.membershipId &&
            Math.abs((g.at(-1)?.at.getTime() ?? 0) - item.at.getTime()) < TOGETHER,
        )
      : undefined;
    if (near) near.push(item);
    else groups.push([item]);
  }
  return groups.slice(0, max).flatMap((g) => {
    const [newest] = g;
    if (!newest) return [];
    // A payment already says that paid time started, and a removal already says why access ended.
    const paid = g.some((i) => i.action === "payment_received");
    const out = g.some((i) => i.action === "member_removed");
    const told = g.filter(
      (i) => !(paid && i.action === "access_granted") && !(out && i.action === "access_ended"),
    );
    // Paying twice by mistake is what a creator has to notice, so payments are counted, never merged.
    const isPayment = (i: ActivityItem) => i.action === "payment_received";
    const lines = told.filter((i) => !isPayment(i)).map((i) => describeHistory(i));
    const payments = countPayments(told.filter(isPayment));
    return [{ ...newest, text: [...payments, ...new Set(lines.reverse())].join(" ") }];
  });
}

function countPayments(items: readonly ActivityItem[]): string[] {
  const currencies = [...new Set(items.map((i) => String(i.detail.currency ?? "")))];
  return currencies.flatMap((currency) => {
    const list = items.filter((i) => String(i.detail.currency ?? "") === currency);
    const [only] = list;
    if (only && list.length === 1) return [describeHistory(only)];
    const sum = list.reduce((n, i) => n + (typeof i.detail.amount === "number" ? i.detail.amount : 0), 0);
    return [
      `Paid ${list.length} times${currency && sum > 0 ? ` (${formatMoney(sum, currency)} together)` : ""}.`,
    ];
  });
}

const dayKey = (d: Date) => d.toISOString().slice(0, 10);
const longDay = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", timeZone: "UTC" });

/** "Today", "Yesterday" or the date, all in UTC. */
export function dayName(at: Date, now: Date): string {
  if (dayKey(at) === dayKey(now)) return "Today";
  if (dayKey(at) === dayKey(new Date(now.getTime() - 86_400_000))) return "Yesterday";
  return longDay.format(at);
}

export function byDay(moments: readonly Moment[], now: Date): { day: string; moments: Moment[] }[] {
  const days: { day: string; moments: Moment[] }[] = [];
  for (const m of moments) {
    const day = dayName(m.at, now);
    const last = days.at(-1);
    if (last?.day === day) last.moments.push(m);
    else days.push({ day, moments: [m] });
  }
  return days;
}

/** "in 17 hours", "in 3 days". Whole hours or days that are really left, so it never promises more. */
export function leftUntil(at: Date, now: Date): string {
  const hours = Math.floor((at.getTime() - now.getTime()) / 3_600_000);
  if (hours < 1) return "in less than an hour";
  const [n, unit] = hours < 48 ? [hours, "hour"] : [Math.floor(hours / 24), "day"];
  return `in ${n} ${unit}${n === 1 ? "" : "s"}`;
}

/** "in 3 days", "tomorrow", "5 days ago". Counts whole days in UTC. */
export function away(at: Date, now: Date): string {
  const days = Math.round((Date.parse(dayKey(at)) - Date.parse(dayKey(now))) / 86_400_000);
  return new Intl.RelativeTimeFormat("en", { numeric: "auto" }).format(days, "day");
}
