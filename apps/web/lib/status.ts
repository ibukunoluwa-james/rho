import "server-only";
import { type CommunityRow, findOwnMembership, isPaymentPending, type OwnMembership } from "@rho/engine";
import { type MemberState, memberState } from "@/lib/member-state.ts";
import { getCtx } from "@/lib/runtime.ts";

export interface StatusView {
  own: OwnMembership | null;
  state: MemberState;
  /** Changes whenever the page would look different. */
  version: string;
}

export async function loadStatus(
  community: CommunityRow,
  identityId: string,
  cameFromPaying: boolean,
): Promise<StatusView> {
  const ctx = await getCtx();
  const own = await findOwnMembership(ctx, community.id, identityId);
  const m = own?.membership ?? null;
  // The address keeps "paid=1" for ever, so a page opened again months later must not say "confirming".
  const justPaid = cameFromPaying && m !== null && (await isPaymentPending(ctx, m.id));
  const state = memberState(m, { communityStatus: community.status, justPaid });
  const version = [
    state,
    m?.accessErrorCode ?? "",
    m?.accessAttempts ?? 0,
    m?.removeAt?.getTime() ?? 0,
    m?.autoRenew ? 1 : 0,
    m?.joinUrl ? 1 : 0,
    m?.lastRenewalError ? 1 : 0,
  ].join(".");
  return { own, state, version };
}
