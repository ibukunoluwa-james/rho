import {
  type AdmitResult,
  accessRetryDelaySeconds,
  DAY,
  HOUR,
  type IdentityRef,
  MAX_ACCESS_ATTEMPTS,
  PermanentError,
  PROVIDER_OUTAGE_HOLD_HOURS,
  type RemoveResult,
  TemporaryError,
} from "@rho/core";
import { schema as s } from "@rho/db";
import { and, eq, inArray, isNotNull, isNull, lte, ne, or, sql } from "drizzle-orm";
import { type AfterCommit, type Ctx, errorText, inTx, untilNoneSkipped } from "./context.ts";
import { applyEvent, requestBillingEnd } from "./ledger.ts";
import { notifyCreator, notifyMember } from "./notify.ts";
import { collectOne } from "./renewals.ts";
import {
  audit,
  billingRef,
  type CommunityRow,
  communityRef,
  type IdentityRow,
  type MembershipRow,
  recalculate,
  SECRET,
} from "./store.ts";

/**
 * Makes the platform match what the ledger says for one membership. This is the only code that adds
 * or removes paying members.
 *
 * An advisory lock stops two workers acting on the same person. The row itself is not locked during
 * the outside call, so a payment that lands halfway is saved at once and picked up afterwards.
 */
export async function syncAccess(ctx: Ctx, membershipId: string): Promise<void> {
  const again = await ctx.db.transaction(async (lock) => {
    const got = await lock.execute<{ ok: boolean }>(
      sql`select pg_try_advisory_xact_lock(hashtextextended(${`access:${membershipId}`}, 0)) as ok`,
    );
    if (!got.rows[0]?.ok) return false;
    const m = await inTx(ctx, (tx, after) => recalculate(ctx, tx, after, membershipId, { wake: false }));
    if (!m || m.desired === m.actual) {
      if (m) await settle(ctx, m);
      return false;
    }
    // Somebody has to tap first. A change of plans clears this.
    if (m.waitingFor) return false;
    const [row] = await ctx.db
      .select({ c: s.communities, i: s.identities })
      .from(s.communities)
      .innerJoin(s.identities, eq(s.identities.id, m.identityId))
      .where(eq(s.communities.id, m.communityId));
    if (!row || row.c.status === "paused" || row.c.status === "archived" || !row.c.externalId) return false;
    if (m.nextAccessAttemptAt && m.nextAccessAttemptAt > ctx.now() && m.accessErrorCode) return false;
    if (m.desired === "in") await letIn(ctx, m, row.c, row.i);
    else await takeOut(ctx, m, row.c, row.i);
    const [now] = await ctx.db.select().from(s.memberships).where(eq(s.memberships.id, m.id));
    return Boolean(now && now.desired !== m.desired && now.desired !== now.actual);
  });
  // Something changed while we were talking to the platform.
  if (again) await ctx.queue.send("access", { membershipId });
}

/** Somebody who is out must not be charged again. Covers people who left before their time ended. */
async function settle(ctx: Ctx, m: MembershipRow): Promise<void> {
  if (m.desired !== "out" || !m.autoRenew) return;
  if (!CERTAIN.has(m.desiredReason)) {
    const [c] = await ctx.db.select().from(s.communities).where(eq(s.communities.id, m.communityId));
    if (!c || !(await confirmedUnpaid(ctx, m, c, { collect: false }))) return;
  }
  await stopCharging(ctx, m.id);
}

async function stopCharging(ctx: Ctx, membershipId: string): Promise<void> {
  await inTx(ctx, async (tx, after) => {
    const m = await recalculate(ctx, tx, after, membershipId, { wake: false });
    if (m?.desired === "out" && m.autoRenew) await requestBillingEnd(ctx, tx, after, m);
  });
}

/* ---------------------------------------------------------------- letting in */

async function letIn(ctx: Ctx, m: MembershipRow, c: CommunityRow, i: IdentityRow): Promise<void> {
  const platform = ctx.platforms[c.platform];
  if (!platform)
    return fail(
      ctx,
      m,
      c,
      new PermanentError("not_configured", `${c.platform} is not set up on this server.`),
    );
  const community = await communityRef(ctx, c);
  let result: AdmitResult;
  try {
    let identity = await identityRef(ctx, i);
    try {
      result = await platform.admit(community, identity);
    } catch (err) {
      if (!(err instanceof PermanentError && err.code === "needs_sign_in" && i.refreshTokenEnc)) throw err;
      identity = await identityRef(ctx, i, true);
      result = await platform.admit(community, identity);
    }
  } catch (err) {
    return fail(ctx, m, c, err);
  }

  await inTx(ctx, async (tx, after) => {
    const now = ctx.now();
    if (result.status === "action_needed") {
      await tx
        .update(s.memberships)
        .set({
          actual: "out",
          waitingFor: result.by,
          joinUrl: result.joinUrl ?? null,
          accessAttempts: 0,
          accessError: null,
          accessErrorCode: null,
          nextAccessAttemptAt: null,
          actualCheckedAt: now,
        })
        .where(eq(s.memberships.id, m.id));
      if (result.by === "creator") await openTask(ctx, tx, m, "approve", now);
      await notifyMember(ctx, tx, after, {
        membershipId: m.id,
        kind: "join_ready",
        key: `${m.id}:${(m.accessGrantedAt ?? now).toISOString()}`,
      });
      return;
    }
    await markInside(ctx, tx, after, m, "added_by_tool");
  });
}

/** Records that a member is inside. Shared by the tool's own adds, platform events and creator taps. */
export async function markInside(
  ctx: Ctx,
  tx: Parameters<typeof audit>[0],
  after: AfterCommit,
  m: MembershipRow,
  reason: string,
): Promise<void> {
  const now = ctx.now();
  await tx
    .update(s.memberships)
    .set({
      actual: "in",
      actualCheckedAt: now,
      joinedAt: now,
      removedAt: null,
      waitingFor: null,
      joinUrl: null,
      accessAttempts: 0,
      accessError: null,
      accessErrorCode: null,
      nextAccessAttemptAt: null,
    })
    .where(eq(s.memberships.id, m.id));
  await audit(tx, now, {
    communityId: m.communityId,
    membershipId: m.id,
    actor: "system",
    action: "member_added",
    reason,
  });
  if (m.desired === "in")
    await notifyMember(ctx, tx, after, {
      membershipId: m.id,
      kind: "joined",
      key: `${m.id}:${(m.accessGrantedAt ?? now).toISOString()}`,
    });
}

/** Reads the saved sign-in, and refreshes it when it is about to run out. */
export async function identityRef(ctx: Ctx, i: IdentityRow, forceRefresh = false): Promise<IdentityRef> {
  const base: IdentityRef = { externalUserId: i.externalUserId, username: i.username };
  if (i.platform !== "discord" || !i.accessTokenEnc) return base;
  const fresh = i.tokenExpiresAt && i.tokenExpiresAt.getTime() > ctx.now().getTime() + 60_000;
  if (fresh && !forceRefresh)
    return { ...base, accessToken: ctx.vault.decrypt(i.accessTokenEnc, SECRET.discordAccess) };
  if (!i.refreshTokenEnc || !ctx.discordOAuth) return base;
  try {
    const t = await ctx.discordOAuth.refresh(ctx.vault.decrypt(i.refreshTokenEnc, SECRET.discordRefresh));
    await ctx.db
      .update(s.identities)
      .set({
        accessTokenEnc: ctx.vault.encrypt(t.accessToken, SECRET.discordAccess),
        refreshTokenEnc: ctx.vault.encrypt(t.refreshToken, SECRET.discordRefresh),
        tokenExpiresAt: t.expiresAt,
      })
      .where(eq(s.identities.id, i.id));
    return { ...base, accessToken: t.accessToken };
  } catch (err) {
    if (err instanceof TemporaryError) throw err;
    // The person withdrew the sign-in. The adapter still adds the role if they are in the server.
    await ctx.db
      .update(s.identities)
      .set({ accessTokenEnc: null, refreshTokenEnc: null, tokenExpiresAt: null })
      .where(eq(s.identities.id, i.id));
    return base;
  }
}

/* --------------------------------------------------------------- taking out */

/** Reasons that need no second look at the payment provider. */
const CERTAIN = new Set(["refunded", "disputed", "revoked", "banned"]);

async function takeOut(ctx: Ctx, m: MembershipRow, c: CommunityRow, i: IdentityRow): Promise<void> {
  if (!CERTAIN.has(m.desiredReason) && !(await confirmedUnpaid(ctx, m, c))) return;

  const platform = ctx.platforms[c.platform];
  if (!platform)
    return fail(
      ctx,
      m,
      c,
      new PermanentError("not_configured", `${c.platform} is not set up on this server.`),
    );
  const community = await communityRef(ctx, c);
  let result: RemoveResult;
  try {
    // Last look, straight before the call that cannot be taken back.
    const [latest] = await ctx.db
      .select({ desired: s.memberships.desired })
      .from(s.memberships)
      .where(eq(s.memberships.id, m.id));
    if (latest?.desired !== "out") return;
    result = await platform.remove(
      community,
      { externalUserId: i.externalUserId, username: i.username },
      `Membership ended (${m.desiredReason})`,
    );
    if (result.status === "removed" && (await platform.getPresence(community, i.externalUserId)) === "in")
      throw new TemporaryError("The platform still shows this person inside.");
  } catch (err) {
    return fail(ctx, m, c, err);
  }

  if (result.status === "action_needed") {
    await inTx(ctx, async (tx) => {
      await tx
        .update(s.memberships)
        .set({
          waitingFor: "creator",
          accessAttempts: 0,
          accessError: null,
          accessErrorCode: null,
          nextAccessAttemptAt: null,
        })
        .where(eq(s.memberships.id, m.id));
      await openTask(ctx, tx, m, "remove", ctx.now());
    });
    await stopCharging(ctx, m.id);
    return;
  }
  await inTx(ctx, (tx, after) => markOutside(ctx, tx, after, m, m.desiredReason));
  await stopCharging(ctx, m.id);
}

export async function markOutside(
  ctx: Ctx,
  tx: Parameters<typeof audit>[0],
  after: AfterCommit,
  m: MembershipRow,
  reason: string,
): Promise<void> {
  const now = ctx.now();
  await tx
    .update(s.memberships)
    .set({
      actual: "out",
      actualCheckedAt: now,
      removedAt: now,
      waitingFor: null,
      accessAttempts: 0,
      accessError: null,
      accessErrorCode: null,
      nextAccessAttemptAt: null,
      holdUntil: null,
      needsDecision: false,
    })
    .where(eq(s.memberships.id, m.id));
  await audit(tx, now, {
    communityId: m.communityId,
    membershipId: m.id,
    actor: "system",
    action: "member_removed",
    reason,
  });
  if (m.desired === "out")
    await notifyMember(ctx, tx, after, {
      membershipId: m.id,
      kind: "removed",
      key: `${m.id}:${(m.removeAt ?? now).toISOString()}`,
    });
}

/**
 * Asks the payment provider one last time. A payment we missed is recorded, which keeps the member
 * in. If the provider cannot answer, nobody is removed for up to 6 hours, then the creator decides.
 */
async function confirmedUnpaid(
  ctx: Ctx,
  m: MembershipRow,
  c: CommunityRow,
  opts: { collect: boolean } = { collect: true },
): Promise<boolean> {
  const ref = await billingRef(ctx, m);
  if (!ref) return true;
  const provider = ctx.payments[ref.account.provider];
  if (!provider) return true;
  const now = ctx.now();
  let problem: string;
  try {
    // We collect these renewals ourselves. If our server was off, this is the first try.
    if (opts.collect && provider.selfManagedRenewals && m.autoRenew && m.chargeAttempts === 0)
      await collectOne(ctx, m.id, { late: true });
    const snapshot = await provider.getSnapshot(ref);
    const [account] = await ctx.db
      .select()
      .from(s.paymentAccounts)
      .where(eq(s.paymentAccounts.id, ref.account.id));
    if (account) for (const p of snapshot.payments) await applyEvent(ctx, account, p);
    const [after] = await ctx.db.select().from(s.memberships).where(eq(s.memberships.id, m.id));
    if (!after || after.desired === "in") return false;
    if (snapshot.state !== "active" || !snapshot.autoRenew) {
      if (after.holdUntil || after.needsDecision)
        await ctx.db
          .update(s.memberships)
          .set({ holdUntil: null, needsDecision: false })
          .where(eq(s.memberships.id, m.id));
      return true;
    }
    problem = "The provider says this subscription is active, but shows no payment for it.";
  } catch (err) {
    if (err instanceof PermanentError) problem = err.userMessage;
    else problem = errorText(err);
  }
  await inTx(ctx, async (tx, after) => {
    const holdUntil = m.holdUntil ?? new Date(now.getTime() + PROVIDER_OUTAGE_HOLD_HOURS * HOUR);
    const giveUp = now >= holdUntil;
    await tx
      .update(s.memberships)
      .set({
        holdUntil,
        needsDecision: giveUp,
        nextAccessAttemptAt: new Date(now.getTime() + (giveUp ? HOUR : 5 * 60_000)),
      })
      .where(eq(s.memberships.id, m.id));
    if (!m.holdUntil)
      await audit(tx, now, {
        communityId: c.id,
        membershipId: m.id,
        actor: "system",
        action: "removal_waiting",
        reason: "provider_unreachable",
        detail: { problem },
      });
    if (giveUp && !m.needsDecision)
      await notifyCreator(ctx, tx, after, {
        communityId: c.id,
        membershipId: m.id,
        kind: "needs_decision",
        key: `${m.id}:${m.removeAt?.toISOString()}`,
        data: {},
      });
  });
  return false;
}

/* ----------------------------------------------------------------- failures */

async function fail(ctx: Ctx, m: MembershipRow, c: CommunityRow, err: unknown): Promise<void> {
  const now = ctx.now();
  const permanent = err instanceof PermanentError;
  const retryAfter = err instanceof TemporaryError ? err.retryAfterSeconds : undefined;
  // Being asked to slow down is normal when many people end at once. It does not use up a try.
  const attempts = m.accessAttempts + (retryAfter !== undefined && !permanent ? 0 : 1);
  const givenUp = permanent || attempts >= MAX_ACCESS_ATTEMPTS;
  const delay = givenUp ? DAY / 1000 : accessRetryDelaySeconds(Math.max(1, attempts), retryAfter);
  const message = permanent
    ? err.userMessage
    : givenUp
      ? `We tried ${attempts} times. ${c.platform === "discord" ? "Discord" : c.platform === "telegram" ? "Telegram" : "WhatsApp"} is not answering properly.`
      : null;
  ctx.log.warn(
    { membershipId: m.id, err: errorText(err), attempts, givenUp },
    "Could not bring access in line",
  );
  await inTx(ctx, async (tx, after) => {
    await tx
      .update(s.memberships)
      .set({
        accessAttempts: attempts,
        nextAccessAttemptAt: new Date(now.getTime() + delay * 1000),
        accessErrorCode: permanent ? err.code : givenUp ? "gave_up" : null,
        accessError: message,
      })
      .where(eq(s.memberships.id, m.id));
    if (!givenUp) {
      after.send("access", { membershipId: m.id }, { delaySeconds: delay });
      return;
    }
    const code = permanent ? err.code : "gave_up";
    await audit(tx, now, {
      communityId: c.id,
      membershipId: m.id,
      actor: "system",
      action: m.desired === "in" ? "add_failed" : "remove_failed",
      reason: code,
      detail: { message },
    });
    const key = `${m.id}:${m.desired}:${code}:${(m.desired === "in" ? m.accessGrantedAt : m.removeAt)?.toISOString()}`;
    // The member can fix these. Everything else is for the creator.
    if (m.desired === "in" && (code === "needs_sign_in" || code === "server_limit"))
      await notifyMember(ctx, tx, after, { membershipId: m.id, kind: "join_problem", key });
    else
      await notifyCreator(ctx, tx, after, {
        communityId: c.id,
        membershipId: m.id,
        kind: "access_failed",
        key,
        data: { direction: m.desired, error: message },
      });
  });
  if (m.desired === "out") await stopCharging(ctx, m.id);
}

async function openTask(
  ctx: Ctx,
  tx: Parameters<typeof audit>[0],
  m: MembershipRow,
  kind: "approve" | "remove",
  dueAt: Date,
): Promise<void> {
  const added = await tx
    .insert(s.manualTasks)
    .values({ communityId: m.communityId, membershipId: m.id, kind, dueAt })
    .onConflictDoNothing()
    .returning({ id: s.manualTasks.id });
  if (added.length > 0)
    await audit(tx, ctx.now(), {
      communityId: m.communityId,
      membershipId: m.id,
      actor: "system",
      action: "task_opened",
      reason: kind,
    });
}

/* ------------------------------------------------------------------- sweeps */

/**
 * Finds everybody whose access must change and has not been handled. Runs every minute. Picking a row
 * moves its next attempt two minutes ahead, so a crash only delays it. Clearing the error code marks a
 * new try; the message stays visible until that try succeeds.
 */
export async function sweepAccess(ctx: Ctx, batch = 200): Promise<number> {
  const now = ctx.now();
  const m = s.memberships;
  const lease = new Date(now.getTime() + 2 * 60_000);
  const isDue = and(
    inArray(s.communities.status, ["active", "setup"]),
    isNotNull(s.communities.externalId),
    or(isNull(m.nextAccessAttemptAt), lte(m.nextAccessAttemptAt, now)),
    or(
      // Time is up. This also covers refunds and disputes, and removals nobody has confirmed.
      and(
        lte(m.removeAt, now),
        or(ne(m.actual, "out"), eq(m.desired, "in")),
        or(isNull(m.waitingFor), eq(m.desired, "in")),
      ),
      and(eq(m.desired, "out"), ne(m.actual, "out"), isNull(m.waitingFor)),
      // Outside, but still being charged.
      and(eq(m.desired, "out"), eq(m.actual, "out"), eq(m.autoRenew, true), eq(m.needsDecision, false)),
      and(eq(m.desired, "in"), ne(m.actual, "in"), isNull(m.waitingFor)),
    ),
  );
  const due = () =>
    ctx.db
      .select({ id: m.id })
      .from(m)
      .innerJoin(s.communities, eq(s.communities.id, m.communityId))
      .where(isDue);
  return untilNoneSkipped(
    async () => {
      const picked = due().orderBy(m.removeAt).limit(batch).for("update", { of: m, skipLocked: true });
      const rows = await ctx.db
        .update(m)
        .set({ nextAccessAttemptAt: lease, accessErrorCode: null })
        .where(inArray(m.id, picked))
        .returning({ id: m.id });
      for (const r of rows) await ctx.queue.send("access", { membershipId: r.id });
      return rows.length;
    },
    async () => (await due().limit(1)).length > 0,
  );
}
