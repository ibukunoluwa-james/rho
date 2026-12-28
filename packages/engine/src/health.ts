import { PermanentError } from "@rho/core";
import { type HealthProblem, schema as s } from "@rho/db";
import { DISCORD_WARNING_CODES } from "@rho/platforms";
import { and, eq } from "drizzle-orm";
import { type Ctx, errorText, inTx } from "./context.ts";
import { notifyCreator } from "./notify.ts";
import { accountRef, communityRef } from "./store.ts";

/** Worth showing on the setup page. They do not stop a community from working, so no email. */
export const HEALTH_WARNINGS: ReadonlySet<string> = new Set([
  ...DISCORD_WARNING_CODES,
  "chat_is_public",
  "messages_off",
  "no_template",
]);

export async function checkHealth(ctx: Ctx, communityId: string): Promise<HealthProblem[]> {
  const [c] = await ctx.db.select().from(s.communities).where(eq(s.communities.id, communityId));
  const platform = c ? ctx.platforms[c.platform] : undefined;
  if (!c?.externalId || !platform) return [];
  let problems: HealthProblem[];
  let count: number | undefined;
  try {
    const report = await platform.checkHealth(await communityRef(ctx, c));
    problems = report.problems;
    count = report.memberCount;
  } catch (err) {
    // A short outage is not the creator's problem.
    if (!(err instanceof PermanentError)) {
      ctx.log.warn({ communityId, err: errorText(err) }, "Could not check the bot's rights");
      return c.healthProblems;
    }
    problems = [{ code: err.code, message: err.userMessage, fix: "Open the setup page and connect again." }];
  }
  const known = new Set(c.healthProblems.map((p) => p.code));
  const now = ctx.now();
  await inTx(ctx, async (tx, after) => {
    await tx
      .update(s.communities)
      .set({
        healthProblems: problems,
        healthCheckedAt: now,
        ...(count !== undefined ? { memberCount: count } : {}),
      })
      .where(eq(s.communities.id, c.id));
    if (c.status !== "active") return;
    for (const p of problems)
      if (!known.has(p.code) && !HEALTH_WARNINGS.has(p.code))
        await notifyCreator(ctx, tx, after, {
          communityId: c.id,
          kind: "health_problem",
          key: `${c.id}:${p.code}:${now.toISOString().slice(0, 10)}`,
          data: { message: p.message, fix: p.fix },
        });
  });
  return problems;
}

export async function checkPaymentAccount(
  ctx: Ctx,
  accountId: string,
): Promise<{ ok: boolean; problems: string[] }> {
  const [a] = await ctx.db.select().from(s.paymentAccounts).where(eq(s.paymentAccounts.id, accountId));
  const provider = a ? ctx.payments[a.provider] : undefined;
  if (!a || !provider) return { ok: false, problems: ["This payment method is not set up on this server."] };
  const check = await provider.checkAccount(accountRef(ctx, a));
  await inTx(ctx, async (tx, after) => {
    await tx
      .update(s.paymentAccounts)
      .set({
        status: check.ok ? "active" : "pending",
        problems: check.problems,
        country: check.country ?? a.country,
        defaultCurrency: check.defaultCurrency ?? a.defaultCurrency,
      })
      .where(eq(s.paymentAccounts.id, a.id));
    if (check.ok || a.status !== "active") return;
    // It worked before. Nobody new can pay until this is fixed, so the creator must hear about it.
    const affected = await tx
      .select({ id: s.communities.id })
      .from(s.communities)
      .where(and(eq(s.communities.paymentAccountId, a.id), eq(s.communities.status, "active")));
    for (const c of affected)
      await notifyCreator(ctx, tx, after, {
        communityId: c.id,
        kind: "health_problem",
        key: `${c.id}:payment_account:${ctx.now().toISOString().slice(0, 10)}`,
        data: {
          message: check.problems[0] ?? "Your payment account cannot take payments.",
          fix: "Open your payment account settings and connect it again.",
        },
      });
  });
  return check;
}
