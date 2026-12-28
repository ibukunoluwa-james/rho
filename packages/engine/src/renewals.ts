import { schema as s } from "@rho/db";
import { and, eq, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import { type Ctx, errorText, inTx, untilNoneSkipped } from "./context.ts";
import { applyEvent, noteFailedRenewal } from "./ledger.ts";
import { audit, billingRef, lockMembership } from "./store.ts";

/** Collects renewals that our worker is responsible for, and tries failed ones again. */
export async function collectDueRenewals(ctx: Ctx, limit = 500): Promise<number> {
  const now = ctx.now();
  // Moving the date first means a crash causes a second look, not a second charge: the provider
  // recognises the repeated key.
  const lease = new Date(now.getTime() + 10 * 60_000);
  const m = s.memberships;
  const isDue = and(
    isNotNull(m.nextChargeAt),
    lte(m.nextChargeAt, now),
    eq(m.autoRenew, true),
    eq(m.desired, "in"),
  );
  const due = () => ctx.db.select({ id: m.id }).from(m).where(isDue);
  return untilNoneSkipped(
    async () => {
      const picked = due().orderBy(m.nextChargeAt).limit(limit).for("update", { skipLocked: true });
      const rows = await ctx.db
        .update(m)
        .set({ nextChargeAt: lease })
        .where(inArray(m.id, picked))
        .returning({ id: m.id });
      await collectAll(
        ctx,
        rows.map((r) => r.id),
      );
      return rows.length;
    },
    async () => (await due().limit(1)).length > 0,
  );
}

async function collectAll(ctx: Ctx, ids: string[]): Promise<void> {
  const worker = async () => {
    for (let id = ids.shift(); id; id = ids.shift()) {
      try {
        await collectOne(ctx, id);
      } catch (err) {
        ctx.log.warn(
          { membershipId: id, err: errorText(err) },
          "Could not collect a renewal, will try again",
        );
      }
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
}

/**
 * Tries to collect one renewal. `late` also accepts a member whose renewal window is over: when our
 * own server was off for that long, nobody has asked for the money yet.
 */
export async function collectOne(
  ctx: Ctx,
  membershipId: string,
  opts: { late?: boolean } = {},
): Promise<void> {
  const [m] = await ctx.db.select().from(s.memberships).where(eq(s.memberships.id, membershipId));
  if (
    !m?.paidThrough ||
    !m.autoRenew ||
    (m.desired !== "in" && !opts.late) ||
    m.priceMinor === null ||
    !m.priceCurrency
  )
    return;
  if (m.paidThrough > ctx.now()) {
    await ctx.db.update(s.memberships).set({ nextChargeAt: m.paidThrough }).where(eq(s.memberships.id, m.id));
    return;
  }
  const ref = await billingRef(ctx, m);
  const provider = ref ? ctx.payments[ref.account.provider] : undefined;
  if (!ref || !provider) return;
  const result = await provider.collectRenewal({
    ...ref,
    amountMinor: m.priceMinor,
    currency: m.priceCurrency,
    idempotencyKey: `${m.id}:${m.paidThrough.getTime()}:${m.chargeAttempts}`,
  });
  if (result.ok) {
    const [account] = await ctx.db
      .select()
      .from(s.paymentAccounts)
      .where(eq(s.paymentAccounts.id, ref.account.id));
    if (account) await applyEvent(ctx, account, result.event);
    return;
  }
  await inTx(ctx, async (tx, after) => {
    const fresh = await lockMembership(tx, m.id);
    // Paid, cancelled or already noted by a webhook while we were asking.
    if (
      !fresh?.autoRenew ||
      fresh.paidThrough?.getTime() !== m.paidThrough?.getTime() ||
      fresh.chargeAttempts !== m.chargeAttempts
    )
      return;
    if (result.pending) {
      await tx
        .update(s.memberships)
        .set({ nextChargeAt: new Date(ctx.now().getTime() + 30 * 60_000) })
        .where(eq(s.memberships.id, m.id));
      return;
    }
    await noteFailedRenewal(ctx, tx, after, fresh, result.reason, result.updateUrl);
  });
}

/** Tells the provider to stop charging and cancels unpaid invoices. */
export async function endBilling(ctx: Ctx, membershipId: string): Promise<void> {
  const [m] = await ctx.db.select().from(s.memberships).where(eq(s.memberships.id, membershipId));
  if (!m) return;
  const ref = await billingRef(ctx, m);
  const provider = ref ? ctx.payments[ref.account.provider] : undefined;
  const now = ctx.now();
  if (ref && provider) {
    for (const extra of m.extraSubscriptionIds) {
      try {
        await provider.endSubscription({ ...ref, subscriptionId: extra });
      } catch (err) {
        ctx.log.warn(
          { membershipId, err: errorText(err) },
          "Could not stop a second subscription yet, will try again",
        );
        continue;
      }
      await ctx.db
        .update(s.memberships)
        .set({ extraSubscriptionIds: sql`${s.memberships.extraSubscriptionIds} - ${extra}::text` })
        .where(eq(s.memberships.id, m.id));
    }
  }
  if (!m.billingEndRequestedAt || m.billingEndedAt) return;
  if (ref && provider) {
    try {
      await provider.endSubscription(ref);
    } catch (err) {
      await ctx.db
        .update(s.memberships)
        .set({ billingEndRetryAt: new Date(now.getTime() + 15 * 60_000) })
        .where(eq(s.memberships.id, m.id));
      ctx.log.warn({ membershipId, err: errorText(err) }, "Could not stop billing yet, will try again");
      return;
    }
  }
  await ctx.db.transaction(async (tx) => {
    // They may have paid again with a new subscription in the meantime.
    const done = await tx
      .update(s.memberships)
      .set({ billingEndedAt: now, billingEndRetryAt: null })
      .where(
        and(
          eq(s.memberships.id, m.id),
          m.subscriptionId
            ? eq(s.memberships.subscriptionId, m.subscriptionId)
            : isNull(s.memberships.subscriptionId),
          isNotNull(s.memberships.billingEndRequestedAt),
        ),
      )
      .returning({ id: s.memberships.id });
    if (done.length > 0)
      await audit(tx, now, {
        communityId: m.communityId,
        membershipId: m.id,
        actor: "system",
        action: "billing_stopped",
      });
  });
}

export async function sweepBillingEnds(ctx: Ctx): Promise<number> {
  const now = ctx.now();
  const rows = await ctx.db
    .select({ id: s.memberships.id })
    .from(s.memberships)
    .where(
      or(
        sql`jsonb_array_length(${s.memberships.extraSubscriptionIds}) > 0`,
        and(
          isNotNull(s.memberships.billingEndRequestedAt),
          isNull(s.memberships.billingEndedAt),
          or(isNull(s.memberships.billingEndRetryAt), lte(s.memberships.billingEndRetryAt, now)),
          lte(s.memberships.billingEndRequestedAt, new Date(now.getTime() - 60_000)),
        ),
      ),
    )
    .limit(500);
  for (const r of rows) await ctx.queue.send("end-billing", { membershipId: r.id });
  return rows.length;
}
