import type { DbOrTx } from "@rho/db";
import { schema as s } from "@rho/db";
import { and, eq, gt, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import { type Ctx, errorText, inTx } from "./context.ts";
import { requestBillingEnd } from "./ledger.ts";
import { audit, recalculate } from "./store.ts";

/** Everything we hold about one person, in a form they can read and keep. */
export async function exportMemberData(ctx: Ctx, memberId: string): Promise<Record<string, unknown>> {
  const [member] = await ctx.db.select().from(s.members).where(eq(s.members.id, memberId));
  const accounts = await ctx.db
    .select({
      platform: s.identities.platform,
      accountId: s.identities.externalUserId,
      username: s.identities.username,
      since: s.identities.createdAt,
    })
    .from(s.identities)
    .where(eq(s.identities.memberId, memberId));
  const memberships = await ctx.db
    .select({
      id: s.memberships.id,
      community: s.communities.name,
      paidThrough: s.memberships.paidThrough,
      renews: s.memberships.autoRenew,
      joined: s.memberships.joinedAt,
      removed: s.memberships.removedAt,
    })
    .from(s.memberships)
    .innerJoin(s.communities, eq(s.communities.id, s.memberships.communityId))
    .where(eq(s.memberships.memberId, memberId));
  const ids = memberships.map((m) => m.id);
  const payments =
    ids.length > 0
      ? await ctx.db
          .select({
            membershipId: s.payments.membershipId,
            provider: s.payments.provider,
            amountMinor: s.payments.amountMinor,
            currency: s.payments.currency,
            status: s.payments.status,
            at: s.payments.occurredAt,
            from: s.payments.periodStart,
            until: s.payments.periodEnd,
          })
          .from(s.payments)
          .where(inArray(s.payments.membershipId, ids))
      : [];
  const history =
    ids.length > 0
      ? await ctx.db
          .select({
            membershipId: s.auditLog.membershipId,
            at: s.auditLog.at,
            action: s.auditLog.action,
            reason: s.auditLog.reason,
          })
          .from(s.auditLog)
          .where(inArray(s.auditLog.membershipId, ids))
      : [];
  return {
    member: { name: member?.name, email: member?.email, country: member?.country, since: member?.createdAt },
    accounts,
    memberships,
    payments,
    history,
  };
}

/**
 * Ends every running membership now, then erases. Taking somebody out needs their account, so the
 * erasing itself may follow a little later. `erased` says whether it is done already.
 */
export async function leaveAndErase(ctx: Ctx, memberId: string): Promise<{ erased: boolean }> {
  await inTx(ctx, async (tx, after) => {
    const now = ctx.now();
    await tx.update(s.members).set({ eraseRequestedAt: now }).where(eq(s.members.id, memberId));
    const rows = await tx
      .select({ m: s.memberships, account: s.identities.externalUserId })
      .from(s.memberships)
      .innerJoin(s.identities, eq(s.identities.id, s.memberships.identityId))
      .where(eq(s.memberships.memberId, memberId))
      .for("update", { of: s.memberships });
    for (const { m, account } of rows) {
      if (m.desired !== "in") continue;
      await tx
        .update(s.memberships)
        .set({ revokedAt: now, needsDecision: false, holdUntil: null })
        .where(eq(s.memberships.id, m.id));
      await tx
        .delete(s.exemptions)
        .where(and(eq(s.exemptions.communityId, m.communityId), eq(s.exemptions.externalUserId, account)));
      await audit(tx, now, {
        communityId: m.communityId,
        membershipId: m.id,
        actor: "member",
        action: "left_for_good",
      });
      const updated = await recalculate(ctx, tx, after, m.id);
      if (updated) await requestBillingEnd(ctx, tx, after, updated);
    }
  });
  return { erased: (await eraseMember(ctx, memberId)).ok };
}

/** Erases the people who asked for it, as soon as they are out and nothing is charged any more. */
export async function sweepErasures(ctx: Ctx): Promise<void> {
  const waiting = await ctx.db
    .select({ id: s.members.id })
    .from(s.members)
    .where(and(isNotNull(s.members.eraseRequestedAt), isNull(s.members.erasedAt)))
    .limit(200);
  for (const { id } of waiting) {
    try {
      await eraseMember(ctx, id);
    } catch (err) {
      ctx.log.warn({ memberId: id, err: errorText(err) }, "Could not erase a member yet, will try again");
    }
  }
}

/**
 * Erases name, email, country and sign-ins. Payment records stay, because creators must keep them
 * for tax. While a membership is running we still need the platform account to remove it later, so
 * the member has to end it first.
 */
export async function eraseMember(ctx: Ctx, memberId: string): Promise<{ ok: boolean; message?: string }> {
  return inTx(ctx, async (tx) => {
    const rows = await tx
      .select()
      .from(s.memberships)
      .where(eq(s.memberships.memberId, memberId))
      .for("update");
    if (rows.some((m) => m.desired === "in" || m.actual !== "out"))
      return {
        ok: false,
        message: "You still have a running membership. Turn off renewal, and delete your data after it ends.",
      };
    // Ending a subscription still needs the account that pays for it.
    if (rows.some((m) => m.billingEndRequestedAt && !m.billingEndedAt))
      return {
        ok: false,
        message: "We are still stopping your payments. Please try again in a few minutes.",
      };
    const now = ctx.now();
    const accounts = await tx.select().from(s.identities).where(eq(s.identities.memberId, memberId));
    const [person] = await tx.select().from(s.members).where(eq(s.members.id, memberId));
    const ids = accounts.map((a) => a.externalUserId);
    const emails = [
      ...new Set(
        [person?.email, ...rows.map((m) => m.billingEmail)].flatMap((e) => (e ? [e.toLowerCase()] : [])),
      ),
    ];
    const listed = or(
      ids.length > 0 ? inArray(s.importRows.externalUserId, ids) : undefined,
      emails.length > 0 ? inArray(s.importRows.email, emails) : undefined,
    );
    const [unclaimed] = listed
      ? await tx
          .select({ community: s.communities.name })
          .from(s.importRows)
          .innerJoin(s.communities, eq(s.communities.id, s.importRows.communityId))
          .where(and(listed, isNull(s.importRows.claimedAt), gt(s.importRows.paidUntil, now)))
          .limit(1)
      : [];
    if (unclaimed)
      return {
        ok: false,
        message: `You still have paid time in ${unclaimed.community} that you have not claimed. Delete your data after it ends.`,
      };
    await tx
      .update(s.members)
      .set({ name: null, email: null, country: null, erasedAt: now })
      .where(eq(s.members.id, memberId));
    for (const a of accounts) {
      // Keep a block working, without keeping who it was in readable form anywhere else.
      const blocked = rows.some((m) => m.identityId === a.id && m.banned);
      await tx
        .update(s.identities)
        .set({
          username: null,
          accessTokenEnc: null,
          refreshTokenEnc: null,
          tokenExpiresAt: null,
          canMessage: false,
          ...(blocked ? {} : { externalUserId: `erased-${a.id}` }),
        })
        .where(eq(s.identities.id, a.id));
      await tx.delete(s.observedMembers).where(eq(s.observedMembers.externalUserId, a.externalUserId));
      await tx.delete(s.sessions).where(eq(s.sessions.identityId, a.id));
      if (a.platform === "telegram")
        await tx.delete(s.botStates).where(eq(s.botStates.userId, a.externalUserId));
    }
    if (listed) await tx.delete(s.importRows).where(and(listed, isNull(s.importRows.claimedAt)));
    await forgetInRecords(tx, now, ids, [...ids, ...emails, ...rows.flatMap((m) => m.customerId ?? [])]);
    for (const m of rows) {
      await tx
        .update(s.memberships)
        .set({ billingEmail: null, customerId: null, authorizationEnc: null, paymentUpdateUrl: null })
        .where(eq(s.memberships.id, m.id));
      await tx.update(s.checkouts).set({ email: null, url: null }).where(eq(s.checkouts.membershipId, m.id));
      await tx
        .update(s.importRows)
        .set({ email: null, name: null, username: null, externalUserId: null })
        .where(eq(s.importRows.membershipId, m.id));
      await audit(tx, now, {
        communityId: m.communityId,
        membershipId: m.id,
        actor: "member",
        action: "personal_data_erased",
      });
    }
    return { ok: true };
  });
}

/** Old messages from providers, check results and log lines can also name the person. */
async function forgetInRecords(tx: DbOrTx, now: Date, ids: string[], traces: string[]): Promise<void> {
  // The message was handled already. Only the fact that it came is kept.
  for (const trace of traces)
    await tx
      .update(s.providerEvents)
      .set({ payload: {} })
      .where(
        and(
          isNotNull(s.providerEvents.processedAt),
          sql`strpos(lower(${s.providerEvents.payload}::text), ${trace.toLowerCase()}) > 0`,
        ),
      );
  for (const id of ids) {
    await tx
      .update(s.auditLog)
      .set({ detail: sql`${s.auditLog.detail} - 'externalUserId'` })
      .where(sql`${s.auditLog.detail} ->> 'externalUserId' = ${id}`);
    await tx
      .update(s.gapRuns)
      .set({
        toRemove: sql`(select coalesce(jsonb_agg(p), '[]'::jsonb) from jsonb_array_elements(${s.gapRuns.toRemove}) p where p ->> 'externalUserId' <> ${id})`,
      })
      .where(sql`${s.gapRuns.toRemove} @> ${JSON.stringify([{ externalUserId: id }])}::jsonb`);
    await tx
      .update(s.gapRuns)
      .set({
        toAdd: sql`(select coalesce(jsonb_agg(p), '[]'::jsonb) from jsonb_array_elements(${s.gapRuns.toAdd}) p where p ->> 'externalUserId' <> ${id})`,
      })
      .where(sql`${s.gapRuns.toAdd} @> ${JSON.stringify([{ externalUserId: id }])}::jsonb`);
    await tx
      .delete(s.exemptions)
      .where(and(eq(s.exemptions.externalUserId, id), lte(s.exemptions.endsAt, now)));
  }
}
