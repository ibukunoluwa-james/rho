import { DAY, HOUR, MINUTE } from "@rho/core";
import { schema as s } from "@rho/db";
import { and, eq, isNotNull, lte, ne } from "drizzle-orm";
import { sweepAccess } from "./access.ts";
import { alertOperator, beat } from "./alerts.ts";
import { setUpBots } from "./bot-setup.ts";
import { type Ctx, errorText } from "./context.ts";
import { sweepEvents } from "./events.ts";
import { sendClaimEmails } from "./imports.ts";
import { resendStuckNotifications } from "./notify.ts";
import { sweepErasures } from "./privacy.ts";
import { cleanUp, sendDailySummaries, sendReminders, sendTaskLists } from "./reminders.ts";
import { collectDueRenewals, sweepBillingEnds } from "./renewals.ts";

export interface TimedTask {
  name: string;
  /** Runs again when this much time has passed, or once a day after this hour (UTC). */
  every: number | { dailyAtHour: number };
  /** Waits for the rest of the same turn, so a fresh start is not reported as a fault. */
  afterOthers?: boolean;
  run(ctx: Ctx): Promise<unknown>;
}

/** Everything that happens because of the clock. The worker, the tests and the demo all use this list. */
export const TIMETABLE: readonly TimedTask[] = [
  { name: "access", every: MINUTE, run: (ctx) => sweepAccess(ctx) },
  { name: "renewals", every: MINUTE, run: (ctx) => collectDueRenewals(ctx) },
  { name: "billing-ends", every: MINUTE, run: sweepBillingEnds },
  { name: "erasures", every: MINUTE, run: sweepErasures },
  { name: "events", every: MINUTE, run: sweepEvents },
  { name: "messages", every: MINUTE, run: resendStuckNotifications },
  { name: "reminders", every: 5 * MINUTE, run: sendReminders },
  { name: "claim-emails", every: MINUTE, run: (ctx) => sendClaimEmails(ctx) },
  { name: "alerts", every: 5 * MINUTE, afterOthers: true, run: alertOperator },
  { name: "polls", every: HOUR, run: queuePolls },
  { name: "health", every: HOUR, run: queueHealthChecks },
  { name: "bots", every: 6 * HOUR, run: setUpBots },
  { name: "gap-checks", every: 6 * HOUR, run: queueGapChecks },
  { name: "daily-summaries", every: { dailyAtHour: 8 }, run: sendDailySummaries },
  { name: "task-lists", every: { dailyAtHour: 8 }, run: sendTaskLists },
  { name: "clean-up", every: { dailyAtHour: 3 }, run: cleanUp },
];

const RETRY_AFTER = 2 * MINUTE;

/**
 * Runs whatever is due. The last run of each task is kept in the database, so a restart does not
 * skip or repeat work, and two workers share the tasks instead of doing them twice.
 */
export class Timetable {
  readonly #running = new Map<string, Promise<void>>();
  readonly #notBefore = new Map<string, number>();
  constructor(
    private readonly ctx: Ctx,
    private readonly tasks: readonly TimedTask[] = TIMETABLE,
  ) {}

  /** Starts everything that is due and waits for it. Call it every few seconds. */
  async tick(): Promise<void> {
    await beat(this.ctx, "worker");
    const start = (last: boolean) =>
      Promise.all(
        this.tasks
          .filter((t) => Boolean(t.afterOthers) === last && !this.#running.has(t.name))
          .map((t) => this.#track(t)),
      );
    await start(false);
    await start(true);
  }

  /** Waits for the tasks that are still busy. */
  async idle(): Promise<void> {
    await Promise.all(this.#running.values());
  }

  async #track(task: TimedTask): Promise<void> {
    const work = this.#runIfDue(task).finally(() => this.#running.delete(task.name));
    this.#running.set(task.name, work);
    await work;
  }

  async #runIfDue(task: TimedTask): Promise<void> {
    if ((this.#notBefore.get(task.name) ?? 0) > this.ctx.now().getTime()) return;
    try {
      if (!(await claim(this.ctx, task))) return;
      await task.run(this.ctx);
      this.#notBefore.delete(task.name);
    } catch (err) {
      this.ctx.log.error({ task: task.name, err: errorText(err) }, "A timed task failed, will try again");
      // Give the turn back, and try again shortly instead of waiting for the next one.
      this.#notBefore.set(task.name, this.ctx.now().getTime() + RETRY_AFTER);
      await this.ctx.db
        .delete(s.heartbeats)
        .where(eq(s.heartbeats.name, `task:${task.name}`))
        .catch(() => {});
    }
  }
}

function dueSince(task: TimedTask, now: Date): Date {
  if (typeof task.every === "number") return new Date(now.getTime() - task.every);
  const today = new Date(now);
  today.setUTCHours(task.every.dailyAtHour, 0, 0, 0);
  return today <= now ? today : new Date(today.getTime() - DAY);
}

async function claim(ctx: Ctx, task: TimedTask): Promise<boolean> {
  const now = ctx.now();
  const since = dueSince(task, now);
  const rows = await ctx.db
    .insert(s.heartbeats)
    .values({ name: `task:${task.name}`, at: now })
    // A daily task that ran exactly at its hour is done for the day, so that one compares strictly.
    .onConflictDoUpdate({
      target: s.heartbeats.name,
      set: { at: now },
      setWhere: lte(s.heartbeats.at, typeof task.every === "number" ? since : new Date(since.getTime() - 1)),
    })
    .returning({ name: s.heartbeats.name });
  return rows.length > 0;
}

async function queuePolls(ctx: Ctx): Promise<void> {
  const rows = await ctx.db
    .select({ id: s.paymentAccounts.id })
    .from(s.paymentAccounts)
    .where(ne(s.paymentAccounts.status, "disabled"));
  for (const a of rows) await ctx.queue.send("poll", { accountId: a.id });
  await beat(ctx, "poll");
}

async function queueHealthChecks(ctx: Ctx): Promise<void> {
  const rows = await ctx.db
    .select({ id: s.communities.id })
    .from(s.communities)
    .where(and(eq(s.communities.status, "active"), isNotNull(s.communities.externalId)));
  for (const c of rows) await ctx.queue.send("health", { communityId: c.id });
}

async function queueGapChecks(ctx: Ctx): Promise<void> {
  const rows = await ctx.db
    .select({ id: s.communities.id })
    .from(s.communities)
    .where(
      and(
        eq(s.communities.status, "active"),
        isNotNull(s.communities.externalId),
        ne(s.communities.platform, "whatsapp"),
      ),
    );
  for (const c of rows) await ctx.queue.send("gap-check", { communityId: c.id });
}
