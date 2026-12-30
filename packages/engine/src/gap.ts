import {
  type ActualMember,
  DAY,
  type ExpectedMember,
  exceedsSafetyLimit,
  type GapPlan,
  PermanentError,
  type Presence,
  planGap,
  TemporaryError,
} from "@rho/core";
import { type DbOrTx, schema as s } from "@rho/db";
import { and, desc, eq, inArray, isNull, lt, ne, notInArray, or, sql } from "drizzle-orm";
import { identityRef, markInside, markOutside, syncAccess } from "./access.ts";
import { type AfterCommit, type Ctx, errorText, inTx } from "./context.ts";
import { unknownFromList } from "./imports.ts";
import { notifyCreator, notifyMember } from "./notify.ts";
import { audit, type CommunityRow, communityRef, type MembershipRow, recalculate } from "./store.ts";

/** People checked per second on Telegram, where everybody has to be looked up one by one. */
const LOOKUPS_PER_SECOND = 10;

export type GapRunRow = typeof s.gapRuns.$inferSelect;

/**
 * Compares everybody who is really inside with everybody who should be, and closes the difference.
 * Assumes that some events were missed.
 */
export async function runGapCheck(
  ctx: Ctx,
  communityId: string,
  opts: { pace?: number } = {},
): Promise<GapRunRow | null> {
  const [c] = await ctx.db.select().from(s.communities).where(eq(s.communities.id, communityId));
  const platform = c ? ctx.platforms[c.platform] : undefined;
  if (!c?.externalId || !platform || c.platform === "whatsapp" || c.status !== "active") return null;
  const startedAt = ctx.now();
  const [run] = await ctx.db.insert(s.gapRuns).values({ communityId, startedAt }).returning();
  if (!run) return null;
  const finish = async (values: Partial<GapRunRow>) => {
    const [saved] = await ctx.db
      .update(s.gapRuns)
      .set({ finishedAt: ctx.now(), ...values })
      .where(eq(s.gapRuns.id, run.id))
      .returning();
    return saved ?? null;
  };

  try {
    const ref = await communityRef(ctx, c);
    const people = await ctx.db
      .select({
        membershipId: s.memberships.id,
        externalUserId: s.identities.externalUserId,
        desired: s.memberships.desired,
        actual: s.memberships.actual,
        joinedAt: s.memberships.joinedAt,
        removedAt: s.memberships.removedAt,
      })
      .from(s.memberships)
      .innerJoin(s.identities, eq(s.identities.id, s.memberships.identityId))
      .where(eq(s.memberships.communityId, communityId));

    let actual: ActualMember[] = [];
    let platformCount: number | null = null;
    let unknownCount = 0;
    if (platform.canListMembers) {
      for await (const person of platform.listMembers(ref)) actual.push(person);
      platformCount = actual.length;
    } else {
      actual = await lookUpOneByOne(
        ctx,
        c,
        people.filter((p) => p.desired === "in" || p.actual !== "out").map((p) => p.externalUserId),
        opts.pace ?? LOOKUPS_PER_SECOND,
      );
      platformCount = await platform.countMembers(ref);
      if (platformCount !== null) unknownCount = Math.max(0, platformCount - actual.length);
    }

    const inside = new Map(actual.map((a) => [a.externalUserId, a]));
    // An empty answer for a community that had people is a fault somewhere, not a mass exit.
    if (platform.canListMembers && inside.size === 0)
      throw new TemporaryError("The platform returned an empty member list.");
    await saveFindings(ctx, c, people, inside, startedAt);

    const exempt = await exemptIds(ctx, c);
    const expected: ExpectedMember[] = people.map((p) => ({
      externalUserId: p.externalUserId,
      membershipId: p.membershipId,
      shouldBeIn: p.desired === "in",
    }));
    // People whose time just ended are already on their way out. They are not a gap, and a month end with
    // many of them must not set off the safety stop.
    for (const p of people) if (p.desired === "out" && p.actual === "in") exempt.add(p.externalUserId);
    const plan = planGap({ actual, expected, exempt, removalStyle: c.removalStyle });

    // Adding people who paid is always safe.
    for (const a of plan.toAdd)
      if (inside.has(a.externalUserId) && c.removalStyle === "kick")
        await giveRoleBack(ctx, c, a.membershipId);
      else await restore(ctx, a.membershipId);

    const values = {
      checkedCount: actual.length,
      platformCount,
      unknownCount,
      toRemove: plan.toRemove,
      toAdd: plan.toAdd,
    };
    const before = await lastLook(ctx, c.id);
    const [left, others] = [[], []] as [GapPlan["toRemove"], GapPlan["toRemove"]];
    for (const p of plan.toRemove) (before.left.has(p.externalUserId) ? left : others).push(p);
    const leftInside = left.map((p) => p.externalUserId);
    await ctx.db
      .update(s.communities)
      .set({ lastGapCheckAt: startedAt, memberCount: platformCount ?? c.memberCount })
      .where(eq(s.communities.id, c.id));
    if (unknownCount > 0)
      await tell(ctx, c, "unknown_members", `${c.id}:${unknownCount}`, { count: unknownCount });
    if (plan.toRemove.length === 0)
      return finish({ ...values, status: plan.toAdd.length > 0 ? "applied" : "clean" });

    const claiming = c.claimStartedAt !== null && c.claimEndsAt !== null && c.claimEndsAt > startedAt;
    if (c.mode === "report_only" || claiming) {
      const { waiting } = await unknownFromList(ctx, c.id, []);
      await tell(ctx, c, "first_report", c.id, { count: plan.toRemove.length, waiting });
      return finish({ ...values, leftInside, status: "report_only" });
    }
    // The creator said these can stay for now. Only the creator takes that back.
    if (others.length === 0) return finish({ ...values, leftInside, status: "dismissed" });
    if (exceedsSafetyLimit(others.length, platformCount ?? actual.length)) {
      // The same names again are no news.
      if (others.some((p) => !before.listed.has(p.externalUserId)))
        await tell(ctx, c, "safety_stop", run.id, { count: others.length });
      return finish({ ...values, leftInside, status: "needs_approval" });
    }
    const removedCount = await removeAll(ctx, c, others);
    return left.length > 0
      ? finish({ ...values, toRemove: left, leftInside, status: "dismissed", removedCount })
      : finish({ ...values, status: "applied", removedCount });
  } catch (err) {
    ctx.log.error({ communityId, err: errorText(err) }, "The member check failed");
    return finish({
      status: "failed",
      // The raw answer is in the log. The creator needs to know what it means for their members.
      error:
        err instanceof PermanentError
          ? err.userMessage
          : err instanceof TemporaryError
            ? `${PLATFORM[c.platform]} did not answer, so nobody was checked or removed. We try again at the next check.`
            : "Something went wrong on our side, so nobody was removed. We try again at the next check.",
    });
  }
}

/**
 * What the check before this one listed, and whom the creator left inside. Those people are never
 * removed by a check, and the creator is not asked about them again every 6 hours.
 */
async function lastLook(ctx: Ctx, communityId: string): Promise<{ left: Set<string>; listed: Set<string> }> {
  const [run] = await ctx.db
    .select({ left: s.gapRuns.leftInside, listed: s.gapRuns.toRemove })
    .from(s.gapRuns)
    .where(and(eq(s.gapRuns.communityId, communityId), notInArray(s.gapRuns.status, ["running", "failed"])))
    .orderBy(desc(s.gapRuns.startedAt))
    .limit(1);
  return { left: new Set(run?.left), listed: new Set(run?.listed.map((p) => p.externalUserId)) };
}

async function tell(
  ctx: Ctx,
  c: CommunityRow,
  kind: "unknown_members" | "first_report" | "safety_stop",
  key: string,
  data: Record<string, unknown>,
) {
  await inTx(ctx, (tx, after) => notifyCreator(ctx, tx, after, { communityId: c.id, kind, key, data }));
}

async function lookUpOneByOne(
  ctx: Ctx,
  c: CommunityRow,
  memberIds: string[],
  perSecond: number,
): Promise<ActualMember[]> {
  const platform = ctx.platforms[c.platform];
  if (!platform) return [];
  const ref = await communityRef(ctx, c);
  const seen = await ctx.db
    .select()
    .from(s.observedMembers)
    .where(and(eq(s.observedMembers.communityId, c.id), ne(s.observedMembers.presence, "out")));
  const known = new Map(seen.map((o) => [o.externalUserId, o]));
  const admins = new Map<string, ActualMember>();
  for await (const a of platform.listMembers(ref)) admins.set(a.externalUserId, a);

  const out: ActualMember[] = [...admins.values()];
  const ids = new Set([...memberIds, ...known.keys()].filter((id) => !admins.has(id)));
  for (const id of ids) {
    let presence: Presence = "unknown";
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        presence = await platform.getPresence(ref, id);
        break;
      } catch (err) {
        if (!(err instanceof TemporaryError) || attempt === 4) throw err;
        await sleep((err.retryAfterSeconds ?? 2 ** attempt) * 1000);
      }
    }
    const o = known.get(id);
    if (presence === "in")
      out.push({
        externalUserId: id,
        isBot: o?.isBot,
        isProtected: o?.isProtected,
        displayName: o?.displayName ?? undefined,
      });
    if (o && presence === "out")
      await ctx.db
        .update(s.observedMembers)
        .set({ presence: "out", seenAt: ctx.now() })
        .where(and(eq(s.observedMembers.communityId, c.id), eq(s.observedMembers.externalUserId, id)));
    if (Number.isFinite(perSecond)) await sleep(1000 / perSecond);
  }
  return out;
}

const PLATFORM = { discord: "Discord", telegram: "Telegram", whatsapp: "WhatsApp" } as const;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Corrects `actual` where the platform disagrees with us. Newer changes win over this older list. */
async function saveFindings(
  ctx: Ctx,
  c: CommunityRow,
  people: {
    membershipId: string;
    externalUserId: string;
    desired: "in" | "out";
    actual: Presence;
    joinedAt: Date | null;
    removedAt: Date | null;
  }[],
  inside: Map<string, ActualMember>,
  startedAt: Date,
): Promise<void> {
  const nowIn: string[] = [];
  const nowOut: string[] = [];
  for (const p of people) {
    const person = inside.get(p.externalUserId);
    const isIn = person ? c.removalStyle === "kick" || person.hasPaidRole !== false : false;
    // Only for people who may be inside. Marking anybody else would hand them to the normal removals,
    // which know nothing of report-only mode, the claim period or the safety stop.
    if (isIn && p.actual !== "in" && p.desired === "in") nowIn.push(p.membershipId);
    if (!isIn && p.actual !== "out") nowOut.push(p.membershipId);
  }
  const older = and(
    or(isNull(s.memberships.joinedAt), lt(s.memberships.joinedAt, startedAt)),
    or(isNull(s.memberships.removedAt), lt(s.memberships.removedAt, startedAt)),
  );
  if (nowIn.length > 0)
    await ctx.db
      .update(s.memberships)
      .set({ actual: "in", actualCheckedAt: startedAt, waitingFor: null })
      .where(and(inArray(s.memberships.id, nowIn), eq(s.memberships.desired, "in"), older));
  if (nowOut.length > 0)
    await ctx.db
      .update(s.memberships)
      .set({ actual: "out", actualCheckedAt: startedAt })
      .where(and(inArray(s.memberships.id, nowOut), older));
}

async function exemptIds(ctx: Ctx, c: CommunityRow): Promise<Set<string>> {
  const now = ctx.now();
  const rows = await ctx.db.select().from(s.exemptions).where(eq(s.exemptions.communityId, c.id));
  const ids = new Set(rows.filter((r) => !r.endsAt || r.endsAt > now).map((r) => r.externalUserId));
  // Imported members who still have paid time, but have not claimed their place yet.
  const imports = await ctx.db
    .select()
    .from(s.importRows)
    .where(and(eq(s.importRows.communityId, c.id), isNull(s.importRows.claimedAt)));
  for (const r of imports) if (r.externalUserId && r.paidUntil > now) ids.add(r.externalUserId);
  return ids;
}

/** Puts a paying member back, once. If they go missing again, they probably left on purpose. */
async function restore(ctx: Ctx, membershipId: string): Promise<void> {
  const go = await inTx(ctx, async (tx, after) => {
    const m = await recalculate(ctx, tx, after, membershipId, { wake: false });
    if (m?.desired !== "in" || m.actual === "in" || m.waitingFor) return false;
    if (m.restoredAt) {
      await letThemStayOut(ctx, tx, after, m);
      await audit(tx, ctx.now(), {
        communityId: m.communityId,
        membershipId: m.id,
        actor: "system",
        action: "left_by_choice",
        reason: "Missing again after being put back once.",
      });
      return false;
    }
    if (m.joinedAt)
      await tx.update(s.memberships).set({ restoredAt: ctx.now() }).where(eq(s.memberships.id, m.id));
    return true;
  });
  if (go) await syncAccess(ctx, membershipId);
}

/** Inside and paid, but somebody took their paid role away. Without it they may see no channels. */
async function giveRoleBack(ctx: Ctx, c: CommunityRow, membershipId: string): Promise<void> {
  const [row] = await ctx.db
    .select({ m: s.memberships, i: s.identities })
    .from(s.memberships)
    .innerJoin(s.identities, eq(s.identities.id, s.memberships.identityId))
    .where(eq(s.memberships.id, membershipId));
  const platform = ctx.platforms[c.platform];
  if (row?.m.desired !== "in" || !platform) return;
  try {
    await platform.admit(await communityRef(ctx, c), await identityRef(ctx, row.i));
    await audit(ctx.db, ctx.now(), {
      communityId: c.id,
      membershipId,
      actor: "system",
      action: "role_restored",
    });
  } catch (err) {
    ctx.log.warn({ membershipId, err: errorText(err) }, "Could not give a paid role back, will try again");
  }
}

/** Paid but gone: they are told how to come back, and how to stop paying if they meant to leave. */
async function letThemStayOut(ctx: Ctx, tx: DbOrTx, after: AfterCommit, m: MembershipRow): Promise<void> {
  await tx.update(s.memberships).set({ waitingFor: "member" }).where(eq(s.memberships.id, m.id));
  await notifyMember(ctx, tx, after, {
    membershipId: m.id,
    kind: "left_early",
    key: `${m.id}:${ctx.now().toISOString().slice(0, 10)}`,
  });
}

/** Removes a list of people. Everybody is checked again first, because the list may be hours old. */
async function removeAll(ctx: Ctx, c: CommunityRow, list: GapPlan["toRemove"]): Promise<number> {
  let removed = 0;
  for (const person of list) {
    try {
      if (await removeStray(ctx, c, person.externalUserId, "gap_check")) removed++;
    } catch (err) {
      ctx.log.warn(
        { communityId: c.id, err: errorText(err) },
        "Could not remove a person found by the check",
      );
      if (err instanceof TemporaryError && err.retryAfterSeconds && err.retryAfterSeconds <= 60)
        await sleep(err.retryAfterSeconds * 1000);
    }
  }
  return removed;
}

/** Takes out one person who has no right to be inside. Returns false when they turn out to have one. */
export async function removeStray(
  ctx: Ctx,
  c: CommunityRow,
  externalUserId: string,
  reason: string,
): Promise<boolean> {
  if ((await exemptIds(ctx, c)).has(externalUserId)) return false;
  const [m] = await ctx.db
    .select({ id: s.memberships.id })
    .from(s.memberships)
    .innerJoin(s.identities, eq(s.identities.id, s.memberships.identityId))
    .where(
      and(
        eq(s.memberships.communityId, c.id),
        eq(s.identities.externalUserId, externalUserId),
        eq(s.identities.platform, c.platform),
      ),
    );
  if (m) {
    // Known people go through the normal path, with its last look at the payment provider.
    await ctx.db
      .update(s.memberships)
      .set({ actual: "in", nextAccessAttemptAt: null, accessErrorCode: null })
      .where(and(eq(s.memberships.id, m.id), eq(s.memberships.desired, "out")));
    await syncAccess(ctx, m.id);
    const [now] = await ctx.db
      .select({ actual: s.memberships.actual, desired: s.memberships.desired })
      .from(s.memberships)
      .where(eq(s.memberships.id, m.id));
    return now?.desired === "out" && now.actual === "out";
  }
  const platform = ctx.platforms[c.platform];
  if (!platform) return false;
  const result = await platform.remove(await communityRef(ctx, c), { externalUserId }, "No paid membership");
  if (result.status === "action_needed") return false;
  await ctx.db
    .update(s.observedMembers)
    .set({ presence: "out", seenAt: ctx.now() })
    .where(
      and(eq(s.observedMembers.communityId, c.id), eq(s.observedMembers.externalUserId, externalUserId)),
    );
  if (result.status === "removed")
    await audit(ctx.db, ctx.now(), {
      communityId: c.id,
      actor: "system",
      action: "stranger_removed",
      reason,
      detail: { externalUserId },
    });
  return result.status === "removed";
}

export async function applyGapRun(ctx: Ctx, runId: string): Promise<void> {
  const [run] = await ctx.db.select().from(s.gapRuns).where(eq(s.gapRuns.id, runId));
  if (run?.status !== "approved") return;
  const [c] = await ctx.db.select().from(s.communities).where(eq(s.communities.id, run.communityId));
  if (!c) return;
  const removedCount = await removeAll(ctx, c, run.toRemove);
  await ctx.db
    .update(s.gapRuns)
    .set({ status: "applied", removedCount: run.removedCount + removedCount, finishedAt: ctx.now() })
    .where(eq(s.gapRuns.id, run.id));
  // Somebody is still inside without an answer, so show the list as it is now.
  if (run.leftInside.length > 0) await ctx.queue.send("gap-check", { communityId: c.id });
}

/**
 * The creator went through the list. Only the people named in `remove` go, and `keep` get a free
 * place. Everybody else stays as they are, so a name nobody looked at never costs a place.
 */
export async function decideGapRun(
  ctx: Ctx,
  communityId: string,
  runId: string,
  choice: { remove?: string[]; keep?: string[] },
): Promise<boolean> {
  return inTx(ctx, async (tx, after) => {
    const now = ctx.now();
    const [run] = await tx
      .select()
      .from(s.gapRuns)
      .where(and(eq(s.gapRuns.id, runId), eq(s.gapRuns.communityId, communityId)))
      .for("update");
    if (!run || !["needs_approval", "report_only", "dismissed"].includes(run.status)) return false;
    // Never act on an old picture of the community.
    if (run.startedAt.getTime() < now.getTime() - 3 * DAY) return false;
    const [keeps, removes] = [new Set(choice.keep), new Set(choice.remove)];
    const keep = run.toRemove.filter((p) => keeps.has(p.externalUserId));
    const remove = run.toRemove.filter((p) => removes.has(p.externalUserId) && !keeps.has(p.externalUserId));
    if (keep.length + remove.length === 0) return false;
    if (keep.length > 0)
      await tx
        .insert(s.exemptions)
        .values(
          keep.map((p) => ({
            communityId,
            externalUserId: p.externalUserId,
            kind: "guest" as const,
            label: p.displayName ?? null,
          })),
        )
        .onConflictDoNothing();
    const decided = new Set([...keep, ...remove]);
    await tx
      .update(s.gapRuns)
      .set({
        status: "approved",
        toRemove: remove,
        leftInside: run.toRemove.filter((p) => !decided.has(p)).map((p) => p.externalUserId),
      })
      .where(eq(s.gapRuns.id, runId));
    await audit(tx, now, {
      communityId,
      actor: "creator",
      action: "check_approved",
      detail: { remove: remove.length, keep: keep.length },
    });
    after.send("apply-gap", { runId });
    return true;
  });
}

/** Nobody goes for now. The next checks do not ask about the same people again. */
export async function dismissGapRun(ctx: Ctx, communityId: string, runId: string): Promise<void> {
  await ctx.db
    .update(s.gapRuns)
    .set({
      status: "dismissed",
      leftInside: sql`(select coalesce(jsonb_agg(p -> 'externalUserId'), '[]') from jsonb_array_elements(${s.gapRuns.toRemove}) p)`,
    })
    .where(
      and(
        eq(s.gapRuns.id, runId),
        eq(s.gapRuns.communityId, communityId),
        inArray(s.gapRuns.status, ["needs_approval", "report_only"]),
      ),
    );
}

export async function latestGapRun(ctx: Ctx, communityId: string): Promise<GapRunRow | null> {
  const [run] = await ctx.db
    .select()
    .from(s.gapRuns)
    .where(eq(s.gapRuns.communityId, communityId))
    .orderBy(desc(s.gapRuns.startedAt))
    .limit(1);
  return run ?? null;
}

/* ---------------------------------------------------------- live join events */

export interface PresenceReport {
  externalUserId: string;
  presence: Presence;
  isBot?: boolean;
  isProtected?: boolean;
  displayName?: string;
  /** They left the whole server, as opposed to losing the paid role. */
  leftByThemselves?: boolean;
}

/** The platform told us that somebody came in or went out. */
export async function reportPresence(ctx: Ctx, communityId: string, p: PresenceReport): Promise<void> {
  const [c] = await ctx.db.select().from(s.communities).where(eq(s.communities.id, communityId));
  if (!c || c.status === "archived") return;
  const now = ctx.now();
  const seen = {
    presence: p.presence,
    seenAt: now,
    ...(p.displayName ? { displayName: p.displayName } : {}),
    ...(p.isBot !== undefined ? { isBot: p.isBot } : {}),
    ...(p.isProtected !== undefined ? { isProtected: p.isProtected } : {}),
  };
  await ctx.db
    .insert(s.observedMembers)
    .values({ communityId, externalUserId: p.externalUserId, ...seen })
    .onConflictDoUpdate({
      target: [s.observedMembers.communityId, s.observedMembers.externalUserId],
      set: seen,
    });

  const [row] = await ctx.db
    .select({ id: s.memberships.id })
    .from(s.memberships)
    .innerJoin(s.identities, eq(s.identities.id, s.memberships.identityId))
    .where(
      and(
        eq(s.memberships.communityId, communityId),
        eq(s.identities.externalUserId, p.externalUserId),
        eq(s.identities.platform, c.platform),
      ),
    );

  let entitled = false;
  if (row) {
    entitled = await inTx(ctx, async (tx, after) => {
      const m = await recalculate(ctx, tx, after, row.id);
      if (!m) return false;
      // In role mode, being in the server says nothing about the paid role.
      if (c.removalStyle === "kick" || p.presence === "out") {
        if (p.presence === "in" && m.actual !== "in" && m.desired === "in")
          await markInside(ctx, tx, after, m, "joined");
        if (p.presence === "out" && m.actual !== "out") {
          await markOutside(ctx, tx, after, m, m.desired === "in" ? "left" : m.desiredReason);
          // They paid but walked out. They can come back from their status page, and are not dragged back.
          if (m.desired === "in" && (p.leftByThemselves ?? c.removalStyle === "kick"))
            await letThemStayOut(ctx, tx, after, m);
        }
      }
      return m.desired === "in";
    });
  }
  if (p.presence !== "in" || entitled || p.isBot || p.isProtected) return;
  if (c.mode !== "enforcing" || c.removalStyle !== "kick" || c.status !== "active") return;
  if (c.claimEndsAt && c.claimEndsAt > now) return;
  try {
    await removeStray(ctx, c, p.externalUserId, "joined_without_paying");
  } catch (err) {
    ctx.log.warn({ communityId, err: errorText(err) }, "Could not remove somebody who joined without paying");
  }
}
