import { addPeriods, DAY, type DomainEvent, nextRenewalAttempt, type Period } from "@rho/core";
import { type DbOrTx, schema as s } from "@rho/db";
import { and, desc, eq, gt, gte, lte, ne, sql } from "drizzle-orm";
import { type AfterCommit, type Ctx, inTx } from "./context.ts";
import { notifyCreator, notifyMember } from "./notify.ts";
import { type AccountRow, audit, lockMembership, type MembershipRow, recalculate, SECRET } from "./store.ts";

/**
 * Writes what a payment provider told us into the ledger. Every branch may run twice, late or out of
 * order. `account` is where the message really came from, never what the message claims.
 */
export async function applyEvent(ctx: Ctx, account: AccountRow, event: DomainEvent): Promise<void> {
  await inTx(ctx, async (tx, after) => {
    switch (event.type) {
      case "payment.succeeded":
        return applyPayment(ctx, tx, after, account, event);
      case "renewal.failed":
        return applyRenewalFailed(ctx, tx, after, account, event);
      case "subscription.changed":
        return applySubscriptionChange(ctx, tx, after, account, event);
      case "payment.refunded":
        return applyRefund(ctx, tx, after, account, event);
      case "dispute.changed":
        return applyDispute(ctx, tx, after, account, event);
    }
  });
}

type EventOf<T extends DomainEvent["type"]> = Extract<DomainEvent, { type: T }>;

/**
 * The membership id travels through the provider and back. A creator controls their own account, so
 * without this check one creator could write access into another creator's community.
 */
async function ownedMembership(
  ctx: Ctx,
  tx: DbOrTx,
  account: AccountRow,
  membershipId: string,
): Promise<MembershipRow | null> {
  if (!/^[0-9a-f-]{36}$/i.test(membershipId)) return null;
  const m = await lockMembership(tx, membershipId);
  if (!m) return null;
  if (m.paymentAccountId === account.id) return m;
  const [c] = await tx.select().from(s.communities).where(eq(s.communities.id, m.communityId));
  if (c?.paymentAccountId === account.id) return m;
  const [offered] = await tx
    .select({ id: s.checkouts.id })
    .from(s.checkouts)
    .where(and(eq(s.checkouts.membershipId, m.id), eq(s.checkouts.paymentAccountId, account.id)))
    .limit(1);
  if (offered) return m;
  ctx.log.warn(
    { accountId: account.id, membershipId },
    "Ignored a payment message for a membership of another account",
  );
  return null;
}

async function applyPayment(
  ctx: Ctx,
  tx: DbOrTx,
  after: AfterCommit,
  account: AccountRow,
  e: EventOf<"payment.succeeded">,
): Promise<void> {
  const m = await ownedMembership(ctx, tx, account, e.membershipId);
  if (!m) return;
  const now = ctx.now();
  const [known] = await tx
    .select({ id: s.payments.id })
    .from(s.payments)
    .where(
      and(
        eq(s.payments.provider, e.provider),
        eq(s.payments.accountKey, account.id),
        eq(s.payments.providerPaymentId, e.providerPaymentId),
      ),
    );
  if (known) return;

  const terms = await matchTerms(tx, account, m, e);
  if (!terms) {
    await audit(tx, now, {
      communityId: m.communityId,
      membershipId: m.id,
      actor: "provider",
      action: "payment_not_matched",
      reason: "The amount or currency does not match what was offered.",
      detail: {
        provider: e.provider,
        payment: e.providerPaymentId,
        amount: e.amountMinor,
        currency: e.currency,
      },
    });
    await notifyCreator(ctx, tx, after, {
      communityId: m.communityId,
      kind: "payment_not_matched",
      key: `${account.id}:${e.providerPaymentId}`,
      data: { payment: e.providerPaymentId, amount: e.amountMinor, currency: e.currency },
    });
    return;
  }

  const isPurchase = e.kind !== "renewal";
  const isRenewing = e.kind !== "fixed";
  // Two purchases can arrive in the wrong order. The newest one decides what renews.
  const isOldNews = isPurchase && (await hasNewerPurchase(tx, m.id, e.occurredAt));
  let anchor = m.billingAnchor;
  let start = e.periodStart;
  let end = e.periodEnd;
  if (!start || !end) {
    if (e.kind === "renewal" && anchor && m.paidThrough) {
      start = m.paidThrough;
      end = nextFromAnchor(anchor, terms.period, m.paidThrough);
      if (end <= e.occurredAt) {
        // Collected so late that this period is already over. They get a whole one from today.
        start = e.occurredAt;
        end = addPeriods(start, terms.period);
        anchor = start;
      }
    } else {
      // Buying another pass early adds to the time that is left.
      const paidAhead = m.paidThrough && m.paidThrough > e.occurredAt && m.desired === "in";
      start = paidAhead && m.paidThrough ? m.paidThrough : e.occurredAt;
      end = addPeriods(start, terms.period);
      anchor = start;
    }
  } else if (e.kind === "first") anchor = start;

  const inserted = await tx
    .insert(s.payments)
    .values({
      membershipId: m.id,
      communityId: m.communityId,
      planId: terms.planId,
      provider: e.provider,
      accountKey: account.id,
      providerPaymentId: e.providerPaymentId,
      kind: e.kind,
      amountMinor: e.amountMinor,
      currency: e.currency.toUpperCase(),
      periodStart: start,
      periodEnd: end,
      occurredAt: e.occurredAt,
    })
    .onConflictDoNothing()
    .returning({ id: s.payments.id });
  if (inserted.length === 0) return;

  const change: Partial<MembershipRow> = {
    chargeAttempts: 0,
    lastRenewalError: null,
    paymentUpdateUrl: null,
    needsDecision: false,
    holdUntil: null,
  };
  if (!isPurchase) change.billingAnchor = anchor;
  if (!isOldNews) Object.assign(change, { paymentAccountId: account.id, planId: terms.planId });
  if (isPurchase && !isOldNews) {
    Object.assign(change, {
      planKind: isRenewing ? "renewing" : "fixed",
      priceMinor: terms.amountMinor,
      priceCurrency: terms.currency,
      periodUnit: terms.period.unit,
      periodCount: terms.period.count,
      billingAnchor: anchor,
      billingEmail: terms.email,
      billingEndRequestedAt: null,
      billingEndedAt: null,
      billingEndRetryAt: null,
    } satisfies Partial<MembershipRow>);
  }
  // Two checkouts paid close together. Only one may go on, so nobody is charged for both.
  const running = m.autoRenew && !m.billingEndedAt ? m.subscriptionId : null;
  const surplus = isOldNews ? (e.subscriptionId ?? null) : isPurchase ? running : null;
  if (surplus && surplus !== (isOldNews ? m.subscriptionId : e.subscriptionId)) {
    change.extraSubscriptionIds = [...new Set([...m.extraSubscriptionIds, surplus])];
    if (surplus === m.subscriptionId) change.subscriptionId = null;
    after.send("end-billing", { membershipId: m.id });
    if (m.desired === "in")
      await notifyCreator(ctx, tx, after, {
        communityId: m.communityId,
        membershipId: m.id,
        kind: "paid_twice",
        key: `${m.id}:${e.providerPaymentId}`,
        data: { amount: e.amountMinor, currency: e.currency },
      });
  }
  // A last renewal of a subscription we are ending must not bring it back.
  const isCurrent = isPurchase ? !isOldNews : m.planKind !== "fixed" && !isSurplus(m, e.subscriptionId);
  if (isCurrent) {
    if (e.subscriptionId) change.subscriptionId = e.subscriptionId;
    if (e.customerId) change.customerId = e.customerId;
    if (e.authorization) change.authorizationEnc = ctx.vault.encrypt(e.authorization, SECRET.authorization);
  }

  let autoRenew = m.autoRenew;
  if (isPurchase && !isOldNews && (!m.autoRenewChangedAt || e.occurredAt >= m.autoRenewChangedAt)) {
    autoRenew = isRenewing;
    change.autoRenew = autoRenew;
    change.autoRenewChangedAt = e.occurredAt;
  }
  const selfManaged = ctx.payments[e.provider]?.selfManagedRenewals ?? false;
  // A card that cannot be charged again still gives its period, but it cannot renew.
  const canCharge = !selfManaged || Boolean(e.authorization ?? m.authorizationEnc);
  if (!canCharge && autoRenew) {
    autoRenew = false;
    change.autoRenew = false;
  }
  const paidThrough = m.paidThrough && m.paidThrough > end ? m.paidThrough : end;
  change.nextChargeAt = selfManaged && autoRenew ? paidThrough : null;
  await tx.update(s.memberships).set(change).where(eq(s.memberships.id, m.id));

  if (terms.checkoutId)
    await tx.update(s.checkouts).set({ completedAt: now }).where(eq(s.checkouts.id, terms.checkoutId));
  await audit(tx, now, {
    communityId: m.communityId,
    membershipId: m.id,
    actor: "provider",
    action: e.kind === "renewal" ? "renewal_paid" : "payment_received",
    detail: { provider: e.provider, amount: e.amountMinor, currency: e.currency, until: end.toISOString() },
  });
  await applyWaitingAdjustments(ctx, tx, after, account, e.providerPaymentId);
  const saved = await recalculate(ctx, tx, after, m.id);
  // New members hear "you are in". Telegram's bot answers every payment itself.
  if (isPurchase && m.desired === "in" && m.actual === "in" && e.provider !== "stars")
    await notifyMember(ctx, tx, after, {
      membershipId: m.id,
      kind: "paid_again",
      key: `${account.id}:${e.providerPaymentId}`,
    });
  if (saved?.desired === "out" && (saved.desiredReason === "banned" || saved.desiredReason === "disputed")) {
    // They were blocked while the payment page was open. They do not get in, so nothing may renew.
    await requestBillingEnd(ctx, tx, after, saved);
    await notifyCreator(ctx, tx, after, {
      communityId: m.communityId,
      membershipId: m.id,
      kind: "paid_while_blocked",
      key: `${account.id}:${e.providerPaymentId}`,
      data: { amount: e.amountMinor, currency: e.currency },
    });
  }
}

const isSurplus = (m: MembershipRow, subscriptionId: string | undefined) =>
  subscriptionId !== undefined && m.extraSubscriptionIds.includes(subscriptionId);

async function hasNewerPurchase(tx: DbOrTx, membershipId: string, than: Date): Promise<boolean> {
  const [newer] = await tx
    .select({ id: s.payments.id })
    .from(s.payments)
    .where(
      and(
        eq(s.payments.membershipId, membershipId),
        sql`${s.payments.kind} in ('first', 'fixed')`,
        gt(s.payments.occurredAt, than),
      ),
    )
    .limit(1);
  return Boolean(newer);
}

interface Terms {
  email: string | null;
  planId: string | null;
  checkoutId: string | null;
  amountMinor: number;
  currency: string;
  period: Period;
}

/**
 * First payments must match an offer we made. Renewals must match the price the member agreed to.
 * More money than expected is fine (tax may be added), less is not.
 */
async function matchTerms(
  tx: DbOrTx,
  account: AccountRow,
  m: MembershipRow,
  e: EventOf<"payment.succeeded">,
): Promise<Terms | null> {
  const paid = Math.max(e.amountMinor, e.worthMinor ?? 0);
  const enough = (amount: number, currency: string) =>
    paid >= amount && e.currency.toUpperCase() === currency.toUpperCase();
  if (e.kind === "renewal") {
    if (m.priceMinor !== null && m.priceCurrency && m.periodUnit && m.periodCount) {
      if (!enough(m.priceMinor, m.priceCurrency)) return null;
      return {
        email: m.billingEmail,
        planId: m.planId,
        checkoutId: null,
        amountMinor: m.priceMinor,
        currency: m.priceCurrency,
        period: { unit: m.periodUnit, count: m.periodCount },
      };
    }
    // The renewal arrived before the first payment did. Fall through and match the offer.
  }
  const offers = await tx
    .select()
    .from(s.checkouts)
    .where(and(eq(s.checkouts.membershipId, m.id), eq(s.checkouts.paymentAccountId, account.id)))
    .orderBy(desc(s.checkouts.createdAt))
    .limit(50);
  const wanted = e.kind === "fixed" ? "fixed" : "renewing";
  // Several payment pages can be open at once, and old ones stay payable. What the payment itself says
  // comes first, then the price. Falling back to the dearest offer never gives less than was paid for.
  const rank = (o: (typeof offers)[number]) => [
    o.reference === e.providerPaymentId ? 1 : 0,
    e.planId !== undefined && o.planId === e.planId ? 1 : 0,
    o.amountMinor === paid ? 1 : 0,
    o.amountMinor,
    o.completedAt ? 0 : 1,
    o.createdAt.getTime(),
  ];
  const offer = offers
    .filter((o) => o.kind === wanted && enough(o.amountMinor, o.currency))
    .map((o) => ({ o, rank: rank(o) }))
    .sort((a, b) => {
      const i = a.rank.findIndex((value, at) => value !== b.rank[at]);
      return i < 0 ? 0 : (b.rank[i] ?? 0) - (a.rank[i] ?? 0);
    })[0]?.o;
  if (!offer) return null;
  return {
    email: offer.email,
    planId: offer.planId,
    checkoutId: offer.id,
    amountMinor: offer.amountMinor,
    currency: offer.currency,
    period: { unit: offer.periodUnit, count: offer.periodCount },
  };
}

function nextFromAnchor(anchor: Date, period: Period, after: Date): Date {
  for (let n = 1; n < 5000; n++) {
    const end = addPeriods(anchor, period, n);
    if (end > after) return end;
  }
  return addPeriods(after, period);
}

async function applyRenewalFailed(
  ctx: Ctx,
  tx: DbOrTx,
  after: AfterCommit,
  account: AccountRow,
  e: EventOf<"renewal.failed">,
): Promise<void> {
  const m = await ownedMembership(ctx, tx, account, e.membershipId);
  if (!m?.paidThrough || !m.autoRenew) return;
  // An old failure, already followed by a payment.
  if (m.paidThrough.getTime() > e.occurredAt.getTime() + DAY) return;
  if (m.chargeAttempts > 0) {
    // The same unpaid bill, reported again. Counting it would use up the tries we still have.
    await tx
      .update(s.memberships)
      .set({ lastRenewalError: e.reason.slice(0, 300), paymentUpdateUrl: e.updateUrl ?? m.paymentUpdateUrl })
      .where(eq(s.memberships.id, m.id));
    return;
  }
  await noteFailedRenewal(ctx, tx, after, m, e.reason, e.updateUrl);
}

export async function noteFailedRenewal(
  ctx: Ctx,
  tx: DbOrTx,
  after: AfterCommit,
  m: MembershipRow,
  reason: string,
  updateUrl?: string,
): Promise<void> {
  if (!m.paidThrough) return;
  const now = ctx.now();
  const [c] = await tx.select().from(s.communities).where(eq(s.communities.id, m.communityId));
  const attempts = m.chargeAttempts + 1;
  let next = nextRenewalAttempt(m.paidThrough, attempts, c?.renewalWindowHours);
  if (next && next <= now) next = new Date(now.getTime() + 60_000);
  await tx
    .update(s.memberships)
    .set({
      chargeAttempts: attempts,
      nextChargeAt: next,
      lastRenewalError: reason.slice(0, 300),
      paymentUpdateUrl: updateUrl ?? m.paymentUpdateUrl,
    })
    .where(eq(s.memberships.id, m.id));
  await audit(tx, now, {
    communityId: m.communityId,
    membershipId: m.id,
    actor: "provider",
    action: "renewal_failed",
    reason,
    detail: { attempt: attempts },
  });
  await notifyMember(ctx, tx, after, {
    membershipId: m.id,
    kind: "renewal_failed",
    key: `${m.id}:${m.paidThrough.toISOString()}`,
  });
}

async function applySubscriptionChange(
  ctx: Ctx,
  tx: DbOrTx,
  after: AfterCommit,
  account: AccountRow,
  e: EventOf<"subscription.changed">,
): Promise<void> {
  const m = await ownedMembership(ctx, tx, account, e.membershipId);
  if (!m) return;
  // News about an old subscription must not touch the one that replaced it.
  if (e.subscriptionId && m.subscriptionId && e.subscriptionId !== m.subscriptionId) return;
  if (isSurplus(m, e.subscriptionId) || (e.autoRenew && m.planKind === "fixed")) return;
  if (m.autoRenewChangedAt && e.occurredAt < m.autoRenewChangedAt) return;
  if (m.autoRenew === e.autoRenew) return;
  // We ended it ourselves, and our own flags already say what should happen next.
  if (!e.autoRenew && m.billingEndedAt) return;
  // We already asked the provider to stop. A late "still active" message does not bring it back.
  if (e.autoRenew && m.billingEndRequestedAt) return;
  await setAutoRenewFlag(ctx, tx, after, m, e.autoRenew, e.occurredAt, "provider");
}

export async function setAutoRenewFlag(
  ctx: Ctx,
  tx: DbOrTx,
  after: AfterCommit,
  m: MembershipRow,
  autoRenew: boolean,
  at: Date,
  actor: "provider" | "member" | "creator" | "system",
): Promise<void> {
  const [account] = m.paymentAccountId
    ? await tx.select().from(s.paymentAccounts).where(eq(s.paymentAccounts.id, m.paymentAccountId))
    : [];
  const selfManaged = account ? (ctx.payments[account.provider]?.selfManagedRenewals ?? false) : false;
  await tx
    .update(s.memberships)
    .set({
      autoRenew,
      autoRenewChangedAt: at,
      nextChargeAt: autoRenew && selfManaged ? m.paidThrough : null,
      chargeAttempts: 0,
    })
    .where(eq(s.memberships.id, m.id));
  await audit(tx, ctx.now(), {
    communityId: m.communityId,
    membershipId: m.id,
    actor,
    action: autoRenew ? "renewal_turned_on" : "renewal_turned_off",
  });
  const saved = await recalculate(ctx, tx, after, m.id);
  if (!autoRenew && saved?.desired === "in" && saved.paidThrough)
    await notifyMember(ctx, tx, after, {
      membershipId: m.id,
      kind: "renewal_off",
      key: `${m.id}:${saved.paidThrough.toISOString()}`,
    });
}

async function findPayment(tx: DbOrTx, account: AccountRow, providerPaymentId: string) {
  const [p] = await tx
    .select()
    .from(s.payments)
    .where(
      and(
        eq(s.payments.provider, account.provider),
        eq(s.payments.accountKey, account.id),
        eq(s.payments.providerPaymentId, providerPaymentId),
      ),
    )
    .for("update");
  return p ?? null;
}

async function applyRefund(
  ctx: Ctx,
  tx: DbOrTx,
  after: AfterCommit,
  account: AccountRow,
  e: EventOf<"payment.refunded">,
): Promise<void> {
  const p = await findPayment(tx, account, e.providerPaymentId);
  if (!p)
    return saveForLater(tx, account, "refund", e.providerPaymentId, e.occurredAt, {
      amount: e.amountRefundedMinor,
      full: e.full,
    });
  const full = e.full || e.amountRefundedMinor >= p.amountMinor;
  const amount = Math.max(p.amountRefundedMinor, e.amountRefundedMinor);
  const becomesRefunded = full && p.status === "succeeded";
  if (!becomesRefunded && amount === p.amountRefundedMinor) return;
  await tx
    .update(s.payments)
    .set({
      amountRefundedMinor: amount,
      ...(becomesRefunded ? { status: "refunded" as const, statusChangedAt: e.occurredAt } : {}),
    })
    .where(eq(s.payments.id, p.id));
  await audit(tx, ctx.now(), {
    communityId: p.communityId,
    membershipId: p.membershipId,
    actor: "provider",
    action: full ? "payment_refunded" : "payment_partly_refunded",
    detail: { payment: p.providerPaymentId, amount, currency: p.currency },
  });
  if (becomesRefunded && p.kind === "fixed") await moveLaterPassesUp(tx, p, e.occurredAt);
  const m = await recalculate(ctx, tx, after, p.membershipId);
  // Do not charge somebody again after giving back their latest payment. Without renewal there is no
  // waiting time either, so they may be out right now.
  const wasLatest = !m?.paidThrough || p.periodEnd > m.paidThrough;
  if (becomesRefunded && m && (m.desired === "out" || wasLatest)) {
    await requestBillingEnd(ctx, tx, after, m);
    await recalculate(ctx, tx, after, m.id);
  }
}

/** Passes bought in advance start when the one before them ends. If that one is refunded, that is now. */
async function moveLaterPassesUp(
  tx: DbOrTx,
  refunded: typeof s.payments.$inferSelect,
  at: Date,
): Promise<void> {
  const from = Math.max(refunded.periodStart.getTime(), at.getTime());
  const unused = refunded.periodEnd.getTime() - from;
  if (unused <= 0) return;
  const earlier = sql`${unused} * interval '1 millisecond'`;
  await tx
    .update(s.payments)
    .set({
      periodStart: sql`${s.payments.periodStart} - ${earlier}`,
      periodEnd: sql`${s.payments.periodEnd} - ${earlier}`,
    })
    .where(
      and(
        eq(s.payments.membershipId, refunded.membershipId),
        ne(s.payments.id, refunded.id),
        eq(s.payments.kind, "fixed"),
        eq(s.payments.status, "succeeded"),
        gte(s.payments.periodStart, refunded.periodEnd),
      ),
    );
}

async function applyDispute(
  ctx: Ctx,
  tx: DbOrTx,
  after: AfterCommit,
  account: AccountRow,
  e: EventOf<"dispute.changed">,
): Promise<void> {
  const p = await findPayment(tx, account, e.providerPaymentId);
  if (!p) return saveForLater(tx, account, "dispute", e.providerPaymentId, e.occurredAt, { state: e.state });
  const isDispute = p.status === "disputed" || p.status === "dispute_lost";
  if (e.state === "open" && p.statusChangedAt && p.statusChangedAt >= e.occurredAt) return;
  const status = e.state === "open" ? "disputed" : e.state === "lost" ? "dispute_lost" : "succeeded";
  if (status === p.status) {
    // "Won" can arrive before "opened". Remember when, so the late "opened" is ignored.
    if (status === "succeeded" && !p.statusChangedAt)
      await tx.update(s.payments).set({ statusChangedAt: e.occurredAt }).where(eq(s.payments.id, p.id));
    return;
  }
  if (e.state === "won" && !isDispute) return;
  if (p.status === "refunded") return;
  await tx.update(s.payments).set({ status, statusChangedAt: e.occurredAt }).where(eq(s.payments.id, p.id));
  await audit(tx, ctx.now(), {
    communityId: p.communityId,
    membershipId: p.membershipId,
    actor: "provider",
    action: `dispute_${e.state}`,
    detail: { payment: p.providerPaymentId },
  });
  const m = await recalculate(ctx, tx, after, p.membershipId);
  if (e.state === "open") {
    if (m) await requestBillingEnd(ctx, tx, after, m);
    await notifyCreator(ctx, tx, after, {
      communityId: p.communityId,
      membershipId: p.membershipId,
      kind: "dispute_opened",
      key: `${p.id}:${e.occurredAt.toISOString()}`,
      data: { amount: p.amountMinor, currency: p.currency },
    });
  }
}

async function saveForLater(
  tx: DbOrTx,
  account: AccountRow,
  kind: "refund" | "dispute",
  paymentId: string,
  occurredAt: Date,
  data: Record<string, unknown>,
): Promise<void> {
  await tx
    .insert(s.pendingAdjustments)
    .values({
      provider: account.provider,
      accountKey: account.id,
      providerPaymentId: paymentId,
      kind,
      occurredAt,
      data,
    })
    .onConflictDoUpdate({
      target: [
        s.pendingAdjustments.provider,
        s.pendingAdjustments.accountKey,
        s.pendingAdjustments.providerPaymentId,
        s.pendingAdjustments.kind,
      ],
      set: { data, occurredAt },
      setWhere: lte(s.pendingAdjustments.occurredAt, occurredAt),
    });
}

async function applyWaitingAdjustments(
  ctx: Ctx,
  tx: DbOrTx,
  after: AfterCommit,
  account: AccountRow,
  providerPaymentId: string,
): Promise<void> {
  const rows = await tx
    .delete(s.pendingAdjustments)
    .where(
      and(
        eq(s.pendingAdjustments.provider, account.provider),
        eq(s.pendingAdjustments.accountKey, account.id),
        eq(s.pendingAdjustments.providerPaymentId, providerPaymentId),
      ),
    )
    .returning();
  for (const r of rows) {
    if (r.kind === "refund") {
      await applyRefund(ctx, tx, after, account, {
        type: "payment.refunded",
        provider: account.provider,
        providerPaymentId,
        amountRefundedMinor: Number(r.data.amount ?? 0),
        full: Boolean(r.data.full),
        occurredAt: r.occurredAt,
      });
    } else {
      await applyDispute(ctx, tx, after, account, {
        type: "dispute.changed",
        provider: account.provider,
        providerPaymentId,
        state: r.data.state as "open" | "won" | "lost",
        occurredAt: r.occurredAt,
      });
    }
  }
}

/** Turns renewal off here, and asks the provider to stop charging. Retried until it works. */
export async function requestBillingEnd(
  ctx: Ctx,
  tx: DbOrTx,
  after: AfterCommit,
  m: MembershipRow,
): Promise<void> {
  const now = ctx.now();
  await tx
    .update(s.memberships)
    .set({
      autoRenew: false,
      autoRenewChangedAt: now,
      nextChargeAt: null,
      ...(m.subscriptionId && !m.billingEndedAt
        ? { billingEndRequestedAt: m.billingEndRequestedAt ?? now }
        : {}),
    })
    .where(eq(s.memberships.id, m.id));
  if (m.subscriptionId && !m.billingEndedAt) after.send("end-billing", { membershipId: m.id });
}
