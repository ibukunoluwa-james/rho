import { type Desired, HOUR } from "./domain.ts";

/**
 * The access rules.
 *
 * Access is never edited directly. It is worked out from a ledger of what was paid or granted, plus
 * a few flags. Replaying the same ledger always gives the same answer, so events that arrive twice,
 * late or in the wrong order cannot leave a membership in a wrong state.
 */
export type LedgerStatus =
  | "succeeded"
  | "refunded" // fully refunded; a partial refund keeps the entry "succeeded"
  | "disputed" // dispute is open
  | "dispute_lost";

export interface LedgerEntry {
  status: LedgerStatus;
  /** When the money was taken or the grant was made. */
  occurredAt: Date;
  periodStart: Date;
  periodEnd: Date;
  /** When status last changed away from "succeeded". */
  statusChangedAt?: Date | null;
}

export interface AccessFlags {
  autoRenew: boolean;
  renewalWindowHours: number;
  /** Staff, guests and gifts. `true` never ends. */
  exemptUntil?: Date | true | null;
  /** The creator removed the member. Anything paid up to this moment no longer counts. */
  revokedAt?: Date | null;
  banned?: boolean;
}

export type AccessReason =
  | "paid"
  | "renewal_pending"
  | "exempt"
  | "never_paid"
  | "ended"
  | "renewal_failed"
  | "refunded"
  | "disputed"
  | "revoked"
  | "banned";

export interface AccessDecision {
  desired: Desired;
  reason: AccessReason;
  /** End of the last counted paid period. */
  paidThrough: Date | null;
  /** When access must stop. `null` means it never stops, or never started. */
  removeAt: Date | null;
}

export function decideAccess(ledger: readonly LedgerEntry[], flags: AccessFlags, now: Date): AccessDecision {
  const afterRevoke = ledger.filter(
    (e) => !flags.revokedAt || e.occurredAt.getTime() > flags.revokedAt.getTime(),
  );
  const counted = afterRevoke.filter((e) => e.status === "succeeded");
  const paidThrough = latest(counted.map((e) => e.periodEnd));

  if (flags.banned) return { desired: "out", reason: "banned", paidThrough, removeAt: now };

  const exempt = flags.exemptUntil;
  if (exempt === true) return { desired: "in", reason: "exempt", paidThrough, removeAt: null };

  const suspension = findSuspension(ledger, counted);
  if (suspension) {
    // A dispute outranks everything except an exemption that is still running.
    if (exempt && exempt > now) return { desired: "in", reason: "exempt", paidThrough, removeAt: exempt };
    return { desired: "out", reason: "disputed", paidThrough, removeAt: suspension };
  }

  const paidUntil = paidThrough ? withWindow(paidThrough, flags) : null;
  const exemptUntil = exempt instanceof Date ? exempt : null;
  const removeAt = latest([paidUntil, exemptUntil]);

  if (!removeAt) {
    const stopped = latest(ledger.map((e) => e.statusChangedAt ?? null));
    if (flags.revokedAt && ledger.length > 0)
      return { desired: "out", reason: "revoked", paidThrough, removeAt: flags.revokedAt };
    if (stopped) return { desired: "out", reason: "refunded", paidThrough, removeAt: earliest(stopped, now) };
    return { desired: "out", reason: "never_paid", paidThrough, removeAt: null };
  }

  if (now < removeAt) {
    if (exemptUntil && (!paidUntil || exemptUntil > paidUntil))
      return { desired: "in", reason: "exempt", paidThrough, removeAt };
    const pending = paidThrough !== null && now >= paidThrough;
    return { desired: "in", reason: pending ? "renewal_pending" : "paid", paidThrough, removeAt };
  }

  // Access is over. If a refund cut it short, access ended when the refund happened, not at the end
  // of the older period that still counts.
  const refund = latest(
    afterRevoke
      .filter((e) => e.status === "refunded" && e.periodEnd > removeAt)
      .map((e) => e.statusChangedAt ?? null),
  );
  if (refund && refund > removeAt)
    return { desired: "out", reason: "refunded", paidThrough, removeAt: earliest(refund, now) };
  return {
    desired: "out",
    reason: flags.autoRenew ? "renewal_failed" : "ended",
    paidThrough,
    removeAt,
  };
}

function withWindow(paidThrough: Date, flags: AccessFlags): Date {
  return flags.autoRenew ? new Date(paidThrough.getTime() + flags.renewalWindowHours * HOUR) : paidThrough;
}

/**
 * An open dispute stops access at once. A lost dispute keeps it stopped until the member makes a new
 * payment after the loss.
 */
function findSuspension(ledger: readonly LedgerEntry[], counted: readonly LedgerEntry[]): Date | null {
  const open = ledger.filter((e) => e.status === "disputed");
  if (open.length > 0) return latest(open.map((e) => e.statusChangedAt ?? e.occurredAt));
  const lost = latest(
    ledger.filter((e) => e.status === "dispute_lost").map((e) => e.statusChangedAt ?? e.occurredAt),
  );
  if (!lost) return null;
  const paidSince = counted.some((e) => e.occurredAt > lost);
  return paidSince ? null : lost;
}

function latest(dates: readonly (Date | null)[]): Date | null {
  let best: Date | null = null;
  for (const d of dates) if (d && (!best || d > best)) best = d;
  return best;
}

function earliest(a: Date, b: Date): Date {
  return a < b ? a : b;
}
