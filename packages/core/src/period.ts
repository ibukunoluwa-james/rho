import { DAY, type Period } from "./domain.ts";

/**
 * Adds `times` periods to an anchor date, in UTC. Always counts from the anchor, so a member who
 * joined on 31 January renews on 28 February and then 31 March, not 28 March.
 */
export function addPeriods(anchor: Date, period: Period, times = 1): Date {
  const n = period.count * times;
  switch (period.unit) {
    case "day":
      return new Date(anchor.getTime() + n * DAY);
    case "week":
      return new Date(anchor.getTime() + n * 7 * DAY);
    case "month":
      return addMonths(anchor, n);
    case "year":
      return addMonths(anchor, n * 12);
  }
}

function addMonths(anchor: Date, months: number): Date {
  const total = anchor.getUTCFullYear() * 12 + anchor.getUTCMonth() + months;
  const year = Math.floor(total / 12);
  const month = total - year * 12;
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const out = new Date(anchor);
  out.setUTCFullYear(year, month, Math.min(anchor.getUTCDate(), lastDay));
  return out;
}

export function describePeriod(p: Period): string {
  return p.count === 1 ? p.unit : `${p.count} ${p.unit}s`;
}
