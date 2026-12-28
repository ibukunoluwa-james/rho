import { MINUTE } from "@rho/core";
import { schema as s } from "@rho/db";
import { and, count, eq, isNotNull, isNull, lt, ne, sql } from "drizzle-orm";
import type { Ctx } from "./context.ts";

export async function beat(ctx: Ctx, name: string, detail: Record<string, unknown> = {}): Promise<void> {
  const row = { at: ctx.now(), detail };
  await ctx.db
    .insert(s.heartbeats)
    .values({ name, ...row })
    .onConflictDoUpdate({ target: s.heartbeats.name, set: row });
}

export interface SystemHealth {
  ok: boolean;
  problems: { code: string; message: string }[];
}

/** Whether the whole system is doing its work. The web app answers this, so a dead worker shows. */
export async function systemHealth(ctx: Ctx): Promise<SystemHealth> {
  const now = ctx.now().getTime();
  const ago = (minutes: number) => new Date(now - minutes * MINUTE);
  const problems: SystemHealth["problems"] = [];
  const beats = new Map((await ctx.db.select().from(s.heartbeats)).map((h) => [h.name, h.at.getTime()]));
  const late = (name: string, minutes: number) => (beats.get(name) ?? 0) < now - minutes * MINUTE;
  if (late("worker", 3))
    problems.push({
      code: "worker_stopped",
      message: "The worker has not reported for 3 minutes. Nobody is being added or removed.",
    });
  if (late("poll", 130))
    problems.push({
      code: "poll_stopped",
      message: "Payments have not been double-checked for over 2 hours.",
    });

  const [events] = await ctx.db
    .select({ n: count() })
    .from(s.providerEvents)
    .where(and(isNull(s.providerEvents.processedAt), lt(s.providerEvents.receivedAt, ago(10))));
  if ((events?.n ?? 0) > 0)
    problems.push({
      code: "messages_failing",
      message: `${events?.n} payment or bot messages have been waiting for over 10 minutes.`,
    });
  const [stuck] = await ctx.db
    .select({ n: count() })
    .from(s.memberships)
    .innerJoin(s.communities, eq(s.communities.id, s.memberships.communityId))
    .where(
      and(
        eq(s.communities.status, "active"),
        eq(s.memberships.desired, "out"),
        ne(s.memberships.actual, "out"),
        lt(s.memberships.removeAt, ago(10)),
        isNull(s.memberships.waitingFor),
        isNull(s.memberships.accessErrorCode),
        isNull(s.memberships.holdUntil),
      ),
    );
  if ((stuck?.n ?? 0) > 0)
    problems.push({ code: "removals_stuck", message: `${stuck?.n} removals are more than 10 minutes late.` });
  const [held] = await ctx.db
    .select({ n: count() })
    .from(s.memberships)
    .where(
      and(
        isNotNull(s.memberships.holdUntil),
        eq(s.memberships.desired, "out"),
        ne(s.memberships.actual, "out"),
      ),
    );
  if ((held?.n ?? 0) > 0)
    problems.push({
      code: "provider_unreachable",
      message: `${held?.n} removals are waiting because a payment provider does not answer.`,
    });
  const [mail] = await ctx.db
    .select({ n: count() })
    .from(s.notifications)
    .where(and(eq(s.notifications.status, "failed"), sql`${s.notifications.createdAt} > ${ago(60)}`));
  if ((mail?.n ?? 0) > 5)
    problems.push({
      code: "messages_not_sent",
      message: `${mail?.n} messages to people could not be sent in the last hour.`,
    });
  return { ok: problems.length === 0, problems };
}

/** Emails the operator about new problems, at most once every 6 hours for each kind. */
export async function alertOperator(ctx: Ctx): Promise<void> {
  const to = ctx.config.OPERATOR_EMAIL;
  const { problems } = await systemHealth(ctx);
  for (const p of problems) {
    ctx.log.error({ code: p.code }, p.message);
    if (!to || !ctx.mailer.configured) continue;
    const slot = Math.floor(ctx.now().getTime() / (6 * 60 * MINUTE));
    const [first] = await ctx.db
      .insert(s.notifications)
      .values({
        dedupeKey: `operator:${p.code}:${slot}`,
        kind: "operator_alert",
        status: "sent",
        channel: "email",
        createdAt: ctx.now(),
        sentAt: ctx.now(),
      })
      .onConflictDoNothing()
      .returning({ id: s.notifications.id });
    if (first)
      await ctx.mailer.send({
        to,
        subject: `${ctx.config.APP_NAME}: ${p.code}`,
        text: `${p.message}\n\n${ctx.config.APP_URL}/api/health`,
      });
  }
}
