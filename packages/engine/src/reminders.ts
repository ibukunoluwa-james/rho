import { DAY, dueClaimReminder, dueEndingReminder, dueJoinReminder, HOUR } from "@rho/core";
import { schema as s } from "@rho/db";
import { and, count, eq, gt, gte, inArray, isNotNull, isNull, lt, lte, ne, or, sql } from "drizzle-orm";
import { type Ctx, errorText, inTx } from "./context.ts";
import { sendClaimEmail } from "./imports.ts";
import { notifyCreator, notifyMember } from "./notify.ts";
import { trialReminders } from "./platform-billing.ts";

/** Runs every few minutes. Each reminder has a fixed key, so nobody gets the same one twice. */
export async function sendReminders(ctx: Ctx): Promise<void> {
  await endingReminders(ctx);
  await joinReminders(ctx);
  await claimReminders(ctx);
  await closeClaimPeriods(ctx);
  await trialReminders(ctx);
}

async function endingReminders(ctx: Ctx): Promise<void> {
  const now = ctx.now();
  const rows = await ctx.db
    .select()
    .from(s.memberships)
    .where(
      and(
        eq(s.memberships.desired, "in"),
        eq(s.memberships.autoRenew, false),
        isNotNull(s.memberships.removeAt),
        gt(s.memberships.removeAt, now),
        lte(s.memberships.removeAt, new Date(now.getTime() + 7 * DAY)),
      ),
    );
  for (const m of rows) {
    if (!m.removeAt) continue;
    const kind = dueEndingReminder(m.removeAt, m.planKind !== "renewing", m.accessGrantedAt, now);
    if (!kind) continue;
    const removeAt = m.removeAt;
    await inTx(ctx, (tx, after) =>
      notifyMember(ctx, tx, after, {
        membershipId: m.id,
        kind: kind as "ending_1d",
        key: `${m.id}:${removeAt.toISOString()}`,
      }),
    );
  }
}

async function joinReminders(ctx: Ctx): Promise<void> {
  const now = ctx.now();
  const rows = await ctx.db
    .select()
    .from(s.memberships)
    .where(
      and(
        eq(s.memberships.desired, "in"),
        ne(s.memberships.actual, "in"),
        isNotNull(s.memberships.accessGrantedAt),
        isNull(s.memberships.joinedAt),
        or(isNull(s.memberships.waitingFor), eq(s.memberships.waitingFor, "member")),
      ),
    );
  for (const m of rows) {
    if (!m.accessGrantedAt) continue;
    const kind = dueJoinReminder(m.accessGrantedAt, now);
    // After the last reminder has been out for a day, silence. The creator sees them on the list.
    if (!kind || now.getTime() - m.accessGrantedAt.getTime() > 96 * HOUR) continue;
    const granted = m.accessGrantedAt;
    await inTx(ctx, (tx, after) =>
      notifyMember(ctx, tx, after, {
        membershipId: m.id,
        kind: kind as "join_10m",
        key: `${m.id}:${granted.toISOString()}`,
      }),
    );
  }
}

async function claimReminders(ctx: Ctx): Promise<void> {
  const now = ctx.now();
  const rows = await ctx.db
    .select({ row: s.importRows, c: s.communities })
    .from(s.importRows)
    .innerJoin(s.communities, eq(s.communities.id, s.importRows.communityId))
    .where(
      and(
        isNull(s.importRows.claimedAt),
        isNotNull(s.importRows.email),
        eq(s.communities.status, "active"),
        gt(s.communities.claimEndsAt, now),
      ),
    );
  for (const { row, c } of rows) {
    if (!c.claimStartedAt) continue;
    // Somebody added later just got their first email, so their days count from then.
    const from = new Date(Math.max(row.createdAt.getTime(), c.claimStartedAt.getTime()));
    const kind = dueClaimReminder(from, now);
    if (!kind) continue;
    const added = await ctx.db
      .insert(s.notifications)
      .values({
        dedupeKey: `${kind}:${row.id}`,
        kind,
        status: "sent",
        channel: "email",
        createdAt: now,
        sentAt: now,
        data: { importRowId: row.id },
      })
      .onConflictDoNothing()
      .returning({ id: s.notifications.id });
    if (!added[0]) continue;
    try {
      await sendClaimEmail(ctx, c, row, true);
    } catch (err) {
      ctx.log.warn({ err: errorText(err) }, "Could not send a claim reminder, will try again");
      await ctx.db.delete(s.notifications).where(eq(s.notifications.id, added[0].id));
    }
  }
}

async function closeClaimPeriods(ctx: Ctx): Promise<void> {
  const now = ctx.now();
  const over = await ctx.db
    .select()
    .from(s.communities)
    .where(
      and(
        isNotNull(s.communities.claimStartedAt),
        lte(s.communities.claimEndsAt, now),
        eq(s.communities.status, "active"),
      ),
    );
  for (const c of over) {
    const [t] = await ctx.db
      .select({ total: count(), claimed: count(s.importRows.claimedAt) })
      .from(s.importRows)
      .where(eq(s.importRows.communityId, c.id));
    await inTx(ctx, (tx, after) =>
      notifyCreator(ctx, tx, after, {
        communityId: c.id,
        kind: "claim_finished",
        key: `${c.id}:${c.claimEndsAt?.toISOString()}`,
        data: { total: t?.total ?? 0, claimed: t?.claimed ?? 0 },
      }),
    );
    await ctx.db.update(s.communities).set({ claimStartedAt: null }).where(eq(s.communities.id, c.id));
    // A fresh list for the creator to look at. Report-only mode means nobody is removed yet.
    await ctx.queue.send("gap-check", { communityId: c.id });
  }
}

export interface DaySummary {
  joined: number;
  renewed: number;
  removed: number;
  attention: number;
  active: number;
}

export async function summarise(ctx: Ctx, communityId: string, since: Date): Promise<DaySummary> {
  const actions = await ctx.db
    .select({ action: s.auditLog.action, n: count() })
    .from(s.auditLog)
    .where(
      and(
        eq(s.auditLog.communityId, communityId),
        gte(s.auditLog.at, since),
        inArray(s.auditLog.action, ["member_added", "renewal_paid", "member_removed"]),
      ),
    )
    .groupBy(s.auditLog.action);
  const by = (a: string) => actions.find((x) => x.action === a)?.n ?? 0;
  const [m] = await ctx.db
    .select({
      active:
        sql<number>`count(*) filter (where ${s.memberships.desired} = 'in' and ${s.memberships.actual} = 'in')`.mapWith(
          Number,
        ),
      attention:
        sql<number>`count(*) filter (where ${s.memberships.needsDecision} or ${s.memberships.accessErrorCode} is not null or (${s.memberships.desired} = 'in' and ${s.memberships.actual} <> 'in' and ${s.memberships.accessGrantedAt} < ${new Date(ctx.now().getTime() - 10 * 60_000)}))`.mapWith(
          Number,
        ),
    })
    .from(s.memberships)
    .where(eq(s.memberships.communityId, communityId));
  return {
    joined: by("member_added"),
    renewed: by("renewal_paid"),
    removed: by("member_removed"),
    attention: m?.attention ?? 0,
    active: m?.active ?? 0,
  };
}

/** Once a day, for communities where something happened or needs attention. */
export async function sendDailySummaries(ctx: Ctx): Promise<void> {
  const now = ctx.now();
  const since = new Date(now.getTime() - DAY);
  const rows = await ctx.db
    .select({ c: s.communities })
    .from(s.communities)
    .innerJoin(s.creators, eq(s.creators.id, s.communities.creatorId))
    .where(and(eq(s.communities.status, "active"), eq(s.creators.dailySummary, true)));
  for (const { c } of rows) {
    const d = await summarise(ctx, c.id, since);
    if (d.joined + d.renewed + d.removed + d.attention === 0) continue;
    await inTx(ctx, (tx, after) =>
      notifyCreator(ctx, tx, after, {
        communityId: c.id,
        kind: "daily_summary",
        key: `${c.id}:${now.toISOString().slice(0, 10)}`,
        data: { ...d },
      }),
    );
  }
}

/** WhatsApp: tells the creator once a day what is waiting, and keeps doing so until it is done. */
export async function sendTaskLists(ctx: Ctx): Promise<void> {
  const now = ctx.now();
  const rows = await ctx.db
    .select({
      communityId: s.manualTasks.communityId,
      approve: sql<number>`count(*) filter (where ${s.manualTasks.kind} = 'approve')`.mapWith(Number),
      remove: sql<number>`count(*) filter (where ${s.manualTasks.kind} = 'remove')`.mapWith(Number),
      overdue:
        sql<number>`count(*) filter (where ${s.manualTasks.dueAt} < ${new Date(now.getTime() - DAY)})`.mapWith(
          Number,
        ),
    })
    .from(s.manualTasks)
    .where(and(isNull(s.manualTasks.doneAt), isNull(s.manualTasks.canceledAt)))
    .groupBy(s.manualTasks.communityId);
  for (const r of rows)
    await inTx(ctx, (tx, after) =>
      notifyCreator(ctx, tx, after, {
        communityId: r.communityId,
        kind: "manual_tasks",
        key: `${r.communityId}:${now.toISOString().slice(0, 10)}`,
        data: { ...r },
      }),
    );
}

/** Old rows that no longer serve anybody. Payments and the audit log are kept. */
export async function cleanUp(ctx: Ctx): Promise<void> {
  const now = ctx.now();
  await ctx.db.delete(s.sessions).where(lt(s.sessions.expiresAt, now));
  await ctx.db.delete(s.oneTimeTokens).where(lt(s.oneTimeTokens.expiresAt, new Date(now.getTime() - DAY)));
  await ctx.db
    .delete(s.providerEvents)
    .where(
      and(
        isNotNull(s.providerEvents.processedAt),
        lt(s.providerEvents.receivedAt, new Date(now.getTime() - 90 * DAY)),
      ),
    );
  await ctx.db.delete(s.gapRuns).where(lt(s.gapRuns.startedAt, new Date(now.getTime() - 90 * DAY)));
}
