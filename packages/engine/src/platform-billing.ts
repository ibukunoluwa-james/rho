import { DAY, formatMoney, type VerifiedWebhook } from "@rho/core";
import { type CreatorBillingStatus, type DbOrTx, schema as s } from "@rho/db";
import { and, asc, eq, gt, isNull, lte, or } from "drizzle-orm";
import { type AfterCommit, type Ctx, errorText, inTx } from "./context.ts";
import { formatDate } from "./messages.ts";
import { notifyCreator } from "./notify.ts";
import type { CreatorRow } from "./store.ts";

/** Creators have a week to fix a failed payment to us before new people stop being able to join. */
export const BILLING_GRACE_DAYS = 7;

/**
 * Our own flat monthly fee. When a creator stops paying us, new people cannot join, but members keep
 * their access and removals keep running. Their members did nothing wrong.
 */
export function creatorMayAddMembers(ctx: Ctx, creator: CreatorRow): boolean {
  if (!ctx.platformBilling) return true;
  const now = ctx.now().getTime();
  switch (creator.billingStatus) {
    case "active":
    case "exempt":
      return true;
    case "trialing":
      return !creator.trialEndsAt || creator.trialEndsAt.getTime() > now;
    case "past_due":
      return (
        creator.billingChangedAt !== null &&
        creator.billingChangedAt.getTime() + BILLING_GRACE_DAYS * DAY > now
      );
    case "canceled":
      return false;
  }
}

export async function applyPlatformBilling(ctx: Ctx, webhook: VerifiedWebhook): Promise<void> {
  if (!ctx.platformBilling) return;
  const u = await ctx.platformBilling.resolveUpdate(webhook);
  if (!u) return;
  await inTx(ctx, async (tx, after) => {
    const [creator] = await tx.select().from(s.creators).where(eq(s.creators.id, u.creatorId)).for("update");
    if (!creator || creator.billingStatus === "exempt") return;
    if (
      creator.billingChangedAt &&
      creator.billingSubscriptionId === u.subscriptionId &&
      u.occurredAt < creator.billingChangedAt
    )
      return;
    // An old subscription ending does not matter once there is a new one.
    if (
      creator.billingSubscriptionId &&
      creator.billingSubscriptionId !== u.subscriptionId &&
      u.status === "canceled"
    )
      return;
    const changed = creator.billingStatus !== u.status;
    await tx
      .update(s.creators)
      .set({
        billingStatus: u.status satisfies CreatorBillingStatus,
        billingCustomerId: u.customerId,
        billingSubscriptionId: u.subscriptionId,
        billingChangedAt: changed ? u.occurredAt : (creator.billingChangedAt ?? u.occurredAt),
      })
      .where(eq(s.creators.id, creator.id));
    if (!changed) return;
    const key = `${creator.id}:${u.occurredAt.toISOString()}`;
    if (u.status === "past_due") await tellAboutFee(ctx, tx, after, creator.id, "billing_past_due", key);
    if (u.status === "canceled")
      await tellAboutFee(ctx, tx, after, creator.id, "joining_closed", key, { why: "canceled" });
  });
}

/** Messages belong to a community, so somebody without an open one has nothing to be told about yet. */
async function tellAboutFee(
  ctx: Ctx,
  tx: DbOrTx,
  after: AfterCommit,
  creatorId: string,
  kind: "billing_past_due" | "trial_ending" | "joining_closed",
  key: string,
  data: Record<string, unknown> = {},
): Promise<void> {
  const [c] = await tx
    .select({ id: s.communities.id })
    .from(s.communities)
    .where(and(eq(s.communities.creatorId, creatorId), eq(s.communities.status, "active")))
    .orderBy(asc(s.communities.createdAt))
    .limit(1);
  if (!c) return;
  const url = `${ctx.config.APP_URL}/dashboard/account`;
  await notifyCreator(ctx, tx, after, { communityId: c.id, kind, key, data: { ...data, url } });
}

/** Without this, new sales would stop on the day a trial ends and nobody would tell the creator. */
export async function trialReminders(ctx: Ctx): Promise<void> {
  if (!ctx.platformBilling || ctx.config.TRIAL_DAYS === 0) return;
  const now = ctx.now();
  const rows = await ctx.db
    .select({ id: s.creators.id, endsAt: s.creators.trialEndsAt })
    .from(s.creators)
    .where(
      and(
        eq(s.creators.billingStatus, "trialing"),
        isNull(s.creators.billingSubscriptionId),
        gt(s.creators.trialEndsAt, new Date(now.getTime() - 7 * DAY)),
        lte(s.creators.trialEndsAt, new Date(now.getTime() + 3 * DAY)),
      ),
    );
  for (const { id, endsAt } of rows) {
    if (!endsAt) continue;
    const key = `${id}:${endsAt.toISOString()}`;
    await inTx(ctx, (tx, after) =>
      endsAt > now
        ? tellAboutFee(ctx, tx, after, id, "trial_ending", key, { date: formatDate(endsAt) })
        : tellAboutFee(ctx, tx, after, id, "joining_closed", key, { why: "trial" }),
    );
  }
}

export async function startCreatorBilling(ctx: Ctx, creatorId: string): Promise<string | null> {
  const [creator] = await ctx.db.select().from(s.creators).where(eq(s.creators.id, creatorId));
  if (!creator || !ctx.platformBilling) return null;
  const back = `${ctx.config.APP_URL}/dashboard/account`;
  if (
    creator.billingCustomerId &&
    (creator.billingStatus === "active" || creator.billingStatus === "past_due")
  )
    return ctx.platformBilling.createPortalUrl({ customerId: creator.billingCustomerId, returnUrl: back });
  return (
    await ctx.platformBilling.createCheckout({
      creatorId,
      email: creator.email,
      customerId: creator.billingCustomerId,
      successUrl: `${back}?paid=1`,
      cancelUrl: back,
    })
  ).url;
}

/** For the operator: creators whose trial is over and who have not subscribed. */
export async function countLapsedCreators(ctx: Ctx): Promise<number> {
  const rows = await ctx.db
    .select({ id: s.creators.id })
    .from(s.creators)
    .where(
      or(
        eq(s.creators.billingStatus, "canceled"),
        and(
          eq(s.creators.billingStatus, "trialing"),
          isNull(s.creators.billingSubscriptionId),
          lte(s.creators.trialEndsAt, ctx.now()),
        ),
      ),
    );
  return rows.length;
}

const FEE_FRESH = 60 * 60_000;
const FEE_PATIENCE = 1_500;
const fees = new WeakMap<object, { text: string | null; at: number }>();

/**
 * Our monthly price, ready to show, like "$19". Null when it is unknown. Never holds up a page: a
 * slow answer is kept for the next visitor.
 */
export async function platformFee(ctx: Ctx): Promise<string | null> {
  const billing = ctx.platformBilling;
  if (!billing) return null;
  const known = fees.get(billing);
  const now = ctx.now().getTime();
  if (known && Math.abs(now - known.at) < FEE_FRESH) return known.text;
  const asked = billing.getMonthlyPrice().then(
    (p) => {
      const text = p && formatMoney(p.amountMinor, p.currency);
      fees.set(billing, { text, at: now });
      return text;
    },
    (err: unknown) => {
      ctx.log.warn({ err: errorText(err) }, "Could not read our own price");
      return known?.text ?? null;
    },
  );
  const patience = new Promise<string | null>((done) => {
    setTimeout(() => done(known?.text ?? null), FEE_PATIENCE).unref();
  });
  return Promise.race([asked, patience]);
}
