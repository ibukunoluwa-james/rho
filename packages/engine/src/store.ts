import type { AccessFlags, CommunityRef, MembershipBillingRef, PaymentAccountRef, PlanRef } from "@rho/core";
import { decideAccess } from "@rho/core";
import { type DbOrTx, schema as s } from "@rho/db";
import { and, eq, sql } from "drizzle-orm";
import type { AfterCommit, Ctx } from "./context.ts";

export type MembershipRow = typeof s.memberships.$inferSelect;
export type CommunityRow = typeof s.communities.$inferSelect;
export type IdentityRow = typeof s.identities.$inferSelect;
export type PlanRow = typeof s.plans.$inferSelect;
export type AccountRow = typeof s.paymentAccounts.$inferSelect;
export type MemberRow = typeof s.members.$inferSelect;
export type CreatorRow = typeof s.creators.$inferSelect;

/* ------------------------------------------------------- secrets and shapes */

export const SECRET = {
  botToken: "bot-token",
  paymentKey: "payment-key",
  discordAccess: "discord-access",
  discordRefresh: "discord-refresh",
  authorization: "card-authorization",
} as const;

export function accountRef(ctx: Ctx, a: AccountRow): PaymentAccountRef {
  return {
    id: a.id,
    provider: a.provider,
    externalId: a.externalId,
    secret: a.secretEnc
      ? ctx.vault.decrypt(a.secretEnc, a.provider === "stars" ? SECRET.botToken : SECRET.paymentKey)
      : undefined,
  };
}

export function planRef(p: PlanRow): PlanRef {
  return {
    id: p.id,
    name: p.name,
    description: p.description,
    kind: p.kind,
    period: { unit: p.periodUnit, count: p.periodCount },
    amountMinor: p.amountMinor,
    currency: p.currency,
    providerRefs: p.providerRefs,
  };
}

export async function communityRef(ctx: Ctx, c: CommunityRow, db: DbOrTx = ctx.db): Promise<CommunityRef> {
  let botToken: string | undefined;
  if (c.platform === "telegram" && c.botId) {
    const [bot] = await db.select().from(s.bots).where(eq(s.bots.id, c.botId));
    if (bot) botToken = ctx.vault.decrypt(bot.tokenEnc, SECRET.botToken);
  }
  return {
    id: c.id,
    platform: c.platform,
    name: c.name,
    externalId: c.externalId ?? "",
    removalStyle: c.removalStyle,
    paidRoleId: c.paidRoleId,
    inviteLink: c.inviteLink,
    botToken,
  };
}

export async function billingRef(
  ctx: Ctx,
  m: MembershipRow,
  db: DbOrTx = ctx.db,
): Promise<MembershipBillingRef | null> {
  if (!m.paymentAccountId) return null;
  const [row] = await db
    .select({ account: s.paymentAccounts, identity: s.identities, member: s.members })
    .from(s.paymentAccounts)
    .innerJoin(s.identities, eq(s.identities.id, m.identityId))
    .innerJoin(s.members, eq(s.members.id, m.memberId))
    .where(eq(s.paymentAccounts.id, m.paymentAccountId));
  if (!row) return null;
  return {
    membershipId: m.id,
    account: accountRef(ctx, row.account),
    subscriptionId: m.subscriptionId,
    customerId: m.customerId,
    authorization: m.authorizationEnc ? ctx.vault.decrypt(m.authorizationEnc, SECRET.authorization) : null,
    email: m.billingEmail ?? row.member.email,
    externalUserId: row.identity.externalUserId,
  };
}

/* ------------------------------------------------------------------- record */

export async function audit(
  db: DbOrTx,
  now: Date,
  entry: {
    communityId?: string | null;
    membershipId?: string | null;
    actor: "system" | "creator" | "member" | "provider";
    action: string;
    reason?: string | null;
    detail?: Record<string, unknown>;
  },
): Promise<void> {
  await db.insert(s.auditLog).values({ at: now, detail: {}, ...entry });
}

/* ------------------------------------------------------------------ access */

export async function lockMembership(tx: DbOrTx, id: string): Promise<MembershipRow | null> {
  const [m] = await tx.select().from(s.memberships).where(eq(s.memberships.id, id)).for("update");
  return m ?? null;
}

/**
 * Works out from the ledger whether this member should be inside, saves the answer and asks for the
 * platform to be brought in line. Call it after every change to payments, exemptions or flags. The
 * caller sets `wake: false` when it is about to act on the answer itself.
 */
export async function recalculate(
  ctx: Ctx,
  tx: DbOrTx,
  after: AfterCommit,
  membershipId: string,
  opts: { wake?: boolean } = {},
): Promise<MembershipRow | null> {
  const m = await lockMembership(tx, membershipId);
  if (!m) return null;
  const now = ctx.now();
  const [community] = await tx.select().from(s.communities).where(eq(s.communities.id, m.communityId));
  if (!community) return null;
  const ledger = await tx.select().from(s.payments).where(eq(s.payments.membershipId, m.id));
  const [exemption] = await tx
    .select({ endsAt: s.exemptions.endsAt })
    .from(s.exemptions)
    .innerJoin(s.identities, eq(s.identities.externalUserId, s.exemptions.externalUserId))
    .where(and(eq(s.exemptions.communityId, m.communityId), eq(s.identities.id, m.identityId)));

  const flags: AccessFlags = {
    autoRenew: m.autoRenew,
    renewalWindowHours: community.renewalWindowHours,
    exemptUntil: exemption ? (exemption.endsAt ?? true) : null,
    revokedAt: m.revokedAt,
    banned: m.banned,
  };
  const d = decideAccess(ledger, flags, now);
  const change: Partial<MembershipRow> = {
    paidThrough: d.paidThrough,
    // A ban counts from the moment it was set, not from every later look at the row.
    removeAt: d.reason === "banned" && m.desiredReason === "banned" ? m.removeAt : d.removeAt,
    desired: d.desired,
    desiredReason: d.reason,
  };
  const flipped = d.desired !== m.desired;
  if (flipped) {
    Object.assign(change, {
      accessAttempts: 0,
      nextAccessAttemptAt: null,
      accessErrorCode: null,
      accessError: null,
      holdUntil: null,
      needsDecision: false,
      waitingFor: null,
      joinUrl: null,
    } satisfies Partial<MembershipRow>);
    if (d.desired === "in") Object.assign(change, { accessGrantedAt: now, restoredAt: null });
    await audit(tx, now, {
      communityId: m.communityId,
      membershipId: m.id,
      actor: "system",
      action: d.desired === "in" ? "access_granted" : "access_ended",
      reason: d.reason,
      detail: { paidThrough: d.paidThrough?.toISOString() ?? null },
    });
    await tx
      .update(s.manualTasks)
      .set({ canceledAt: now })
      .where(
        and(
          eq(s.manualTasks.membershipId, m.id),
          eq(s.manualTasks.kind, d.desired === "in" ? "remove" : "approve"),
          sql`${s.manualTasks.doneAt} is null and ${s.manualTasks.canceledAt} is null`,
        ),
      );
  }
  const [saved] = await tx.update(s.memberships).set(change).where(eq(s.memberships.id, m.id)).returning();
  if (saved && saved.desired !== saved.actual && opts.wake !== false) {
    // A try that is already planned keeps its time. Waking it early would turn every failure into a loop.
    const planned = saved.nextAccessAttemptAt !== null && saved.nextAccessAttemptAt > now;
    if (flipped || (saved.waitingFor === null && !planned)) after.send("access", { membershipId: m.id });
  }
  return saved ?? null;
}
