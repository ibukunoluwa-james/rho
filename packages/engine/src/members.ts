import { DAY, PermanentError } from "@rho/core";
import { type DbOrTx, schema as s } from "@rho/db";
import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  gte,
  ilike,
  isNotNull,
  isNull,
  lt,
  lte,
  max,
  ne,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { markInside, markOutside } from "./access.ts";
import { ownCommunity, UserError } from "./communities.ts";
import { type Ctx, inTx } from "./context.ts";
import { applyEvent, requestBillingEnd, setAutoRenewFlag } from "./ledger.ts";
import { notifyMember } from "./notify.ts";
import { accountRef, audit, billingRef, lockMembership, type MembershipRow, recalculate } from "./store.ts";

export const MEMBER_FILTERS = [
  "all",
  "active",
  "ending",
  "payment_failed",
  "not_in",
  "left",
  "removed",
  "attention",
] as const;
export type MemberFilter = (typeof MEMBER_FILTERS)[number];

export interface MemberListItem {
  id: string;
  name: string | null;
  email: string | null;
  username: string | null;
  externalUserId: string;
  planName: string | null;
  status: MemberStatusLabel;
  paidThrough: Date | null;
  removeAt: Date | null;
  autoRenew: boolean;
  accessError: string | null;
  needsDecision: boolean;
  joinedAt: Date | null;
  removedAt: Date | null;
}
export type MemberStatusLabel =
  | "active"
  | "ending"
  | "payment_failed"
  | "not_in"
  | "left"
  | "removing"
  | "removed"
  | "blocked"
  | "never_paid";

/** Some problems only the member can fix. Their text speaks to the member, so creators get their own. */
function errorForCreator(m: Pick<MembershipRow, "accessError" | "accessErrorCode">): string | null {
  switch (m.accessErrorCode) {
    case "needs_sign_in":
      return "Their Discord sign-in has expired. They have to sign in again on their status page. We told them.";
    case "server_limit":
      return "They are in as many servers as Discord allows. They have to leave one first. We told them.";
    default:
      return m.accessError;
  }
}

/**
 * Paid and was inside, but went away on their own. We wait for them and never pull them back in.
 * Somebody who was removed and paid again was inside once too, but they went out before the access
 * they have now, not after.
 */
export const leftByThemselves = (
  m: Pick<MembershipRow, "desired" | "actual" | "waitingFor" | "joinedAt" | "removedAt" | "accessGrantedAt">,
): boolean =>
  m.desired === "in" &&
  m.actual !== "in" &&
  m.waitingFor === "member" &&
  m.joinedAt !== null &&
  !(m.removedAt && m.accessGrantedAt && m.removedAt < m.accessGrantedAt);

const endingSoon = (now: Date) => new Date(now.getTime() + 7 * DAY);

export function statusOf(
  m: Pick<
    MembershipRow,
    | "desired"
    | "actual"
    | "autoRenew"
    | "banned"
    | "lastRenewalError"
    | "desiredReason"
    | "removeAt"
    | "waitingFor"
    | "joinedAt"
    | "removedAt"
    | "accessGrantedAt"
  >,
  now: Date,
): MemberStatusLabel {
  if (m.banned) return "blocked";
  if (m.desired === "out")
    return m.actual !== "out" ? "removing" : m.desiredReason === "never_paid" ? "never_paid" : "removed";
  if (m.actual !== "in") return leftByThemselves(m) ? "left" : "not_in";
  if (m.lastRenewalError) return "payment_failed";
  if (!m.autoRenew && m.removeAt && m.removeAt <= endingSoon(now)) return "ending";
  return "active";
}

function filterSql(ctx: Ctx, filter: MemberFilter): SQL | undefined {
  const m = s.memberships;
  const now = ctx.now();
  const wentOutBefore = lt(m.removedAt, m.accessGrantedAt);
  const missing = and(
    eq(m.desired, "in"),
    ne(m.actual, "in"),
    lt(m.accessGrantedAt, new Date(now.getTime() - 10 * 60_000)),
    // Not those who left by themselves. Every part is spelled out, because NULL is not "no" in SQL.
    or(isNull(m.waitingFor), ne(m.waitingFor, "member"), isNull(m.joinedAt), wentOutBefore),
  );
  switch (filter) {
    case "all":
      return or(ne(m.desiredReason, "never_paid"), eq(m.banned, true));
    case "active":
      return and(eq(m.desired, "in"), eq(m.actual, "in"));
    case "ending":
      return and(
        eq(m.desired, "in"),
        eq(m.autoRenew, false),
        isNotNull(m.removeAt),
        lte(m.removeAt, endingSoon(now)),
      );
    case "payment_failed":
      return and(eq(m.desired, "in"), isNotNull(m.lastRenewalError));
    case "not_in":
      return missing;
    case "left":
      return and(
        eq(m.desired, "in"),
        ne(m.actual, "in"),
        eq(m.waitingFor, "member"),
        isNotNull(m.joinedAt),
        or(isNull(m.removedAt), isNull(m.accessGrantedAt), gte(m.removedAt, m.accessGrantedAt)),
      );
    case "removed":
      return and(eq(m.desired, "out"), eq(m.actual, "out"), ne(m.desiredReason, "never_paid"));
    case "attention":
      return or(eq(m.needsDecision, true), isNotNull(m.accessErrorCode), missing);
  }
}

export async function listMembers(
  ctx: Ctx,
  creatorId: string,
  communityId: string,
  q: { filter?: MemberFilter; search?: string; page?: number; pageSize?: number; createdBefore?: Date } = {},
): Promise<{ items: MemberListItem[]; total: number }> {
  const c = await ownCommunity(ctx, creatorId, communityId);
  const pageSize = Math.min(200, q.pageSize ?? 50);
  const term = q.search?.trim().slice(0, 100);
  const like = term ? `%${term.replace(/[\\%_]/g, "\\$&")}%` : null;
  const where = and(
    eq(s.memberships.communityId, c.id),
    filterSql(ctx, q.filter ?? "all"),
    q.createdBefore ? lte(s.memberships.createdAt, q.createdBefore) : undefined,
    like
      ? or(
          ilike(s.members.name, like),
          ilike(s.members.email, like),
          ilike(s.identities.username, like),
          eq(s.identities.externalUserId, term ?? ""),
        )
      : undefined,
  );
  const base = ctx.db
    .select({ m: s.memberships, member: s.members, identity: s.identities, planName: s.plans.name })
    .from(s.memberships)
    .innerJoin(s.members, eq(s.members.id, s.memberships.memberId))
    .innerJoin(s.identities, eq(s.identities.id, s.memberships.identityId))
    .leftJoin(s.plans, eq(s.plans.id, s.memberships.planId))
    .where(where);
  const order =
    q.filter === "removed"
      ? [desc(s.memberships.removedAt)]
      : q.filter === "ending" || q.filter === "payment_failed"
        ? [asc(s.memberships.removeAt)]
        : [desc(s.memberships.createdAt)];
  const rows = await base
    .orderBy(...order, s.memberships.id)
    .limit(pageSize)
    .offset(Math.max(0, (q.page ?? 1) - 1) * pageSize);
  const [t] = await ctx.db
    .select({ n: count() })
    .from(s.memberships)
    .innerJoin(s.members, eq(s.members.id, s.memberships.memberId))
    .innerJoin(s.identities, eq(s.identities.id, s.memberships.identityId))
    .where(where);
  return {
    total: t?.n ?? 0,
    items: rows.map(({ m, member, identity, planName }) => ({
      id: m.id,
      name: member.name,
      email: member.email,
      username: identity.username,
      externalUserId: identity.externalUserId,
      planName,
      status: statusOf(m, ctx.now()),
      paidThrough: m.paidThrough,
      removeAt: m.removeAt,
      autoRenew: m.autoRenew,
      accessError: errorForCreator(m),
      needsDecision: m.needsDecision,
      joinedAt: m.joinedAt,
      removedAt: m.removedAt,
    })),
  };
}

export async function countByFilter(
  ctx: Ctx,
  creatorId: string,
  communityId: string,
): Promise<Record<MemberFilter, number>> {
  const c = await ownCommunity(ctx, creatorId, communityId);
  const columns = Object.fromEntries(
    MEMBER_FILTERS.map((f) => [
      f,
      sql<number>`count(*) filter (where ${filterSql(ctx, f) ?? sql`true`})`.mapWith(Number),
    ]),
  ) as Record<MemberFilter, SQL.Aliased<number> | SQL<number>>;
  const [row] = await ctx.db.select(columns).from(s.memberships).where(eq(s.memberships.communityId, c.id));
  return row as unknown as Record<MemberFilter, number>;
}

export async function getMember(ctx: Ctx, creatorId: string, communityId: string, membershipId: string) {
  const c = await ownCommunity(ctx, creatorId, communityId);
  const m = await ownMembership(ctx, c.id, membershipId);
  const [who] = await ctx.db
    .select({
      member: s.members,
      identity: {
        id: s.identities.id,
        platform: s.identities.platform,
        externalUserId: s.identities.externalUserId,
        username: s.identities.username,
      },
    })
    .from(s.members)
    .innerJoin(s.identities, eq(s.identities.id, m.identityId))
    .where(eq(s.members.id, m.memberId));
  const [plan] = m.planId ? await ctx.db.select().from(s.plans).where(eq(s.plans.id, m.planId)) : [];
  const payments = await ctx.db
    .select()
    .from(s.payments)
    .where(eq(s.payments.membershipId, m.id))
    .orderBy(desc(s.payments.occurredAt))
    .limit(200);
  const history = await ctx.db
    .select()
    .from(s.auditLog)
    .where(eq(s.auditLog.membershipId, m.id))
    .orderBy(desc(s.auditLog.id))
    .limit(200);
  const [exemption] = who
    ? await ctx.db
        .select()
        .from(s.exemptions)
        .where(
          and(
            eq(s.exemptions.communityId, c.id),
            eq(s.exemptions.externalUserId, who.identity.externalUserId),
          ),
        )
    : [];
  // The saved card authorisation never leaves the engine.
  const { authorizationEnc: _card, ...membership } = m;
  return {
    community: c,
    membership,
    status: statusOf(m, ctx.now()),
    member: who?.member ?? null,
    identity: who?.identity ?? null,
    plan: plan ?? null,
    payments,
    history,
    exemption: exemption ?? null,
  };
}

async function ownMembership(ctx: Ctx, communityId: string, membershipId: string): Promise<MembershipRow> {
  if (!/^[0-9a-f-]{36}$/i.test(membershipId)) throw new UserError("This member does not exist.", "not_found");
  const [m] = await ctx.db
    .select()
    .from(s.memberships)
    .where(and(eq(s.memberships.id, membershipId), eq(s.memberships.communityId, communityId)));
  if (!m) throw new UserError("This member does not exist.", "not_found");
  return m;
}

/* ------------------------------------------------------------ creator actions */

/** Where extra days would start: after the time that is left, or now. */
function endOfExtra(m: MembershipRow, days: number, now: Date): { start: Date; end: Date } {
  const start = m.paidThrough && m.paidThrough > now && m.desired === "in" ? m.paidThrough : now;
  return { start, end: new Date(start.getTime() + days * DAY) };
}

/**
 * Somebody who renews is charged later by as many days. Otherwise the old charge date comes first,
 * the new month covers the extra days, and the gift is worth nothing.
 */
async function moveCharge(ctx: Ctx, m: MembershipRow, to: Date): Promise<void> {
  const running = m.desired === "in" && m.paidThrough !== null && m.paidThrough > ctx.now();
  if (!m.autoRenew || m.planKind !== "renewing" || !running) return;
  const ref = await billingRef(ctx, m);
  const provider = ref ? ctx.payments[ref.account.provider] : undefined;
  if (!ref || !provider || provider.selfManagedRenewals) return;
  if (!provider.moveNextCharge)
    throw new UserError(
      "Telegram charges on a fixed day, so extra days would be lost. Give a free place instead.",
      "fixed_charge_day",
    );
  await askProvider(() => provider.moveNextCharge?.(ref, to));
}

/** Before anything is saved, so a provider that is down leaves everything as it was. */
async function askProvider(call: () => Promise<void> | undefined): Promise<void> {
  try {
    await call();
  } catch (err) {
    if (err instanceof PermanentError) throw new UserError(err.userMessage, err.code);
    throw new UserError(
      "The payment provider is not answering, so nothing was changed. Please try again in a minute.",
      "provider_down",
    );
  }
}

/** Gives extra days, on top of the time that is left. */
export async function extendMember(
  ctx: Ctx,
  creatorId: string,
  communityId: string,
  membershipId: string,
  days: number,
  note?: string,
): Promise<void> {
  const c = await ownCommunity(ctx, creatorId, communityId);
  const before = await ownMembership(ctx, c.id, membershipId);
  if (!Number.isInteger(days) || days < 1 || days > 3650)
    throw new UserError("Please enter between 1 and 3650 days.");
  if (before.banned) throw new UserError("Unblock this member first.");
  await moveCharge(ctx, before, endOfExtra(before, days, ctx.now()).end);
  await inTx(ctx, async (tx, after) => {
    const m = await lockMembership(tx, membershipId);
    if (!m) return;
    if (m.banned) throw new UserError("Unblock this member first.");
    const now = ctx.now();
    const { start, end } = endOfExtra(m, days, now);
    await grant(ctx, tx, m, start, end, "grant", note);
    // Where we charge the card ourselves, the next charge moves along here.
    const moves = m.autoRenew && m.planKind === "renewing" && (await chargedByUs(ctx, tx, m));
    await tx
      .update(s.memberships)
      .set({
        needsDecision: false,
        holdUntil: null,
        ...(moves
          ? { billingAnchor: end, nextChargeAt: end, chargeAttempts: 0, lastRenewalError: null }
          : {}),
      })
      .where(eq(s.memberships.id, m.id));
    await audit(tx, now, {
      communityId: c.id,
      membershipId: m.id,
      actor: "creator",
      action: "extended",
      reason: note,
      detail: { days },
    });
    await recalculate(ctx, tx, after, m.id);
  });
}

async function chargedByUs(ctx: Ctx, tx: Parameters<typeof audit>[0], m: MembershipRow): Promise<boolean> {
  if (!m.paymentAccountId) return false;
  const [a] = await tx.select().from(s.paymentAccounts).where(eq(s.paymentAccounts.id, m.paymentAccountId));
  return a ? (ctx.payments[a.provider]?.selfManagedRenewals ?? false) : false;
}

export async function grant(
  ctx: Ctx,
  tx: Parameters<typeof audit>[0],
  m: MembershipRow,
  start: Date,
  end: Date,
  kind: "grant" | "import",
  note?: string,
): Promise<void> {
  const now = ctx.now();
  await tx
    .insert(s.payments)
    .values({
      membershipId: m.id,
      communityId: m.communityId,
      provider: "manual",
      accountKey: "manual",
      kind,
      note: note?.slice(0, 300) ?? null,
      providerPaymentId: `${kind}:${m.id}:${end.getTime()}:${now.getTime()}`,
      amountMinor: 0,
      currency: m.priceCurrency ?? "USD",
      periodStart: start,
      periodEnd: end,
      // One millisecond ahead, so it still counts right after "remove".
      occurredAt: m.revokedAt && m.revokedAt >= now ? new Date(m.revokedAt.getTime() + 1) : now,
    })
    .onConflictDoNothing();
}

/** Staff, guests and gifts. No end date means for as long as the creator likes. */
export async function setExemption(
  ctx: Ctx,
  creatorId: string,
  communityId: string,
  input: {
    externalUserId: string;
    kind: "staff" | "bot" | "guest" | "gift";
    label?: string | null;
    endsAt?: Date | null;
    /** Also stop the payments of a plan that renews, so a free place is really free. */
    stopRenewal?: boolean;
  },
): Promise<void> {
  const c = await ownCommunity(ctx, creatorId, communityId);
  const externalUserId = input.externalUserId.trim();
  if (!/^\+?[0-9]{3,25}$/.test(externalUserId)) throw new UserError("Please enter the account's numeric ID.");
  const values = { kind: input.kind, label: input.label?.slice(0, 80) ?? null, endsAt: input.endsAt ?? null };
  const theirs = await membershipsOf(ctx.db, c.id, externalUserId);
  const paying = input.stopRenewal ? theirs.filter((m) => m.autoRenew) : [];
  for (const m of paying) {
    const ref = await billingRef(ctx, m);
    const provider = ref ? ctx.payments[ref.account.provider] : undefined;
    if (ref && provider) await askProvider(() => provider.setAutoRenew(ref, false));
  }
  await inTx(ctx, async (tx, after) => {
    await tx
      .insert(s.exemptions)
      .values({ communityId: c.id, externalUserId, createdAt: ctx.now(), ...values })
      .onConflictDoUpdate({ target: [s.exemptions.communityId, s.exemptions.externalUserId], set: values });
    await audit(tx, ctx.now(), {
      communityId: c.id,
      actor: "creator",
      membershipId: theirs[0]?.id,
      action: "exempted",
      reason: input.kind,
      detail: { externalUserId },
    });
    for (const { id } of paying) {
      const m = await lockMembership(tx, id);
      if (m?.autoRenew) await setAutoRenewFlag(ctx, tx, after, m, false, ctx.now(), "creator");
    }
    await recalculateAccount(ctx, tx, after, c.id, externalUserId);
  });
}

export async function removeExemption(
  ctx: Ctx,
  creatorId: string,
  communityId: string,
  externalUserId: string,
): Promise<void> {
  const c = await ownCommunity(ctx, creatorId, communityId);
  const [theirs] = await membershipsOf(ctx.db, c.id, externalUserId);
  await inTx(ctx, async (tx, after) => {
    await tx
      .delete(s.exemptions)
      .where(and(eq(s.exemptions.communityId, c.id), eq(s.exemptions.externalUserId, externalUserId)));
    await audit(tx, ctx.now(), {
      communityId: c.id,
      actor: "creator",
      membershipId: theirs?.id,
      action: "exemption_removed",
      detail: { externalUserId },
    });
    await recalculateAccount(ctx, tx, after, c.id, externalUserId);
  });
}

export async function listExemptions(ctx: Ctx, creatorId: string, communityId: string) {
  const c = await ownCommunity(ctx, creatorId, communityId);
  return ctx.db
    .select()
    .from(s.exemptions)
    .where(eq(s.exemptions.communityId, c.id))
    .orderBy(desc(s.exemptions.createdAt));
}

async function recalculateAccount(
  ctx: Ctx,
  tx: Parameters<typeof audit>[0],
  after: Parameters<typeof recalculate>[2],
  communityId: string,
  externalUserId: string,
): Promise<void> {
  for (const m of await membershipsOf(tx, communityId, externalUserId))
    await recalculate(ctx, tx, after, m.id);
}

async function membershipsOf(
  db: DbOrTx,
  communityId: string,
  externalUserId: string,
): Promise<MembershipRow[]> {
  const rows = await db
    .select({ m: s.memberships })
    .from(s.memberships)
    .innerJoin(s.identities, eq(s.identities.id, s.memberships.identityId))
    .where(and(eq(s.memberships.communityId, communityId), eq(s.identities.externalUserId, externalUserId)));
  return rows.map((r) => r.m);
}

/** Ends the membership now and stops billing. With `block`, the account cannot buy again. */
export async function removeMember(
  ctx: Ctx,
  creatorId: string,
  communityId: string,
  membershipId: string,
  opts: { block?: boolean; reason?: string } = {},
): Promise<void> {
  const c = await ownCommunity(ctx, creatorId, communityId);
  await ownMembership(ctx, c.id, membershipId);
  await inTx(ctx, async (tx, after) => {
    const m = await lockMembership(tx, membershipId);
    if (!m) return;
    const now = ctx.now();
    await tx
      .update(s.memberships)
      .set({ revokedAt: now, banned: opts.block ?? m.banned, needsDecision: false, holdUntil: null })
      .where(eq(s.memberships.id, m.id));
    // An exemption would keep them inside.
    const [i] = await tx.select().from(s.identities).where(eq(s.identities.id, m.identityId));
    if (i)
      await tx
        .delete(s.exemptions)
        .where(and(eq(s.exemptions.communityId, c.id), eq(s.exemptions.externalUserId, i.externalUserId)));
    await audit(tx, now, {
      communityId: c.id,
      membershipId: m.id,
      actor: "creator",
      action: opts.block ? "blocked" : "removed_by_creator",
      reason: opts.reason,
    });
    const updated = await recalculate(ctx, tx, after, m.id);
    if (updated) await requestBillingEnd(ctx, tx, after, updated);
  });
}

export async function unblockMember(
  ctx: Ctx,
  creatorId: string,
  communityId: string,
  membershipId: string,
): Promise<void> {
  const c = await ownCommunity(ctx, creatorId, communityId);
  await ownMembership(ctx, c.id, membershipId);
  await inTx(ctx, async (tx, after) => {
    await tx.update(s.memberships).set({ banned: false }).where(eq(s.memberships.id, membershipId));
    await audit(tx, ctx.now(), { communityId: c.id, membershipId, actor: "creator", action: "unblocked" });
    await recalculate(ctx, tx, after, membershipId);
  });
}

/** Gives the money back. Access ends when the provider confirms the refund. */
export async function refundPayment(
  ctx: Ctx,
  creatorId: string,
  communityId: string,
  membershipId: string,
  paymentId: string,
): Promise<void> {
  const c = await ownCommunity(ctx, creatorId, communityId);
  const m = await ownMembership(ctx, c.id, membershipId);
  const [p] = await ctx.db
    .select()
    .from(s.payments)
    .where(and(eq(s.payments.id, paymentId), eq(s.payments.membershipId, m.id)));
  if (!p || p.provider === "manual") throw new UserError("This payment cannot be refunded here.");
  if (p.status !== "succeeded")
    throw new UserError("This payment was already refunded or is being disputed.");
  const [account] = await ctx.db
    .select()
    .from(s.paymentAccounts)
    .where(eq(s.paymentAccounts.id, p.accountKey));
  const provider = account ? ctx.payments[account.provider] : undefined;
  const ref = await billingRef(ctx, m);
  if (!account || !provider || !ref) throw new UserError("The payment account is no longer connected.");
  await provider.refund({ ...ref, account: accountRef(ctx, account) }, p.providerPaymentId);
  await audit(ctx.db, ctx.now(), {
    communityId: c.id,
    membershipId: m.id,
    actor: "creator",
    action: "refund_requested",
    detail: { payment: p.providerPaymentId },
  });
  // Do not wait for the provider's message. If it arrives later, the ledger already agrees.
  await applyEvent(ctx, account, {
    type: "payment.refunded",
    provider: account.provider,
    providerPaymentId: p.providerPaymentId,
    amountRefundedMinor: p.amountMinor,
    full: true,
    occurredAt: ctx.now(),
  });
}

/** Moves a membership to another account of the same person, for example after they lost the first. */
export async function moveMembership(
  ctx: Ctx,
  creatorId: string,
  communityId: string,
  membershipId: string,
  toMembershipId: string,
): Promise<void> {
  const c = await ownCommunity(ctx, creatorId, communityId);
  const from = await ownMembership(ctx, c.id, membershipId);
  const to = await ownMembership(ctx, c.id, toMembershipId);
  if (from.id === to.id) throw new UserError("Please choose a different account.");
  if (c.platform === "telegram" && from.autoRenew)
    throw new UserError(
      "Telegram ties a renewing plan to the account that pays. Ask the member to turn renewal off first.",
    );
  if (to.desired === "in") throw new UserError("The other account already has a membership.");
  if (to.banned) throw new UserError("The other account is blocked.");
  await inTx(ctx, async (tx, after) => {
    // Always lock in the same order, so two moves cannot wait for each other.
    for (const id of [from.id, to.id].sort()) await lockMembership(tx, id);
    const now = ctx.now();
    // Swap the accounts instead of the money: payments, subscription ids and the provider's own
    // records all point at the membership id.
    const parked = await tx.insert(s.members).values({ name: "moving" }).returning({ id: s.members.id });
    const [tmp] = await tx
      .insert(s.identities)
      .values({
        memberId: parked[0]?.id ?? from.memberId,
        platform: c.platform,
        externalUserId: `moving-${from.id}`,
      })
      .returning();
    if (!tmp) throw new Error("Could not move the membership.");
    await tx.update(s.memberships).set({ identityId: tmp.id }).where(eq(s.memberships.id, to.id));
    await tx
      .update(s.memberships)
      .set({
        identityId: to.identityId,
        memberId: to.memberId,
        actual: to.actual,
        joinedAt: to.joinedAt,
        nextAccessAttemptAt: null,
        accessErrorCode: null,
        accessError: null,
        accessAttempts: 0,
        waitingFor: null,
        joinUrl: null,
        accessGrantedAt: now,
      })
      .where(eq(s.memberships.id, from.id));
    await tx
      .update(s.memberships)
      .set({
        identityId: from.identityId,
        memberId: from.memberId,
        actual: from.actual,
        joinedAt: from.joinedAt,
        nextAccessAttemptAt: null,
        accessErrorCode: null,
        accessError: null,
        accessAttempts: 0,
        waitingFor: null,
        joinUrl: null,
      })
      .where(eq(s.memberships.id, to.id));
    await tx.delete(s.identities).where(eq(s.identities.id, tmp.id));
    if (parked[0]) await tx.delete(s.members).where(eq(s.members.id, parked[0].id));
    await audit(tx, now, {
      communityId: c.id,
      membershipId: from.id,
      actor: "creator",
      action: "moved_to_other_account",
      detail: { from: from.identityId, to: to.identityId },
    });
    await recalculate(ctx, tx, after, from.id);
    await recalculate(ctx, tx, after, to.id);
    await notifyMember(ctx, tx, after, {
      membershipId: from.id,
      kind: "transferred",
      key: `${from.id}:${now.toISOString()}`,
    });
  });
}

/** Clears an error and tries again now. */
export async function retryAccess(
  ctx: Ctx,
  creatorId: string,
  communityId: string,
  membershipId: string,
): Promise<void> {
  const c = await ownCommunity(ctx, creatorId, communityId);
  const m = await ownMembership(ctx, c.id, membershipId);
  await ctx.db
    .update(s.memberships)
    .set({
      accessAttempts: 0,
      accessErrorCode: null,
      nextAccessAttemptAt: null,
      waitingFor: null,
      restoredAt: null,
    })
    .where(eq(s.memberships.id, m.id));
  await ctx.queue.send("access", { membershipId: m.id });
}

/* ------------------------------------------------------------- member actions */

/** The member turns renewal on or off themselves. */
export async function memberSetAutoRenew(
  ctx: Ctx,
  membershipId: string,
  identityId: string,
  autoRenew: boolean,
): Promise<{ ok: boolean; message?: string }> {
  const [m] = await ctx.db
    .select()
    .from(s.memberships)
    .where(and(eq(s.memberships.id, membershipId), eq(s.memberships.identityId, identityId)));
  if (!m) return { ok: false, message: "We could not find this membership." };
  if (m.autoRenew === autoRenew) return { ok: true };
  if (m.planKind !== "renewing" || m.desired !== "in")
    return { ok: false, message: "This membership does not renew." };
  if (autoRenew && (m.billingEndRequestedAt || (m.paidThrough && m.paidThrough <= ctx.now())))
    return { ok: false, message: "This plan has ended. Please choose a plan again." };
  const ref = await billingRef(ctx, m);
  const provider = ref ? ctx.payments[ref.account.provider] : undefined;
  if (!ref || !provider) return { ok: false, message: "The payment account is no longer connected." };
  try {
    await provider.setAutoRenew(ref, autoRenew);
    // Days that were given while renewal was off count too.
    if (autoRenew && m.paidThrough) await provider.moveNextCharge?.(ref, m.paidThrough);
  } catch (err) {
    return {
      ok: false,
      message:
        err instanceof PermanentError
          ? err.userMessage
          : "The payment provider is not answering. Please try again in a minute.",
    };
  }
  await inTx(ctx, async (tx, after) => {
    const fresh = await lockMembership(tx, m.id);
    if (fresh) await setAutoRenewFlag(ctx, tx, after, fresh, autoRenew, ctx.now(), "member");
  });
  return { ok: true };
}

/* ------------------------------------------------------------- WhatsApp tasks */

export async function listTasks(ctx: Ctx, creatorId: string, communityId: string) {
  const c = await ownCommunity(ctx, creatorId, communityId);
  return ctx.db
    .select({
      id: s.manualTasks.id,
      kind: s.manualTasks.kind,
      dueAt: s.manualTasks.dueAt,
      membershipId: s.manualTasks.membershipId,
      name: s.members.name,
      phone: s.identities.externalUserId,
    })
    .from(s.manualTasks)
    .innerJoin(s.memberships, eq(s.memberships.id, s.manualTasks.membershipId))
    .innerJoin(s.members, eq(s.members.id, s.memberships.memberId))
    .innerJoin(s.identities, eq(s.identities.id, s.memberships.identityId))
    .where(
      and(
        eq(s.manualTasks.communityId, c.id),
        isNull(s.manualTasks.doneAt),
        isNull(s.manualTasks.canceledAt),
      ),
    )
    .orderBy(asc(s.manualTasks.dueAt));
}

export async function completeTask(
  ctx: Ctx,
  creatorId: string,
  communityId: string,
  taskId: string,
): Promise<void> {
  const c = await ownCommunity(ctx, creatorId, communityId);
  await inTx(ctx, async (tx, after) => {
    const [task] = await tx
      .update(s.manualTasks)
      .set({ doneAt: ctx.now() })
      .where(
        and(
          eq(s.manualTasks.id, taskId),
          eq(s.manualTasks.communityId, c.id),
          isNull(s.manualTasks.doneAt),
          isNull(s.manualTasks.canceledAt),
        ),
      )
      .returning();
    if (!task) return;
    const m = await lockMembership(tx, task.membershipId);
    if (!m) return;
    if (task.kind === "approve") await markInside(ctx, tx, after, m, "approved_by_creator");
    else await markOutside(ctx, tx, after, m, "removed_by_creator");
    // Things may have changed since the list was made.
    await recalculate(ctx, tx, after, m.id);
  });
}

/* --------------------------------------------------------------------- export */

const CSV_COLUMNS = [
  "name",
  "email",
  "username",
  "account_id",
  "plan",
  "status",
  "paid_until",
  "renews",
  "joined",
  "removed",
] as const;

export function csvCell(value: string | null | undefined): string {
  let v = value ?? "";
  // Spreadsheets run cells that start like a formula. Phone numbers keep their plus sign.
  if (/^[=@\t\r]/.test(v) || (/^[+-]/.test(v) && !/^\+?\d+$/.test(v))) v = `'${v}`;
  return /[",\r\n]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v;
}

export async function* exportMembersCsv(
  ctx: Ctx,
  creatorId: string,
  communityId: string,
): AsyncIterable<string> {
  await ownCommunity(ctx, creatorId, communityId);
  yield `${CSV_COLUMNS.join(",")}\r\n`;
  // Somebody who joins during the export would shift the pages, and a member could be missed.
  const [newest] = await ctx.db
    .select({ at: max(s.memberships.createdAt) })
    .from(s.memberships)
    .where(eq(s.memberships.communityId, communityId));
  // The database counts finer than a millisecond, so round up.
  const createdBefore = new Date((newest?.at ?? ctx.now()).getTime() + 1);
  for (let page = 1; ; page++) {
    const { items } = await listMembers(ctx, creatorId, communityId, {
      filter: "all",
      page,
      pageSize: 200,
      createdBefore,
    });
    for (const i of items)
      yield `${[i.name, i.email, i.username, i.externalUserId, i.planName, i.status, i.paidThrough?.toISOString(), i.autoRenew ? "yes" : "no", i.joinedAt?.toISOString(), i.removedAt?.toISOString()].map(csvCell).join(",")}\r\n`;
    if (items.length < 200) return;
  }
}

/** Income per currency since a date, and before another one if given, after refunds. */
export async function income(
  ctx: Ctx,
  creatorId: string,
  communityId: string,
  since: Date,
  before?: Date,
): Promise<{ currency: string; amountMinor: number }[]> {
  const c = await ownCommunity(ctx, creatorId, communityId);
  return ctx.db
    .select({
      currency: s.payments.currency,
      amountMinor: sql<number>`sum(${s.payments.amountMinor} - ${s.payments.amountRefundedMinor})`.mapWith(
        Number,
      ),
    })
    .from(s.payments)
    .where(
      and(
        eq(s.payments.communityId, c.id),
        gte(s.payments.occurredAt, since),
        before ? lt(s.payments.occurredAt, before) : undefined,
        gt(s.payments.amountMinor, 0),
        ne(s.payments.status, "dispute_lost"),
      ),
    )
    .groupBy(s.payments.currency);
}
