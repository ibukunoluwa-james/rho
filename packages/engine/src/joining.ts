import { DAY, describePeriod, PermanentError, type Platform } from "@rho/core";
import { type DbOrTx, schema as s } from "@rho/db";
import { and, asc, eq } from "drizzle-orm";
import { type Ctx, canCheckPhones, errorText, inTx } from "./context.ts";
import { claimKnownPlaces } from "./imports.ts";
import { formatDate } from "./messages.ts";
import { notifyCreator } from "./notify.ts";
import { creatorMayAddMembers } from "./platform-billing.ts";
import { endBilling } from "./renewals.ts";
import {
  type AccountRow,
  accountRef,
  billingRef,
  type CommunityRow,
  type IdentityRow,
  type MemberRow,
  type MembershipRow,
  type PlanRow,
  planRef,
  SECRET,
} from "./store.ts";

export interface SignedInPerson {
  platform: Platform;
  externalUserId: string;
  username?: string | null;
  displayName?: string | null;
  email?: string | null;
  canMessage?: boolean;
  tokens?: { accessToken: string; refreshToken: string; expiresAt: Date };
}

/** Finds or creates the person behind a platform account. Signing in always comes before paying. */
export async function saveIdentity(
  ctx: Ctx,
  p: SignedInPerson,
): Promise<{ identity: IdentityRow; member: MemberRow }> {
  const saved = await saveAccount(ctx, p);
  await claimKnownPlaces(ctx, saved.identity);
  return saved;
}

async function saveAccount(
  ctx: Ctx,
  p: SignedInPerson,
): Promise<{ identity: IdentityRow; member: MemberRow }> {
  return ctx.db.transaction(async (tx) => {
    const where = and(
      eq(s.identities.platform, p.platform),
      eq(s.identities.externalUserId, p.externalUserId),
    );
    let [identity] = await tx.select().from(s.identities).where(where).for("update");
    const change = {
      ...(p.username !== undefined ? { username: p.username } : {}),
      ...(p.canMessage !== undefined ? { canMessage: p.canMessage } : {}),
      ...(p.tokens
        ? {
            accessTokenEnc: ctx.vault.encrypt(p.tokens.accessToken, SECRET.discordAccess),
            refreshTokenEnc: ctx.vault.encrypt(p.tokens.refreshToken, SECRET.discordRefresh),
            tokenExpiresAt: p.tokens.expiresAt,
          }
        : {}),
    };
    if (!identity) {
      const [member] = await tx
        .insert(s.members)
        .values({ name: p.displayName ?? p.username ?? null, email: p.email?.toLowerCase() ?? null })
        .returning();
      if (!member) throw new Error("Could not save the member.");
      const [created] = await tx
        .insert(s.identities)
        .values({ memberId: member.id, platform: p.platform, externalUserId: p.externalUserId, ...change })
        .onConflictDoNothing()
        .returning();
      if (created) return { identity: created, member };
      // Somebody signed in twice at the same moment, and the other request won.
      await tx.delete(s.members).where(eq(s.members.id, member.id));
      [identity] = await tx.select().from(s.identities).where(where);
      if (!identity) throw new Error("Could not save the account.");
    }
    if (Object.keys(change).length > 0)
      [identity] = await tx
        .update(s.identities)
        .set(change)
        .where(eq(s.identities.id, identity.id))
        .returning();
    if (!identity) throw new Error("Could not save the account.");
    const [member] = await tx.select().from(s.members).where(eq(s.members.id, identity.memberId));
    if (!member) throw new Error("The account has no member.");
    return { identity, member };
  });
}

export async function ensureMembership(
  tx: DbOrTx,
  communityId: string,
  identity: IdentityRow,
): Promise<MembershipRow> {
  await tx
    .insert(s.memberships)
    .values({ communityId, memberId: identity.memberId, identityId: identity.id })
    .onConflictDoNothing();
  const [m] = await tx
    .select()
    .from(s.memberships)
    .where(and(eq(s.memberships.communityId, communityId), eq(s.memberships.identityId, identity.id)));
  if (!m) throw new Error("Could not create the membership.");
  return m;
}

/** Name, email and country, checked in one place for the web page and the Telegram bot. */
export function cleanDetails(d: { name?: string | null; email?: string | null; country?: string | null }): {
  name?: string;
  email?: string;
  country?: string;
} {
  const out: { name?: string; email?: string; country?: string } = {};
  const name = d.name
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what we remove
    ?.replace(/[\u0000-\u001f\u007f]/g, " ")
    .trim()
    .slice(0, 80);
  if (name) out.name = name;
  const email = d.email?.trim().toLowerCase();
  if (email && email.length <= 254 && /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>".]{2,}$/.test(email))
    out.email = email;
  const country = d.country?.trim().toUpperCase();
  if (country && /^[A-Z]{2}$/.test(country)) out.country = country;
  return out;
}

export interface OpenState {
  open: boolean;
  /** Shown to visitors when the community is closed. */
  message?: string;
  account?: AccountRow;
  plans: PlanRow[];
}

/** Whether new people can pay for this community right now. */
export async function getOpenState(ctx: Ctx, c: CommunityRow, db: DbOrTx = ctx.db): Promise<OpenState> {
  const closed = (message: string): OpenState => ({ open: false, message, plans: [] });
  if (c.status !== "active") return closed("This community is not open yet.");
  if (!c.externalId || !c.paymentAccountId || (c.platform === "whatsapp" && !canCheckPhones(ctx)))
    return closed("This community is not ready to take members yet.");
  const [creator] = await db.select().from(s.creators).where(eq(s.creators.id, c.creatorId));
  if (!creator || !creatorMayAddMembers(ctx, creator))
    return closed("This community is not taking new members right now.");
  const [account] = await db
    .select()
    .from(s.paymentAccounts)
    .where(eq(s.paymentAccounts.id, c.paymentAccountId));
  if (account?.status !== "active" || !ctx.payments[account.provider])
    return closed("This community cannot take payments right now.");
  const plans = await db
    .select()
    .from(s.plans)
    .where(and(eq(s.plans.communityId, c.id), eq(s.plans.active, true)))
    .orderBy(asc(s.plans.sortOrder), asc(s.plans.amountMinor));
  if (plans.length === 0) return closed("This community has no plans on sale right now.");
  return { open: true, account, plans };
}

export type CheckoutRefusal =
  "closed" | "plan_closed" | "already_renewing" | "paid_ahead" | "blocked" | "try_later";
export type CheckoutOutcome =
  { ok: true; url: string; membershipId: string } | { ok: false; reason: CheckoutRefusal; message: string };

/** Why this person cannot start this plan now, or null when they can. */
export function refusePurchase(
  m: MembershipRow | null,
  plan: PlanRow,
  now: Date,
): { reason: CheckoutRefusal; message: string } | null {
  if (!m) return null;
  if (m.banned)
    return { reason: "blocked", message: "The organiser of this community has blocked this account." };
  if (m.desired !== "in" || !m.paidThrough) return null;
  if (m.autoRenew && !m.lastRenewalError)
    return {
      reason: "already_renewing",
      message: `You are already a member. Your membership renews on ${formatDate(m.paidThrough)}.`,
    };
  if (plan.kind === "renewing" && m.paidThrough.getTime() > now.getTime() + DAY)
    return {
      reason: "paid_ahead",
      message: `You already have access until ${formatDate(m.paidThrough)}. You can start this plan on the last day, so you do not pay twice for the same time.`,
    };
  return null;
}

export async function startCheckout(
  ctx: Ctx,
  req: {
    communityId: string;
    planId: string;
    identityId: string;
    details?: { name?: string; email?: string; country?: string };
    agreed?: boolean;
    successUrl: string;
    cancelUrl: string;
  },
): Promise<CheckoutOutcome> {
  const no = (reason: CheckoutRefusal, message: string): CheckoutOutcome => ({ ok: false, reason, message });
  const [c] = await ctx.db.select().from(s.communities).where(eq(s.communities.id, req.communityId));
  if (!c) return no("closed", "This community does not exist.");
  const state = await getOpenState(ctx, c);
  const account = state.account;
  if (!state.open || !account) return no("closed", state.message ?? "This community is closed.");
  const plan = state.plans.find((p) => p.id === req.planId);
  if (!plan) return no("plan_closed", "This plan is no longer on sale. Please choose another one.");
  const [row] = await ctx.db
    .select({ identity: s.identities, member: s.members })
    .from(s.identities)
    .innerJoin(s.members, eq(s.members.id, s.identities.memberId))
    .where(eq(s.identities.id, req.identityId));
  if (!row || row.identity.platform !== c.platform) return no("closed", "Please sign in again.");
  const provider = ctx.payments[account.provider];
  if (!provider) return no("closed", "This community cannot take payments right now.");

  const details = cleanDetails(req.details ?? {});
  if (Object.keys(details).length > 0)
    await ctx.db
      .update(s.members)
      .set({ ...details, erasedAt: null, eraseRequestedAt: null })
      .where(eq(s.members.id, row.member.id));
  const now = ctx.now();
  let m = await ensureMembership(ctx.db, c.id, row.identity);
  if (req.agreed)
    await ctx.db.update(s.memberships).set({ agreedToTermsAt: now }).where(eq(s.memberships.id, m.id));
  const refusal = refusePurchase(m, plan, now);
  if (refusal) return { ok: false, ...refusal };

  // An old subscription must be gone before a new one starts, or the member could pay for both.
  if (m.subscriptionId && !m.billingEndedAt && (m.billingEndRequestedAt || m.lastRenewalError)) {
    if (m.billingEndRequestedAt) await endBilling(ctx, m.id);
    else {
      const ref = await billingRef(ctx, m);
      const old = ref ? ctx.payments[ref.account.provider] : undefined;
      try {
        if (ref && old) await old.endSubscription(ref);
        // `autoRenew` stays on, so they keep the rest of their renewal window while they pay.
        await ctx.db
          .update(s.memberships)
          .set({ billingEndRequestedAt: now, billingEndedAt: now, nextChargeAt: null })
          .where(and(eq(s.memberships.id, m.id), eq(s.memberships.subscriptionId, m.subscriptionId)));
      } catch (err) {
        ctx.log.warn(
          { membershipId: m.id, err: errorText(err) },
          "Could not end the failed subscription before a new checkout",
        );
      }
    }
    const [fresh] = await ctx.db.select().from(s.memberships).where(eq(s.memberships.id, m.id));
    if (!fresh?.billingEndedAt)
      return no(
        "try_later",
        "We are still closing your last subscription. Please try again in a few minutes.",
      );
    m = fresh;
  }

  const [checkout] = await ctx.db
    .insert(s.checkouts)
    .values({
      membershipId: m.id,
      planId: plan.id,
      paymentAccountId: account.id,
      kind: plan.kind,
      periodUnit: plan.periodUnit,
      periodCount: plan.periodCount,
      amountMinor: plan.amountMinor,
      currency: plan.currency,
      email: details.email ?? row.member.email,
      createdAt: now,
    })
    .returning();
  if (!checkout) throw new Error("Could not save the checkout.");
  try {
    const result = await provider.createCheckout({
      account: accountRef(ctx, account),
      membershipId: m.id,
      communityName: c.name,
      plan: planRef(plan),
      customer: {
        name: details.name ?? row.member.name,
        email: details.email ?? row.member.email,
        country: details.country ?? row.member.country,
        existingId: m.paymentAccountId === account.id ? m.customerId : null,
      },
      successUrl: req.successUrl,
      cancelUrl: req.cancelUrl,
    });
    await ctx.db
      .update(s.checkouts)
      .set({ reference: result.reference, url: result.url })
      .where(eq(s.checkouts.id, checkout.id));
    if (result.providerRefs)
      await ctx.db
        .update(s.plans)
        .set({ providerRefs: { ...plan.providerRefs, ...result.providerRefs } })
        .where(eq(s.plans.id, plan.id));
    return { ok: true, url: result.url, membershipId: m.id };
  } catch (err) {
    ctx.log.error({ membershipId: m.id, err: errorText(err) }, "Could not start a checkout");
    if (err instanceof PermanentError) {
      // About what the buyer typed, so only they can put it right.
      if (/email/.test(err.code)) return no("closed", err.userMessage);
      // About the price or the payment account. The reason means nothing to a buyer.
      await inTx(ctx, (tx, after) =>
        notifyCreator(ctx, tx, after, {
          communityId: c.id,
          kind: "plan_refused",
          key: `${plan.id}:${err.code}:${now.toISOString().slice(0, 10)}`,
          data: { plan: plan.name, reason: err.userMessage },
        }),
      );
      return no(
        "closed",
        "This plan cannot be bought right now. Nothing was charged. We have told the organiser.",
      );
    }
    return no("try_later", "The payment page is not answering. Please try again in a minute.");
  }
}

export function planLabel(p: Pick<PlanRow, "kind" | "periodUnit" | "periodCount">): string {
  const period = describePeriod({ unit: p.periodUnit, count: p.periodCount });
  return p.kind === "renewing"
    ? `every ${period}`
    : `for ${p.periodCount === 1 ? `1 ${p.periodUnit}` : period}`;
}
