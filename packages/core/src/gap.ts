import type { Presence } from "./domain.ts";

/** Compares who is inside with who should be, and decides whether it is safe to act. */
export interface ActualMember {
  externalUserId: string;
  isBot?: boolean;
  /** Owners and admins the bot is not able, or not allowed, to remove. */
  isProtected?: boolean;
  /** For servers that only take away the paid role. */
  hasPaidRole?: boolean;
  displayName?: string;
}

export interface ExpectedMember {
  externalUserId: string;
  membershipId: string;
  shouldBeIn: boolean;
}

export interface GapInput {
  /** Everyone we could see. On Telegram this is only the accounts we know about. */
  actual: readonly ActualMember[];
  expected: readonly ExpectedMember[];
  exempt: ReadonlySet<string>;
  removalStyle: "kick" | "role";
}

export interface GapPlan {
  toRemove: { externalUserId: string; membershipId: string | null; displayName?: string }[];
  toAdd: { externalUserId: string; membershipId: string }[];
}

export function planGap(input: GapInput): GapPlan {
  const inside = new Map(input.actual.map((m) => [m.externalUserId, m]));
  const expected = new Map(input.expected.map((e) => [e.externalUserId, e]));
  const toRemove: GapPlan["toRemove"] = [];
  const toAdd: GapPlan["toAdd"] = [];

  for (const m of inside.values()) {
    if (m.isBot || m.isProtected || input.exempt.has(m.externalUserId)) continue;
    const e = expected.get(m.externalUserId);
    if (e?.shouldBeIn) continue;
    // In role mode everyone may be in the server. Only the paid role matters.
    if (input.removalStyle === "role" && !m.hasPaidRole) continue;
    toRemove.push({
      externalUserId: m.externalUserId,
      membershipId: e?.membershipId ?? null,
      displayName: m.displayName,
    });
  }
  for (const e of expected.values()) {
    if (!e.shouldBeIn) continue;
    const m = inside.get(e.externalUserId);
    // Protected people and bots cannot be given anything they do not already have.
    if (m && (m.isProtected || m.isBot || m.hasPaidRole !== false)) continue;
    toAdd.push({ externalUserId: e.externalUserId, membershipId: e.membershipId });
  }
  return { toRemove, toAdd };
}

export const SAFETY_STOP_MIN = 20;
export const SAFETY_STOP_FRACTION = 0.05;

/** Largest number of people one check may remove without the creator's approval. */
export function safetyLimit(communitySize: number): number {
  return Math.max(SAFETY_STOP_MIN, Math.floor(communitySize * SAFETY_STOP_FRACTION));
}

export function exceedsSafetyLimit(removals: number, communitySize: number): boolean {
  return removals > safetyLimit(communitySize);
}

export function presenceFrom(inside: boolean | null): Presence {
  return inside === null ? "unknown" : inside ? "in" : "out";
}
