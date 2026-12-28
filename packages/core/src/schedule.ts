import { DAY, DEFAULT_RENEWAL_WINDOW_HOURS, HOUR, MINUTE } from "./domain.ts";

/** Failed renewals are tried again about 4 and 20 hours later, inside the 24-hour window. */
export const RENEWAL_RETRY_HOURS = [4, 20] as const;

/** When to try a renewal next. Longer windows get one more try each day. `null` means stop trying. */
export function nextRenewalAttempt(
  paidThrough: Date,
  attemptsMade: number,
  windowHours: number = DEFAULT_RENEWAL_WINDOW_HOURS,
): Date | null {
  if (attemptsMade <= 0) return paidThrough;
  const hours =
    RENEWAL_RETRY_HOURS[attemptsMade - 1] ?? 20 + 24 * (attemptsMade - RENEWAL_RETRY_HOURS.length);
  return hours < windowHours ? new Date(paidThrough.getTime() + hours * HOUR) : null;
}

export type ReminderKind =
  | "ending_7d"
  | "ending_3d"
  | "ending_1d"
  | "join_10m"
  | "join_24h"
  | "join_72h"
  | "claim_3d"
  | "claim_7d"
  | "claim_12d";

/** Fixed-term passes get 7, 3 and 1 day notices. A cancelled subscription gets 3 and 1. */
export function dueEndingReminder(
  removeAt: Date,
  isFixedTerm: boolean,
  periodStart: Date | null,
  now: Date,
): ReminderKind | null {
  const left = removeAt.getTime() - now.getTime();
  if (left <= 0) return null;
  const total = periodStart ? removeAt.getTime() - periodStart.getTime() : Number.POSITIVE_INFINITY;
  const steps: [number, ReminderKind][] = [
    [1, "ending_1d"],
    [3, "ending_3d"],
    ...(isFixedTerm ? ([[7, "ending_7d"]] as [number, ReminderKind][]) : []),
  ];
  for (const [days, kind] of steps) {
    // A 7-day pass should not get "7 days left" the moment it starts.
    if (left <= days * DAY && total > days * DAY) return kind;
  }
  return null;
}

export function dueJoinReminder(paidAt: Date, now: Date): ReminderKind | null {
  const waited = now.getTime() - paidAt.getTime();
  if (waited >= 72 * HOUR) return "join_72h";
  if (waited >= 24 * HOUR) return "join_24h";
  if (waited >= 10 * MINUTE) return "join_10m";
  return null;
}

export const CLAIM_PERIOD_DAYS = 14;
export function dueClaimReminder(startedAt: Date, now: Date): ReminderKind | null {
  const days = (now.getTime() - startedAt.getTime()) / DAY;
  if (days >= CLAIM_PERIOD_DAYS) return null;
  if (days >= 12) return "claim_12d";
  if (days >= 7) return "claim_7d";
  if (days >= 3) return "claim_3d";
  return null;
}

/** Temporary platform failures are tried 8 times, then shown to the creator. */
export const MAX_ACCESS_ATTEMPTS = 8;
export function accessRetryDelaySeconds(attempt: number, retryAfterSeconds?: number): number {
  const backoff = Math.min(3600, 5 * 2 ** Math.max(0, attempt - 1));
  return Math.ceil(Math.max(backoff, retryAfterSeconds ?? 0));
}

/** How long an ended membership may wait while the payment provider cannot be reached. */
export const PROVIDER_OUTAGE_HOLD_HOURS = 6;
