import "server-only";
import {
  type CommunityRow,
  findOwnMembership,
  newestCheckout,
  type OwnMembership,
  paymentPendingSince,
} from "@rho/engine";
import { type MemberState, memberState } from "@/lib/member-state.ts";
import { getCtx } from "@/lib/runtime.ts";

export interface StatusView {
  own: OwnMembership | null;
  state: MemberState;
  /** The payment is taking longer than a card payment would. */
  isSlow: boolean;
  /** Somebody who is already inside paid again, and we wait for it or just got it. */
  again: "waiting" | "arrived" | null;
  /** Changes whenever the page would look different. */
  version: string;
}

const SLOW = 5 * 60_000;
const FRESH = 10 * 60_000;

export async function loadStatus(
  community: CommunityRow,
  identityId: string,
  cameFromPaying: boolean,
): Promise<StatusView> {
  const ctx = await getCtx();
  const own = await findOwnMembership(ctx, community.id, identityId);
  const m = own?.membership ?? null;
  // The address keeps "paid=1" for ever, so a page opened again months later must not say "confirming".
  const pending = cameFromPaying && m ? await paymentPendingSince(ctx, m.id) : null;
  const justPaid = pending !== null;
  const isSlow = pending !== null && ctx.now().getTime() - pending.getTime() > SLOW;
  const inside = m?.desired === "in" && m.joinedAt !== null;
  const last = cameFromPaying && inside && !justPaid ? await newestCheckout(ctx, m.id) : null;
  // Only when they were in before they paid. Everybody else reads "You are in" already.
  const arrived =
    last?.completedAt &&
    m?.joinedAt &&
    m.joinedAt < last.createdAt &&
    ctx.now().getTime() - last.completedAt.getTime() < FRESH;
  const again = inside && justPaid ? "waiting" : arrived ? "arrived" : null;
  const state = memberState(m, { communityStatus: community.status, justPaid });
  const version = [
    state,
    isSlow ? 1 : 0,
    m?.accessErrorCode ?? "",
    m?.accessAttempts ?? 0,
    m?.removeAt?.getTime() ?? 0,
    m?.paidThrough?.getTime() ?? 0,
    again ?? "",
    m?.autoRenew ? 1 : 0,
    m?.joinUrl ? 1 : 0,
    m?.lastRenewalError ? 1 : 0,
  ].join(".");
  return { own, state, isSlow, again, version };
}
