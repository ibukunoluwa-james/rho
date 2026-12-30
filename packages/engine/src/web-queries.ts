import { DAY, PermanentError, type Provider } from "@rho/core";
import { newSecret, schema as s } from "@rho/db";
import { paystackAccountId } from "@rho/payments";
import type { DiscordInvite } from "@rho/platforms";
import { and, asc, count, desc, eq, ilike, isNull, like, ne, or } from "drizzle-orm";
import { ownCommunity, savePaymentAccount, UserError, usePaymentAccount } from "./communities.ts";
import type { Ctx } from "./context.ts";
import { issueToken } from "./creators.ts";
import type { GapRunRow } from "./gap.ts";
import { checkHealth, checkPaymentAccount } from "./health.ts";
import { claimUrl } from "./imports.ts";
import {
  type AccountRow,
  accountRef,
  type CommunityRow,
  type MembershipRow,
  type PlanRow,
  SECRET,
} from "./store.ts";

/** Reads and small steps that only the web app needs. Everything for creators checks the owner first. */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/* ------------------------------------------------------------ member side */

export async function findCommunityBySlug(ctx: Ctx, slug: string): Promise<CommunityRow | null> {
  const [c] = await ctx.db
    .select()
    .from(s.communities)
    .where(and(eq(s.communities.slug, slug), ne(s.communities.status, "archived")));
  return c ?? null;
}

export interface OwnMembership {
  membership: Omit<MembershipRow, "authorizationEnc">;
  community: CommunityRow;
  plan: PlanRow | null;
}

function toOwn(row: { m: MembershipRow; c: CommunityRow; plan: PlanRow | null }): OwnMembership {
  const { authorizationEnc: _card, ...membership } = row.m;
  return { membership, community: row.c, plan: row.plan };
}

/** One person's membership of one community, found through the account they signed in with. */
export async function findOwnMembership(
  ctx: Ctx,
  communityId: string,
  identityId: string,
): Promise<OwnMembership | null> {
  const [row] = await ctx.db
    .select({ m: s.memberships, c: s.communities, plan: s.plans })
    .from(s.memberships)
    .innerJoin(s.communities, eq(s.communities.id, s.memberships.communityId))
    .leftJoin(s.plans, eq(s.plans.id, s.memberships.planId))
    .where(and(eq(s.memberships.communityId, communityId), eq(s.memberships.identityId, identityId)));
  return row ? toOwn(row) : null;
}

/** Some payments, like bank transfers, are confirmed days after the member came back from paying. */
const CONFIRMING_LIFE = 7 * DAY;

export async function newestCheckout(
  ctx: Ctx,
  membershipId: string,
): Promise<{ completedAt: Date | null; createdAt: Date } | null> {
  const [last] = await ctx.db
    .select({ completedAt: s.checkouts.completedAt, createdAt: s.checkouts.createdAt })
    .from(s.checkouts)
    .where(eq(s.checkouts.membershipId, membershipId))
    .orderBy(desc(s.checkouts.createdAt))
    .limit(1);
  return last ?? null;
}

/** Since when the newest checkout waits for its payment to be confirmed. Null when it does not. */
export async function paymentPendingSince(ctx: Ctx, membershipId: string): Promise<Date | null> {
  const last = await newestCheckout(ctx, membershipId);
  if (!last || last.completedAt) return null;
  return last.createdAt.getTime() > ctx.now().getTime() - CONFIRMING_LIFE ? last.createdAt : null;
}

export async function listOwnMemberships(ctx: Ctx, memberId: string): Promise<OwnMembership[]> {
  const rows = await ctx.db
    .select({ m: s.memberships, c: s.communities, plan: s.plans })
    .from(s.memberships)
    .innerJoin(s.communities, eq(s.communities.id, s.memberships.communityId))
    .leftJoin(s.plans, eq(s.plans.id, s.memberships.planId))
    .where(
      and(
        eq(s.memberships.memberId, memberId),
        or(ne(s.memberships.desiredReason, "never_paid"), eq(s.memberships.banned, true)),
      ),
    )
    .orderBy(desc(s.memberships.createdAt));
  return rows.map(toOwn);
}

/** The member fixed something themselves, for example by signing in again. Tries to let them in now. */
export async function memberRetryAccess(ctx: Ctx, communityId: string, identityId: string): Promise<boolean> {
  const [m] = await ctx.db
    .update(s.memberships)
    .set({
      accessAttempts: 0,
      accessErrorCode: null,
      nextAccessAttemptAt: null,
      waitingFor: null,
      restoredAt: null,
    })
    .where(
      and(
        eq(s.memberships.communityId, communityId),
        eq(s.memberships.identityId, identityId),
        eq(s.memberships.desired, "in"),
        ne(s.memberships.actual, "in"),
      ),
    )
    .returning({ id: s.memberships.id });
  if (!m) return false;
  await ctx.queue.send("access", { membershipId: m.id });
  return true;
}

/* ----------------------------------------------------------- creator side */

export interface ActivityItem {
  id: number;
  at: Date;
  actor: "system" | "creator" | "member" | "provider";
  action: string;
  reason: string | null;
  detail: Record<string, unknown>;
  membershipId: string | null;
  memberName: string | null;
}

export async function listActivity(
  ctx: Ctx,
  creatorId: string,
  communityId: string,
  limit = 12,
): Promise<ActivityItem[]> {
  const c = await ownCommunity(ctx, creatorId, communityId);
  const rows = await ctx.db
    .select({ a: s.auditLog, name: s.members.name, username: s.identities.username })
    .from(s.auditLog)
    .leftJoin(s.memberships, eq(s.memberships.id, s.auditLog.membershipId))
    .leftJoin(s.members, eq(s.members.id, s.memberships.memberId))
    .leftJoin(s.identities, eq(s.identities.id, s.memberships.identityId))
    .where(eq(s.auditLog.communityId, c.id))
    .orderBy(desc(s.auditLog.at), desc(s.auditLog.id))
    .limit(limit);
  return rows.map(({ a, name, username }) => ({
    id: a.id,
    at: a.at,
    actor: a.actor,
    action: a.action,
    reason: a.reason,
    detail: a.detail,
    membershipId: a.membershipId,
    memberName: name ?? username,
  }));
}

export async function listGapRuns(
  ctx: Ctx,
  creatorId: string,
  communityId: string,
  limit = 12,
): Promise<GapRunRow[]> {
  const c = await ownCommunity(ctx, creatorId, communityId);
  return ctx.db
    .select()
    .from(s.gapRuns)
    .where(eq(s.gapRuns.communityId, c.id))
    .orderBy(desc(s.gapRuns.startedAt))
    .limit(limit);
}

export async function requestGapCheck(ctx: Ctx, creatorId: string, communityId: string): Promise<void> {
  const c = await ownCommunity(ctx, creatorId, communityId);
  if (c.status !== "active")
    throw new UserError(
      c.status === "paused"
        ? "Open the community again first. Nothing is checked while it is paused."
        : "Open the community first. The first check runs right after that.",
    );
  await ctx.queue.send("gap-check", { communityId: c.id });
}

export async function requestHealthCheck(
  ctx: Ctx,
  creatorId: string,
  communityId: string,
): Promise<CommunityRow> {
  const c = await ownCommunity(ctx, creatorId, communityId);
  await checkHealth(ctx, c.id);
  return ownCommunity(ctx, creatorId, communityId);
}

/** Accounts a membership could be moved to: known here, and without access of their own. */
export async function findMoveTargets(
  ctx: Ctx,
  creatorId: string,
  communityId: string,
  exceptMembershipId: string,
  search: string,
): Promise<{ id: string; name: string | null; username: string | null; externalUserId: string }[]> {
  const c = await ownCommunity(ctx, creatorId, communityId);
  const term = search.trim().slice(0, 100);
  if (!term) return [];
  const pattern = `%${term.replace(/[\\%_]/g, "\\$&")}%`;
  return ctx.db
    .select({
      id: s.memberships.id,
      name: s.members.name,
      username: s.identities.username,
      externalUserId: s.identities.externalUserId,
    })
    .from(s.memberships)
    .innerJoin(s.members, eq(s.members.id, s.memberships.memberId))
    .innerJoin(s.identities, eq(s.identities.id, s.memberships.identityId))
    .where(
      and(
        eq(s.memberships.communityId, c.id),
        eq(s.memberships.desired, "out"),
        eq(s.memberships.banned, false),
        ne(s.memberships.id, exceptMembershipId),
        or(
          ilike(s.members.name, pattern),
          ilike(s.members.email, pattern),
          ilike(s.identities.username, pattern),
          eq(s.identities.externalUserId, term),
        ),
      ),
    )
    .orderBy(asc(s.members.name))
    .limit(20);
}

/** Imported members who have not claimed their place, with the link the creator can send them. */
export async function listUnclaimed(
  ctx: Ctx,
  creatorId: string,
  communityId: string,
  { search = "", page = 1, pageSize = 50 }: { search?: string; page?: number; pageSize?: number } = {},
) {
  const c = await ownCommunity(ctx, creatorId, communityId);
  const term = search.trim().slice(0, 100);
  const pattern = `%${term.replace(/[\\%_]/g, "\\$&")}%`;
  const where = and(
    eq(s.importRows.communityId, c.id),
    isNull(s.importRows.claimedAt),
    term
      ? or(
          ilike(s.importRows.name, pattern),
          ilike(s.importRows.email, pattern),
          ilike(s.importRows.username, pattern),
          eq(s.importRows.externalUserId, term),
        )
      : undefined,
  );
  const rows = await ctx.db
    .select()
    .from(s.importRows)
    .where(where)
    .orderBy(asc(s.importRows.paidUntil), s.importRows.id)
    .limit(pageSize)
    .offset((page - 1) * pageSize);
  const [total] = await ctx.db.select({ n: count() }).from(s.importRows).where(where);
  const items = [];
  for (const r of rows)
    items.push({
      id: r.id,
      name: r.name,
      email: r.email,
      username: r.username,
      externalUserId: r.externalUserId,
      paidUntil: r.paidUntil,
      url: await claimUrl(ctx, c, r.id),
    });
  return { items, total: total?.n ?? 0 };
}

export async function setDailySummary(ctx: Ctx, creatorId: string, on: boolean): Promise<void> {
  await ctx.db.update(s.creators).set({ dailySummary: on }).where(eq(s.creators.id, creatorId));
}

/* ------------------------------------------------------- open invite links */

/** The server's open invite links, or null when the bot is not allowed to read them. */
export async function listOpenInvites(
  ctx: Ctx,
  creatorId: string,
  communityId: string,
): Promise<DiscordInvite[] | null> {
  const c = await ownCommunity(ctx, creatorId, communityId);
  if (c.platform !== "discord" || !c.externalId || !ctx.discord) return null;
  try {
    return await ctx.discord.listInvites(c.externalId);
  } catch (err) {
    if (err instanceof PermanentError) return null;
    throw err;
  }
}

export async function deleteOpenInvite(
  ctx: Ctx,
  creatorId: string,
  communityId: string,
  code: string,
): Promise<void> {
  // The code alone would work for any server the bot is in, so it must be on this server's list.
  const invites = await listOpenInvites(ctx, creatorId, communityId);
  if (!invites || !ctx.discord)
    throw new UserError(
      "The bot may not delete invites here. Delete them in Discord, under Server Settings > Invites.",
    );
  if (invites.some((i) => i.code === code)) await ctx.discord.deleteInvite(code);
  await checkHealth(ctx, communityId);
}

/* -------------------------------------------------------- payment accounts */

/** Opens (or resumes) Stripe's own setup pages for the creator's account. */
export async function startStripeSetup(
  ctx: Ctx,
  creatorId: string,
  input: { country?: string; communityId?: string },
): Promise<string> {
  if (!ctx.stripe) throw new UserError("Card payments are not set up on this server.");
  if (input.communityId) await ownCommunity(ctx, creatorId, input.communityId);
  const [creator] = await ctx.db.select().from(s.creators).where(eq(s.creators.id, creatorId));
  if (!creator) throw new UserError("Please sign in again.");
  const [existing] = await ctx.db
    .select()
    .from(s.paymentAccounts)
    .where(and(eq(s.paymentAccounts.creatorId, creatorId), eq(s.paymentAccounts.provider, "stripe")))
    .orderBy(desc(s.paymentAccounts.createdAt))
    .limit(1);
  let account: AccountRow | undefined = existing;
  if (!account) {
    if (!input.country) throw new UserError("Please choose the country your business is in.");
    const { accountId } = await ctx.stripe.createConnectedAccount({
      email: creator.email,
      country: input.country,
      creatorId,
    });
    account = await savePaymentAccount(ctx, creatorId, {
      provider: "stripe",
      externalId: accountId,
      country: input.country,
    });
  }
  const query = input.communityId ? `?community=${input.communityId}` : "";
  const link = await ctx.stripe.createOnboardingLink(account.externalId, {
    returnUrl: `${ctx.config.APP_URL}/api/stripe/connect/return${query}`,
    refreshUrl: `${ctx.config.APP_URL}/api/stripe/connect/start${query}`,
  });
  return link.url;
}

/** Back from Stripe. Reads the account's state and uses it for the community the creator came from. */
export async function finishStripeSetup(ctx: Ctx, creatorId: string, communityId?: string): Promise<void> {
  const [account] = await ctx.db
    .select()
    .from(s.paymentAccounts)
    .where(and(eq(s.paymentAccounts.creatorId, creatorId), eq(s.paymentAccounts.provider, "stripe")))
    .orderBy(desc(s.paymentAccounts.createdAt))
    .limit(1);
  if (!account) return;
  await checkPaymentAccount(ctx, account.id);
  if (communityId) await usePaymentAccount(ctx, creatorId, communityId, account.id);
}

/** Tries the key at Paystack before saving it. */
export async function connectPaystack(
  ctx: Ctx,
  creatorId: string,
  rawKey: string,
  communityId?: string,
): Promise<{ problems: string[] }> {
  const provider = ctx.payments.paystack;
  if (!provider) throw new UserError("Paystack is not set up on this server.");
  if (communityId) await ownCommunity(ctx, creatorId, communityId);
  const secret = rawKey.trim();
  const externalId = paystackAccountId(secret);
  const check = await provider.checkAccount({ id: "new", provider: "paystack", externalId, secret });
  if (!check.ok) throw new UserError(check.problems[0] ?? "Paystack did not accept this key.");
  await replaceDeadPaystackKey(ctx, creatorId, externalId, secret);
  const account = await savePaymentAccount(ctx, creatorId, {
    provider: "paystack",
    externalId,
    secret,
    country: check.country,
  });
  await checkPaymentAccount(ctx, account.id);
  if (communityId) await usePaymentAccount(ctx, creatorId, communityId, account.id);
  return { problems: check.problems };
}

/**
 * A creator who makes a new key at Paystack kills the old one. The members of the old key move along,
 * otherwise none of them could be renewed or refunded any more.
 */
async function replaceDeadPaystackKey(
  ctx: Ctx,
  creatorId: string,
  externalId: string,
  secret: string,
): Promise<void> {
  const accounts = await ctx.db
    .select()
    .from(s.paymentAccounts)
    .where(and(eq(s.paymentAccounts.creatorId, creatorId), eq(s.paymentAccounts.provider, "paystack")));
  if (accounts.some((a) => a.externalId === externalId)) return;
  for (const a of accounts.sort((x, y) => y.createdAt.getTime() - x.createdAt.getTime())) {
    const old = await ctx.payments.paystack?.checkAccount(accountRef(ctx, a));
    if (!old || old.ok) continue;
    await ctx.db
      .update(s.paymentAccounts)
      .set({ externalId, secretEnc: ctx.vault.encrypt(secret, SECRET.paymentKey) })
      .where(eq(s.paymentAccounts.id, a.id));
    return;
  }
}

export async function recheckPaymentAccount(
  ctx: Ctx,
  creatorId: string,
  accountId: string,
): Promise<{ ok: boolean; problems: string[] }> {
  const [a] = UUID.test(accountId)
    ? await ctx.db
        .select({ id: s.paymentAccounts.id })
        .from(s.paymentAccounts)
        .where(and(eq(s.paymentAccounts.id, accountId), eq(s.paymentAccounts.creatorId, creatorId)))
    : [];
  if (!a) throw new UserError("This payment account does not exist.", "not_found");
  return checkPaymentAccount(ctx, a.id);
}

/* ---------------------------------------------------------------- Telegram */

/** A one-time link that ties the creator's Telegram account to their account here. */
export async function startTelegramLink(ctx: Ctx, creatorId: string): Promise<string> {
  const username = ctx.config.TELEGRAM_BOT_USERNAME;
  if (!username || !ctx.config.TELEGRAM_BOT_TOKEN)
    throw new UserError("Telegram is not set up on this server.");
  const code = await issueToken(ctx, "telegram_link", creatorId, {}, 30, newSecret(24));
  return ctx.telegram.botLink(username, code);
}

/** The creator's bot for this community, without its token. */
export async function getCommunityBot(
  ctx: Ctx,
  c: Pick<CommunityRow, "botId">,
): Promise<{
  username: string;
  name: string;
  ready: boolean;
  active: boolean;
  addToGroupUrl: string;
  addToChannelUrl: string;
} | null> {
  if (!c.botId) return null;
  const [b] = await ctx.db.select().from(s.bots).where(eq(s.bots.id, c.botId));
  if (!b) return null;
  return {
    username: b.username,
    name: b.name || b.username,
    ready: b.readyAt !== null,
    active: b.status === "active",
    addToGroupUrl: ctx.telegram.addToGroupLink(b.username),
    addToChannelUrl: ctx.telegram.addToChannelLink(b.username),
  };
}

/* --------------------------------------------------- incoming messages */

export async function findAccountForMessage(
  ctx: Ctx,
  by: { id: string } | { provider: Provider; externalId: string },
): Promise<AccountRow | null> {
  if ("id" in by && !UUID.test(by.id)) return null;
  const where =
    "id" in by
      ? eq(s.paymentAccounts.id, by.id)
      : and(eq(s.paymentAccounts.provider, by.provider), eq(s.paymentAccounts.externalId, by.externalId));
  const [a] = await ctx.db.select().from(s.paymentAccounts).where(where);
  return a ?? null;
}

export async function findBotSecret(ctx: Ctx, botId: string): Promise<string | null> {
  if (!UUID.test(botId)) return null;
  const [b] = await ctx.db.select({ secret: s.bots.webhookSecret }).from(s.bots).where(eq(s.bots.id, botId));
  return b?.secret ?? null;
}

export async function isEventProcessed(ctx: Ctx, eventRowId: string): Promise<boolean> {
  const [e] = await ctx.db
    .select({ at: s.providerEvents.processedAt })
    .from(s.providerEvents)
    .where(eq(s.providerEvents.id, eventRowId));
  return Boolean(e?.at);
}

/** Development only: messages that would have been emails. */
export async function listDevMail(
  ctx: Ctx,
  limit = 40,
): Promise<{ id: string; at: Date; to: string; subject: string; text: string }[]> {
  const rows = await ctx.db
    .select()
    .from(s.heartbeats)
    .where(like(s.heartbeats.name, "mail:%"))
    .orderBy(desc(s.heartbeats.at))
    .limit(limit);
  return rows.map((r) => ({
    id: r.name,
    at: r.at,
    to: String(r.detail.to ?? ""),
    subject: String(r.detail.subject ?? ""),
    text: String(r.detail.text ?? ""),
  }));
}
