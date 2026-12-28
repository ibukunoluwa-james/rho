import { PermanentError, type VerifiedWebhook } from "@rho/core";
import { schema as s } from "@rho/db";
import { and, eq, isNull, lt, lte, or } from "drizzle-orm";
import { type Ctx, errorText } from "./context.ts";
import { checkPaymentAccount } from "./health.ts";
import { applyEvent } from "./ledger.ts";
import { applyPlatformBilling } from "./platform-billing.ts";
import { type AccountRow, accountRef } from "./store.ts";
import { handleTelegramUpdate } from "./telegram.ts";

const MAX_ATTEMPTS = 25;

/**
 * Saves a message and returns at once. Processing happens afterwards, so a slow moment on our side
 * never makes the provider think we did not get it. Returns null for a message we already have.
 */
export async function saveEvent(
  ctx: Ctx,
  source: string,
  accountKey: string,
  webhook: VerifiedWebhook,
  opts: { wake?: boolean } = {},
): Promise<string | null> {
  const [row] = await ctx.db
    .insert(s.providerEvents)
    .values({
      source,
      accountKey,
      eventId: webhook.eventId,
      eventType: webhook.eventType,
      payload: webhook.payload as object,
      receivedAt: ctx.now(),
    })
    .onConflictDoNothing()
    .returning({ id: s.providerEvents.id });
  if (!row) return null;
  if (opts.wake !== false)
    await ctx.queue
      .send("event", { eventId: row.id })
      .catch((err) => ctx.log.warn({ err: errorText(err) }, "Could not wake the worker"));
  return row.id;
}

export async function processEvent(ctx: Ctx, eventRowId: string): Promise<void> {
  const [e] = await ctx.db.select().from(s.providerEvents).where(eq(s.providerEvents.id, eventRowId));
  if (!e || e.processedAt) return;
  try {
    const webhook: VerifiedWebhook = { eventId: e.eventId, eventType: e.eventType, payload: e.payload };
    if (e.source === "telegram") await handleTelegramUpdate(ctx, e.accountKey, webhook);
    else if (e.source === "stripe_platform") await applyPlatformBilling(ctx, webhook);
    else await processPaymentWebhook(ctx, e.accountKey, webhook);
    await ctx.db
      .update(s.providerEvents)
      .set({ processedAt: ctx.now(), lastError: null })
      .where(eq(s.providerEvents.id, e.id));
  } catch (err) {
    const attempts = e.attempts + 1;
    const hopeless = err instanceof PermanentError || attempts >= MAX_ATTEMPTS;
    const delay = Math.min(3600, 10 * 2 ** Math.min(attempts, 9));
    ctx.log.error(
      { eventRowId: e.id, type: e.eventType, attempts, err: errorText(err) },
      "Could not process a message",
    );
    await ctx.db
      .update(s.providerEvents)
      .set({
        attempts,
        lastError: errorText(err),
        // The hourly look at the provider's own records is the safety net for these.
        processedAt: hopeless ? ctx.now() : null,
        nextAttemptAt: new Date(ctx.now().getTime() + delay * 1000),
      })
      .where(eq(s.providerEvents.id, e.id));
  }
}

async function processPaymentWebhook(ctx: Ctx, accountId: string, webhook: VerifiedWebhook): Promise<void> {
  const [account] = await ctx.db.select().from(s.paymentAccounts).where(eq(s.paymentAccounts.id, accountId));
  if (!account) return;
  await applyWebhook(ctx, account, webhook);
}

export async function applyWebhook(ctx: Ctx, account: AccountRow, webhook: VerifiedWebhook): Promise<void> {
  const provider = ctx.payments[account.provider];
  if (!provider) return;
  for (const event of await provider.toDomainEvents(webhook, accountRef(ctx, account)))
    await applyEvent(ctx, account, event);
}

/** Messages that were saved but never finished. */
export async function sweepEvents(ctx: Ctx): Promise<number> {
  const now = ctx.now();
  const rows = await ctx.db
    .select({ id: s.providerEvents.id })
    .from(s.providerEvents)
    .where(
      and(
        isNull(s.providerEvents.processedAt),
        lt(s.providerEvents.receivedAt, new Date(now.getTime() - 30_000)),
        or(isNull(s.providerEvents.nextAttemptAt), lte(s.providerEvents.nextAttemptAt, now)),
      ),
    )
    .orderBy(s.providerEvents.receivedAt)
    .limit(500);
  for (const r of rows) await ctx.queue.send("event", { eventId: r.id });
  return rows.length;
}

/**
 * Reads the provider's own history, so a payment is found even when its message never arrived. Goes
 * back two extra hours each time. Everything seen before is ignored by the ledger.
 */
export async function pollAccount(ctx: Ctx, accountId: string): Promise<number> {
  const [account] = await ctx.db.select().from(s.paymentAccounts).where(eq(s.paymentAccounts.id, accountId));
  const provider = account ? ctx.payments[account.provider] : undefined;
  if (!account || !provider || account.status === "disabled") return 0;
  const check = await checkPaymentAccount(ctx, account.id);
  const started = ctx.now();
  const since = new Date((account.polledThrough ?? account.createdAt).getTime() - 2 * 3600_000);
  let seen = 0;
  try {
    for await (const event of provider.listRecentEvents(accountRef(ctx, account), since)) {
      await applyEvent(ctx, account, event);
      seen++;
    }
  } catch (err) {
    // The account is disconnected. The creator has been told, and the next hour tries again.
    if (err instanceof PermanentError && !check.ok) return seen;
    throw err;
  }
  await ctx.db
    .update(s.paymentAccounts)
    .set({ polledThrough: started })
    .where(eq(s.paymentAccounts.id, account.id));
  return seen;
}
