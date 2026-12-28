/** Shared vocabulary. Nothing in this package talks to a network or a database. */

export const PLATFORMS = ["discord", "telegram", "whatsapp"] as const;
export type Platform = (typeof PLATFORMS)[number];

export const PROVIDERS = ["stripe", "paystack", "stars"] as const;
export type Provider = (typeof PROVIDERS)[number];

/** Where each community may be sold. Telegram digital goods are Stars-only (Bot Developer Terms 6.2). */
export const PROVIDERS_BY_PLATFORM: Record<Platform, readonly Provider[]> = {
  discord: ["stripe", "paystack"],
  telegram: ["stars"],
  whatsapp: ["stripe", "paystack"],
};

export type RemovalStyle = "kick" | "role";
export type CommunityMode = "report_only" | "enforcing";
export type Presence = "in" | "out" | "unknown";
export type Desired = "in" | "out";

export type PlanKind = "renewing" | "fixed";
export type PeriodUnit = "day" | "week" | "month" | "year";
export interface Period {
  unit: PeriodUnit;
  count: number;
}

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
export const MINUTE = 60_000;

export const DEFAULT_RENEWAL_WINDOW_HOURS = 24;
export const MIN_RENEWAL_WINDOW_HOURS = 24;
export const MAX_RENEWAL_WINDOW_HOURS = 7 * 24;

/** Telegram's own subscription is fixed at 30 days and at most 10,000 Stars. */
export const STARS_SUBSCRIPTION_SECONDS = 2_592_000;
export const STARS_MAX_SUBSCRIPTION_PRICE = 10_000;

export function clampRenewalWindow(hours: number): number {
  if (!Number.isFinite(hours)) return DEFAULT_RENEWAL_WINDOW_HOURS;
  return Math.min(MAX_RENEWAL_WINDOW_HOURS, Math.max(MIN_RENEWAL_WINDOW_HOURS, Math.round(hours)));
}
