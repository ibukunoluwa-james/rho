import { DAY } from "@rho/core";
import { schema as s } from "@rho/db";
import { and, asc, eq, gt, gte, isNotNull, lt, ne, or, sql } from "drizzle-orm";
import { ownCommunity } from "./communities.ts";
import type { Ctx } from "./context.ts";
import { type MemberStatusLabel, statusOf } from "./members.ts";

/** One member in the picture of a community. */
export interface MemberWindow {
  id: string;
  name: string;
  status: MemberStatusLabel;
}

/**
 * Everybody with a place, and those who lost it in the last 30 days, in the order they came. The
 * order never changes, so each member keeps the same window from day to day.
 */
export async function listWindows(
  ctx: Ctx,
  creatorId: string,
  communityId: string,
  limit = 2_000,
): Promise<MemberWindow[]> {
  const c = await ownCommunity(ctx, creatorId, communityId);
  const m = s.memberships;
  const now = ctx.now();
  const rows = await ctx.db
    .select({
      id: m.id,
      name: s.members.name,
      username: s.identities.username,
      externalUserId: s.identities.externalUserId,
      desired: m.desired,
      actual: m.actual,
      autoRenew: m.autoRenew,
      banned: m.banned,
      lastRenewalError: m.lastRenewalError,
      desiredReason: m.desiredReason,
      removeAt: m.removeAt,
      waitingFor: m.waitingFor,
      joinedAt: m.joinedAt,
      removedAt: m.removedAt,
      accessGrantedAt: m.accessGrantedAt,
    })
    .from(m)
    .innerJoin(s.members, eq(s.members.id, m.memberId))
    .innerJoin(s.identities, eq(s.identities.id, m.identityId))
    .where(
      and(
        eq(m.communityId, c.id),
        or(
          eq(m.desired, "in"),
          ne(m.actual, "out"),
          and(ne(m.desiredReason, "never_paid"), gte(m.removedAt, new Date(now.getTime() - 30 * DAY))),
        ),
      ),
    )
    .orderBy(asc(m.createdAt), m.id)
    .limit(limit);
  return rows.map((r) => ({
    id: r.id,
    name: r.name ?? r.username ?? r.externalUserId,
    status: statusOf(r, now),
  }));
}

export interface ComingDay {
  /** 0 is today, in UTC. */
  day: number;
  renewing: number;
  ending: number;
}

/** How many places renew or end on each of the coming days. Days without either are left out. */
export async function listComingDays(
  ctx: Ctx,
  creatorId: string,
  communityId: string,
  days = 31,
): Promise<ComingDay[]> {
  const c = await ownCommunity(ctx, creatorId, communityId);
  const m = s.memberships;
  const now = ctx.now();
  // Somebody whose renewal failed is on the way out, unless they pay before `removeAt`.
  const renews = and(eq(m.autoRenew, true), gt(m.paidThrough, now));
  const at = sql`case when ${renews} then ${m.paidThrough} else ${m.removeAt} end`;
  const midnight = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const day = sql<number>`floor(extract(epoch from (${at} - ${midnight.toISOString()}::timestamptz)) / 86400)::int`;
  return ctx.db
    .select({
      day: day.mapWith(Number),
      renewing: sql<number>`count(*) filter (where ${renews})`.mapWith(Number),
      ending: sql<number>`count(*) filter (where not (${renews}))`.mapWith(Number),
    })
    .from(m)
    .where(
      and(
        eq(m.communityId, c.id),
        eq(m.desired, "in"),
        isNotNull(m.removeAt),
        sql`${at} > ${now.toISOString()}::timestamptz`,
        lt(at, new Date(midnight.getTime() + days * DAY).toISOString()),
      ),
    )
    .groupBy(sql`1`)
    .orderBy(sql`1`);
}
