import { describePeriod, type VerifiedWebhook } from "@rho/core";
import { newSecret, schema as s } from "@rho/db";
import { decodeInvoicePayload } from "@rho/payments";
import {
  type BotCommunity,
  type ChatConnection,
  handleManagerUpdate,
  handleMemberUpdate,
  type ManagerBackend,
  type ManagerState,
  type MemberBotBackend,
  type MemberState,
  parseUpdate,
  type TelegramPerson,
} from "@rho/platforms";
import { and, asc, eq, inArray, isNull, ne, or } from "drizzle-orm";
import { botWebhookUrl } from "./bot-setup.ts";
import { slugify } from "./communities.ts";
import type { Ctx } from "./context.ts";
import { peekToken, useToken } from "./creators.ts";
import { applyWebhook } from "./events.ts";
import { reportPresence } from "./gap.ts";
import { claimPlace } from "./imports.ts";
import { ensureMembership, getOpenState, refusePurchase, saveIdentity, startCheckout } from "./joining.ts";
import { memberSetAutoRenew } from "./members.ts";
import { audit, type CommunityRow, type IdentityRow, SECRET } from "./store.ts";

/** The account key under which updates of our own main bot are saved. */
export const MAIN_BOT = "main";
type BotRow = typeof s.bots.$inferSelect;

/**
 * Handles one update. Money first: the payment is in the ledger before the conversation continues, so
 * "Join the group" is never offered for a payment we did not record.
 */
export async function handleTelegramUpdate(
  ctx: Ctx,
  accountKey: string,
  webhook: VerifiedWebhook,
): Promise<void> {
  const update = parseUpdate(webhook.payload);
  if (accountKey === MAIN_BOT) {
    const token = ctx.config.TELEGRAM_BOT_TOKEN;
    if (token)
      await handleManagerUpdate(update, { token, telegram: ctx.telegram, backend: managerBackend(ctx) });
    return;
  }
  const [bot] = await ctx.db.select().from(s.bots).where(eq(s.bots.id, accountKey));
  if (bot?.status !== "active") return;
  const [account] = await ctx.db
    .select()
    .from(s.paymentAccounts)
    .where(and(eq(s.paymentAccounts.provider, "stars"), eq(s.paymentAccounts.externalId, bot.telegramBotId)));
  if (account) await applyWebhook(ctx, account, webhook);
  await handleMemberUpdate(update, {
    token: ctx.vault.decrypt(bot.tokenEnc, SECRET.botToken),
    username: bot.username,
    telegram: ctx.telegram,
    backend: memberBackend(ctx, bot),
  });
}

/* --------------------------------------------------------------- creator bots */

export function memberBackend(ctx: Ctx, bot: BotRow): MemberBotBackend {
  const findIdentity = async (userId: string): Promise<IdentityRow | null> => {
    const [i] = await ctx.db
      .select()
      .from(s.identities)
      .where(and(eq(s.identities.platform, "telegram"), eq(s.identities.externalUserId, userId)));
    return i ?? null;
  };
  /** Only communities of this bot. The id may have travelled through a button. */
  const ownCommunity = async (communityId: string): Promise<CommunityRow | null> => {
    const [c] = await ctx.db
      .select()
      .from(s.communities)
      .where(and(eq(s.communities.id, communityId), eq(s.communities.botId, bot.id)));
    return c ?? null;
  };
  const findMembership = async (communityId: string, userId: string) => {
    const [row] = await ctx.db
      .select({ m: s.memberships, member: s.members, identity: s.identities, c: s.communities })
      .from(s.memberships)
      .innerJoin(s.identities, eq(s.identities.id, s.memberships.identityId))
      .innerJoin(s.members, eq(s.members.id, s.memberships.memberId))
      .innerJoin(s.communities, eq(s.communities.id, s.memberships.communityId))
      .where(
        and(
          eq(s.memberships.communityId, communityId),
          eq(s.communities.botId, bot.id),
          eq(s.identities.platform, "telegram"),
          eq(s.identities.externalUserId, userId),
        ),
      );
    return row ?? null;
  };
  const byChat = async (chatId: string): Promise<CommunityRow | null> => {
    const [c] = await ctx.db
      .select()
      .from(s.communities)
      .where(
        and(
          eq(s.communities.platform, "telegram"),
          eq(s.communities.externalId, chatId),
          eq(s.communities.botId, bot.id),
        ),
      );
    return c ?? null;
  };
  const identify = (p: TelegramPerson, canMessage?: boolean) =>
    saveIdentity(ctx, {
      platform: "telegram",
      externalUserId: p.userId,
      username: p.username,
      displayName: p.displayName,
      canMessage,
    });
  const connection = (c: CommunityRow): ChatConnection => ({
    communityId: c.id,
    communityName: c.name,
    needsInviteLink: !c.inviteLink,
  });

  return {
    async getState(userId) {
      const [row] = await ctx.db
        .select()
        .from(s.botStates)
        .where(and(eq(s.botStates.botId, bot.id), eq(s.botStates.userId, userId)));
      return (row?.state as MemberState | undefined) ?? null;
    },
    async setState(userId, state) {
      await saveState(ctx, bot.id, userId, { ...state });
    },

    async listCommunities(): Promise<BotCommunity[]> {
      const rows = await ctx.db
        .select()
        .from(s.communities)
        .where(and(eq(s.communities.botId, bot.id), ne(s.communities.status, "archived")))
        .orderBy(asc(s.communities.createdAt));
      const out: BotCommunity[] = [];
      for (const c of rows) {
        const { plans } = await getOpenState(ctx, c);
        out.push({
          id: c.id,
          slug: c.slug,
          name: c.name,
          description: c.description,
          termsText: c.termsText,
          supportContact: c.supportContact ?? ctx.config.SUPPORT_EMAIL ?? "the organiser",
          plans: plans
            .map((p) => ({
              id: p.id,
              name: p.name,
              description: p.description,
              kind: p.kind,
              stars: p.amountMinor,
              periodText:
                p.periodCount === 1
                  ? `1 ${p.periodUnit}`
                  : describePeriod({ unit: p.periodUnit, count: p.periodCount }),
            }))
            .sort((a, b) => a.stars - b.stars),
        });
      }
      return out;
    },

    async getProfile(communityId, userId) {
      const row = await findMembership(communityId, userId);
      if (!row) return null;
      return {
        agreedToTerms: row.m.agreedToTermsAt !== null && row.m.agreedToTermsAt >= row.c.termsUpdatedAt,
        // A name taken from Telegram counts as answered only once the person confirmed it.
        name: row.m.agreedToTermsAt ? row.member.name : null,
        email: row.member.email,
        country: row.member.country,
      };
    },
    async saveProfile(communityId, person, patch) {
      const c = await ownCommunity(communityId);
      if (!c) return;
      const { identity } = await identify(person);
      const m = await ensureMembership(ctx.db, c.id, identity);
      const { agreedToTerms, ...details } = patch;
      if (agreedToTerms)
        await ctx.db
          .update(s.memberships)
          .set({ agreedToTermsAt: ctx.now() })
          .where(eq(s.memberships.id, m.id));
      if (Object.keys(details).length > 0)
        await ctx.db
          .update(s.members)
          .set({ ...details, erasedAt: null })
          .where(eq(s.members.id, identity.memberId));
    },
    async getStatus(communityId, userId) {
      const row = await findMembership(communityId, userId);
      const c = row?.c ?? (await ownCommunity(communityId));
      const joinUrl = c?.inviteLink ?? null;
      if (!row)
        return {
          state: "none",
          planName: null,
          endsAt: null,
          autoRenew: false,
          isSubscription: false,
          inside: false,
          joinUrl,
        };
      const { m } = row;
      const [plan] = m.planId
        ? await ctx.db.select({ name: s.plans.name }).from(s.plans).where(eq(s.plans.id, m.planId))
        : [];
      const active = m.desired === "in" && (!m.removeAt || m.removeAt > ctx.now());
      return {
        state: m.banned ? "blocked" : active ? "active" : m.desiredReason === "never_paid" ? "none" : "ended",
        planName: plan?.name ?? null,
        endsAt: (m.autoRenew ? m.paidThrough : m.removeAt)?.toISOString() ?? null,
        autoRenew: m.autoRenew,
        isSubscription: m.planKind === "renewing" && !m.billingEndRequestedAt,
        inside: m.actual === "in",
        joinUrl,
      };
    },

    async startCheckout(communityId, planId, userId) {
      const c = await ownCommunity(communityId);
      const identity = await findIdentity(userId);
      if (!c || !identity) return { ok: false, reason: "plan_closed" };
      const link = ctx.telegram.botLink(bot.username);
      const r = await startCheckout(ctx, {
        communityId: c.id,
        planId,
        identityId: identity.id,
        successUrl: link,
        cancelUrl: link,
      });
      if (r.ok) return { ok: true, invoiceUrl: r.url };
      if (
        r.reason === "blocked" ||
        r.reason === "already_renewing" ||
        r.reason === "paid_ahead" ||
        r.reason === "try_later"
      )
        return { ok: false, reason: r.reason };
      return { ok: false, reason: "plan_closed" };
    },

    async checkPreCheckout(q) {
      const payload = decodeInvoicePayload(q.invoicePayload);
      if (!payload) return { ok: false, reason: "unknown_invoice" };
      const [row] = await ctx.db
        .select({ m: s.memberships, identity: s.identities, c: s.communities })
        .from(s.memberships)
        .innerJoin(s.identities, eq(s.identities.id, s.memberships.identityId))
        .innerJoin(s.communities, eq(s.communities.id, s.memberships.communityId))
        .where(and(eq(s.memberships.id, payload.membershipId), eq(s.communities.botId, bot.id)));
      if (!row) return { ok: false, reason: "unknown_invoice" };
      if (row.identity.externalUserId !== q.userId) return { ok: false, reason: "wrong_person" };
      const { plans } = await getOpenState(ctx, row.c);
      const plan = plans.find((p) => p.id === payload.planId);
      if (!plan) return { ok: false, reason: "plan_closed" };
      if (q.currency !== plan.currency || q.amount !== plan.amountMinor)
        return { ok: false, reason: "price_changed" };
      const refusal = refusePurchase(row.m, plan, ctx.now());
      if (
        refusal?.reason === "blocked" ||
        refusal?.reason === "already_renewing" ||
        refusal?.reason === "paid_ahead"
      )
        return { ok: false, reason: refusal.reason };
      return { ok: true };
    },
    async paymentReceived(notice) {
      const payload = decodeInvoicePayload(notice.invoicePayload);
      if (!payload) return null;
      const [row] = await ctx.db
        .select({ communityId: s.memberships.communityId })
        .from(s.memberships)
        .innerJoin(s.communities, eq(s.communities.id, s.memberships.communityId))
        .where(and(eq(s.memberships.id, payload.membershipId), eq(s.communities.botId, bot.id)));
      return row ? { communityId: row.communityId } : null;
    },
    async setAutoRenew(communityId, userId, autoRenew) {
      const row = await findMembership(communityId, userId);
      if (!row) return { ok: false, reason: "no_subscription" };
      const r = await memberSetAutoRenew(ctx, row.m.id, row.identity.id, autoRenew);
      return r.ok ? { ok: true } : { ok: false, reason: "no_subscription" };
    },
    async claimPlace(token, person) {
      const { identity } = await identify(person, true);
      return claimPlace(ctx, token, identity);
    },

    async hasAccess(chatId, userId) {
      const c = await byChat(chatId);
      if (!c) return { known: false };
      const row = await findMembership(c.id, userId);
      const now = ctx.now();
      const paid = Boolean(
        row && !row.m.banned && row.m.desired === "in" && (!row.m.removeAt || row.m.removeAt > now),
      );
      const [ex] = await ctx.db
        .select()
        .from(s.exemptions)
        .where(and(eq(s.exemptions.communityId, c.id), eq(s.exemptions.externalUserId, userId)));
      const allowed = paid || (Boolean(ex) && (!ex?.endsAt || ex.endsAt > now) && !row?.m.banned);
      return { known: true, allowed, communityId: c.id, communityName: c.name, communitySlug: c.slug };
    },
    async reportPresence(r) {
      const c = await byChat(r.chatId);
      if (!c) return;
      const [seen] = await ctx.db
        .select({ seenAt: s.observedMembers.seenAt })
        .from(s.observedMembers)
        .where(and(eq(s.observedMembers.communityId, c.id), eq(s.observedMembers.externalUserId, r.userId)));
      // Telegram gives whole seconds, so equal times are not older.
      if (seen && Math.floor(seen.seenAt.getTime() / 1000) > Math.floor(new Date(r.at).getTime() / 1000))
        return;
      await reportPresence(ctx, c.id, {
        externalUserId: r.userId,
        presence: r.presence,
        isBot: r.isBot,
        isProtected: r.isProtected,
        displayName: r.displayName,
      });
    },
    async reportBotStatus(r) {
      const now = ctx.now();
      let c = await byChat(r.chatId);
      if (r.status !== "admin") {
        if (c) {
          await ctx.db
            .update(s.communities)
            .set({
              healthProblems: [
                {
                  code: "not_admin",
                  message: `The bot is no longer an admin of ${c.name}.`,
                  fix: "Make it an admin again, with the rights to add and ban users.",
                },
              ],
              healthCheckedAt: now,
            })
            .where(eq(s.communities.id, c.id));
          await ctx.queue.send("health", { communityId: c.id });
        }
        // The owner is told to make the bot an admin. Nothing is connected before that.
        const isOwner = r.status === "member" && r.byUserId === bot.ownerTelegramId;
        return isOwner
          ? { communityId: c?.id ?? "", communityName: c?.name ?? r.chatTitle, needsInviteLink: false }
          : null;
      }
      if (!c) {
        if (r.byUserId !== bot.ownerTelegramId) return null;
        const [taken] = await ctx.db
          .select({ id: s.communities.id })
          .from(s.communities)
          .where(and(eq(s.communities.platform, "telegram"), eq(s.communities.externalId, r.chatId)));
        if (taken) return null;
        c = await connectChat(ctx, bot, r.chatId, r.chatTitle);
      }
      await ctx.queue.send("health", { communityId: c.id });
      return connection(c);
    },
    async chatMigrated(oldChatId, newChatId) {
      const c = (await byChat(oldChatId)) ?? (await byChat(newChatId));
      if (!c) return null;
      if (c.externalId === newChatId) return connection(c);
      const [saved] = await ctx.db
        .update(s.communities)
        .set({ externalId: newChatId, inviteLink: null })
        .where(eq(s.communities.id, c.id))
        .returning();
      return connection(saved ?? c);
    },
    async saveInviteLink(communityId, inviteLink) {
      const c = await ownCommunity(communityId);
      if (!c) return;
      await ctx.db.update(s.communities).set({ inviteLink }).where(eq(s.communities.id, c.id));
      // People who paid before the group was ready can get their button now.
      await ctx.db
        .update(s.memberships)
        .set({ waitingFor: null, nextAccessAttemptAt: null })
        .where(
          and(
            eq(s.memberships.communityId, c.id),
            eq(s.memberships.desired, "in"),
            ne(s.memberships.actual, "in"),
          ),
        );
    },
    async setCanMessage(person, canMessage) {
      await identify(person, canMessage);
    },
  };
}

/** Puts the chat into the community that is waiting for one, or makes a new community for it. */
async function connectChat(ctx: Ctx, bot: BotRow, chatId: string, title: string): Promise<CommunityRow> {
  const [account] = await ctx.db
    .select({ id: s.paymentAccounts.id })
    .from(s.paymentAccounts)
    .where(and(eq(s.paymentAccounts.provider, "stars"), eq(s.paymentAccounts.externalId, bot.telegramBotId)));
  return ctx.db.transaction(async (tx) => {
    const [waiting] = await tx
      .select()
      .from(s.communities)
      .where(
        and(
          eq(s.communities.creatorId, bot.creatorId),
          eq(s.communities.platform, "telegram"),
          isNull(s.communities.externalId),
          ne(s.communities.status, "archived"),
          or(eq(s.communities.botId, bot.id), isNull(s.communities.botId)),
        ),
      )
      .orderBy(asc(s.communities.createdAt))
      .limit(1)
      .for("update");
    const values = { externalId: chatId, botId: bot.id, paymentAccountId: account?.id ?? null };
    let c: CommunityRow | undefined;
    if (waiting)
      [c] = await tx.update(s.communities).set(values).where(eq(s.communities.id, waiting.id)).returning();
    else {
      const name = title.trim().slice(0, 80) || "My community";
      const slug = `${slugify(name)}-${chatId.replace(/\D/g, "").slice(-5)}`;
      [c] = await tx
        .insert(s.communities)
        .values({
          creatorId: bot.creatorId,
          platform: "telegram",
          name,
          slug,
          createdAt: ctx.now(),
          termsUpdatedAt: ctx.now(),
          ...values,
        })
        .returning();
    }
    if (!c) throw new Error("Could not connect the group.");
    await audit(tx, ctx.now(), {
      communityId: c.id,
      actor: "creator",
      action: "group_connected",
      detail: { chatId },
    });
    return c;
  });
}

async function saveState(
  ctx: Ctx,
  botId: string,
  userId: string,
  state: Record<string, unknown>,
): Promise<void> {
  const row = { state, updatedAt: ctx.now() };
  await ctx.db
    .insert(s.botStates)
    .values({ botId, userId, ...row })
    .onConflictDoUpdate({ target: [s.botStates.botId, s.botStates.userId], set: row });
}

/* -------------------------------------------------------------------- main bot */

export function managerBackend(ctx: Ctx): ManagerBackend {
  const creatorOf = async (telegramUserId: string) => {
    const [c] = await ctx.db.select().from(s.creators).where(eq(s.creators.telegramUserId, telegramUserId));
    return c ?? null;
  };
  return {
    async getState(telegramUserId) {
      const [row] = await ctx.db
        .select()
        .from(s.botStates)
        .where(and(eq(s.botStates.botId, MAIN_BOT), eq(s.botStates.userId, telegramUserId)));
      return (row?.state as unknown as ManagerState | undefined) ?? null;
    },
    async setState(telegramUserId, state) {
      await saveState(ctx, MAIN_BOT, telegramUserId, { ...state });
    },
    async linkCreator(code, person) {
      const existing = await creatorOf(person.userId);
      const token = await peekToken(ctx, "telegram_link", code);
      if (!token) return { status: "expired" };
      if (existing) return { status: existing.id === token.subject ? "linked" : "taken" };
      if (token.used) return { status: "expired" };
      if (!(await useToken(ctx, "telegram_link", code))) return { status: "expired" };
      await ctx.db
        .update(s.creators)
        .set({ telegramUserId: person.userId })
        .where(eq(s.creators.id, token.subject));
      return { status: "linked" };
    },
    async getCreator(telegramUserId) {
      const c = await creatorOf(telegramUserId);
      if (!c) return null;
      const [community] = await ctx.db
        .select({ name: s.communities.name })
        .from(s.communities)
        .where(
          and(
            eq(s.communities.creatorId, c.id),
            eq(s.communities.platform, "telegram"),
            isNull(s.communities.botId),
          ),
        )
        .limit(1);
      return { creatorId: c.id, suggestedBotName: community?.name ?? c.name };
    },
    async saveBot(input) {
      const creator = await creatorOf(input.ownerTelegramId);
      const [existing] = await ctx.db
        .select()
        .from(s.bots)
        .where(eq(s.bots.telegramBotId, input.telegramBotId));
      if (!creator) {
        if (existing)
          await ctx.db.update(s.bots).set({ status: "revoked" }).where(eq(s.bots.id, existing.id));
        return { status: "unknown_owner" };
      }
      if (existing && existing.creatorId !== creator.id) {
        // The bot was handed to somebody else. Their groups and members do not come along.
        await ctx.db
          .update(s.communities)
          .set({ status: "paused", botId: null })
          .where(eq(s.communities.botId, existing.id));
      }
      const values = {
        creatorId: creator.id,
        username: input.username,
        name: input.name,
        tokenEnc: ctx.vault.encrypt(input.token, SECRET.botToken),
        ownerTelegramId: input.ownerTelegramId,
        status: "active" as const,
      };
      const [bot] = await ctx.db
        .insert(s.bots)
        .values({
          telegramBotId: input.telegramBotId,
          webhookSecret: newSecret(),
          createdAt: ctx.now(),
          ...values,
        })
        .onConflictDoUpdate({ target: s.bots.telegramBotId, set: values })
        .returning();
      if (!bot) throw new Error("Could not save the bot.");
      const account = {
        creatorId: creator.id,
        secretEnc: ctx.vault.encrypt(input.token, SECRET.botToken),
        status: "active" as const,
        defaultCurrency: "XTR",
      };
      const [saved] = await ctx.db
        .insert(s.paymentAccounts)
        .values({ provider: "stars", externalId: input.telegramBotId, createdAt: ctx.now(), ...account })
        .onConflictDoUpdate({
          target: [s.paymentAccounts.provider, s.paymentAccounts.externalId],
          set: account,
        })
        .returning({ id: s.paymentAccounts.id });
      // The community made in the dashboard before there was a bot.
      const [waiting] = await ctx.db
        .select({ id: s.communities.id })
        .from(s.communities)
        .where(
          and(
            eq(s.communities.creatorId, creator.id),
            eq(s.communities.platform, "telegram"),
            isNull(s.communities.botId),
            isNull(s.communities.externalId),
          ),
        )
        .orderBy(asc(s.communities.createdAt))
        .limit(1);
      if (waiting)
        await ctx.db
          .update(s.communities)
          .set({ botId: bot.id, paymentAccountId: saved?.id ?? null })
          .where(eq(s.communities.id, waiting.id));
      return {
        status: "saved",
        webhookUrl: botWebhookUrl(ctx, bot.id),
        webhookSecret: bot.webhookSecret,
        ready: bot.readyAt !== null,
      };
    },
    async markBotReady(telegramBotId) {
      await ctx.db.update(s.bots).set({ readyAt: ctx.now() }).where(eq(s.bots.telegramBotId, telegramBotId));
    },
    async listBots(telegramUserId) {
      const c = await creatorOf(telegramUserId);
      if (!c) return [];
      const rows = await ctx.db
        .select()
        .from(s.bots)
        .where(eq(s.bots.creatorId, c.id))
        .orderBy(asc(s.bots.createdAt));
      if (rows.length === 0) return [];
      const groups = await ctx.db
        .select({ botId: s.communities.botId, name: s.communities.name })
        .from(s.communities)
        .where(
          inArray(
            s.communities.botId,
            rows.map((b) => b.id),
          ),
        );
      return rows.map((b) => ({
        telegramBotId: b.telegramBotId,
        username: b.username,
        name: b.name || b.username,
        status: b.status,
        communities: groups.filter((g) => g.botId === b.id).map((g) => g.name),
      }));
    },
    dashboardUrl: () => `${ctx.config.APP_URL}/dashboard`,
  };
}
