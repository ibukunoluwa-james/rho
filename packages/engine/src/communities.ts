import {
  clampRenewalWindow,
  formatMoney,
  PermanentError,
  type Platform,
  PROVIDERS_BY_PLATFORM,
  type Provider,
  type RemovalStyle,
  STARS_MAX_SUBSCRIPTION_PRICE,
} from "@rho/core";
import { newSecret, schema as s } from "@rho/db";
import { STRIPE_MINIMUM } from "@rho/payments";
import { and, desc, eq, inArray, ne } from "drizzle-orm";
import { type Ctx, canCheckPhones, inTx } from "./context.ts";
import { checkHealth, checkPaymentAccount, HEALTH_WARNINGS } from "./health.ts";
import { importProgress, startClaiming } from "./imports.ts";
import { type AccountRow, audit, type CommunityRow, type PlanRow, recalculate, SECRET } from "./store.ts";

/** A refusal with a message for the person who asked. */
export class UserError extends PermanentError {
  override name = "UserError";
  constructor(
    message: string,
    code = "not_allowed",
    /** The form field it is about, so the message can stand next to it. */
    readonly field?: string,
  ) {
    super(code, message);
  }
}

export function slugify(name: string): string {
  const base = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return base || "community";
}

/** Every dashboard call goes through this, so a creator only ever reaches their own communities. */
export async function ownCommunity(ctx: Ctx, creatorId: string, communityId: string): Promise<CommunityRow> {
  if (!/^[0-9a-f-]{36}$/i.test(communityId))
    throw new UserError("This community does not exist.", "not_found");
  const [c] = await ctx.db
    .select()
    .from(s.communities)
    .where(and(eq(s.communities.id, communityId), eq(s.communities.creatorId, creatorId)));
  if (!c) throw new UserError("This community does not exist.", "not_found");
  return c;
}

export async function listCommunities(ctx: Ctx, creatorId: string): Promise<CommunityRow[]> {
  return ctx.db
    .select()
    .from(s.communities)
    .where(and(eq(s.communities.creatorId, creatorId), ne(s.communities.status, "archived")))
    .orderBy(desc(s.communities.createdAt));
}

const NO_PHONE_CHECK =
  "WhatsApp is not available here yet, because this service has no WhatsApp Business number. Members could not confirm their number.";

export async function createCommunity(
  ctx: Ctx,
  creatorId: string,
  input: { name: string; platform: Platform; supportContact?: string },
): Promise<CommunityRow> {
  const name = input.name.trim().slice(0, 80);
  if (name.length < 2) throw new UserError("Please give your community a name.");
  if (input.platform === "whatsapp" && !canCheckPhones(ctx)) throw new UserError(NO_PHONE_CHECK);
  const base = slugify(name);
  for (let i = 0; i < 6; i++) {
    const slug =
      i === 0
        ? base
        : `${base}-${
            newSecret(3)
              .toLowerCase()
              .replace(/[^a-z0-9]/g, "")
              .slice(0, 4) || i
          }`;
    const [c] = await ctx.db
      .insert(s.communities)
      .values({
        creatorId,
        platform: input.platform,
        name,
        slug,
        supportContact: input.supportContact ?? null,
        createdAt: ctx.now(),
        termsUpdatedAt: ctx.now(),
      })
      .onConflictDoNothing()
      .returning();
    if (c) {
      await audit(ctx.db, ctx.now(), { communityId: c.id, actor: "creator", action: "community_created" });
      return c;
    }
  }
  throw new UserError("Please choose a different name.");
}

export interface CommunitySettings {
  name?: string;
  description?: string | null;
  termsText?: string | null;
  supportContact?: string | null;
  renewalWindowHours?: number;
  removalStyle?: RemovalStyle;
}

export async function updateCommunity(
  ctx: Ctx,
  creatorId: string,
  communityId: string,
  patch: CommunitySettings,
): Promise<CommunityRow> {
  const c = await ownCommunity(ctx, creatorId, communityId);
  const change: Partial<CommunityRow> = {};
  if (patch.name !== undefined) {
    if (patch.name.trim().length < 2) throw new UserError("Please give your community a name.");
    change.name = patch.name.trim().slice(0, 80);
  }
  if (patch.description !== undefined) change.description = patch.description?.trim().slice(0, 2000) || null;
  if (patch.termsText !== undefined) {
    change.termsText = patch.termsText?.trim().slice(0, 10_000) || null;
    if (change.termsText !== c.termsText) change.termsUpdatedAt = ctx.now();
  }
  if (patch.supportContact !== undefined)
    change.supportContact = patch.supportContact?.trim().slice(0, 200) || null;
  if (patch.renewalWindowHours !== undefined)
    change.renewalWindowHours = clampRenewalWindow(patch.renewalWindowHours);
  if (patch.removalStyle !== undefined && c.platform === "discord") change.removalStyle = patch.removalStyle;
  if (Object.keys(change).length === 0) return c;
  const [saved] = await ctx.db
    .update(s.communities)
    .set(change)
    .where(eq(s.communities.id, c.id))
    .returning();
  await audit(ctx.db, ctx.now(), {
    communityId: c.id,
    actor: "creator",
    action: "settings_changed",
    detail: { fields: Object.keys(change) },
  });
  // End dates depend on the window, so work them out again for everybody it touches.
  if (change.renewalWindowHours !== undefined && change.renewalWindowHours !== c.renewalWindowHours) {
    const rows = await ctx.db
      .select({ id: s.memberships.id })
      .from(s.memberships)
      .where(and(eq(s.memberships.communityId, c.id), eq(s.memberships.autoRenew, true)));
    for (const r of rows) await inTx(ctx, (tx, after) => recalculate(ctx, tx, after, r.id));
  }
  if (change.removalStyle) await ctx.queue.send("health", { communityId: c.id });
  return saved ?? c;
}

/** Links a Discord server the creator manages, and makes the paid role. */
export async function connectDiscord(
  ctx: Ctx,
  creatorId: string,
  communityId: string,
  guildId: string,
): Promise<CommunityRow> {
  const c = await ownCommunity(ctx, creatorId, communityId);
  if (c.platform !== "discord" || !ctx.discord) throw new UserError("This community is not on Discord.");
  if (c.externalId && c.externalId !== guildId)
    throw new UserError("This community is already connected to a different server.");
  await assertFree(ctx, "discord", guildId, c.id);
  const paidRoleId = await ctx.discord.ensurePaidRole(guildId, c.paidRoleId);
  const [saved] = await ctx.db
    .update(s.communities)
    .set({ externalId: guildId, paidRoleId })
    .where(eq(s.communities.id, c.id))
    .returning();
  await audit(ctx.db, ctx.now(), {
    communityId: c.id,
    actor: "creator",
    action: "server_connected",
    detail: { guildId },
  });
  await checkHealth(ctx, c.id);
  return saved ?? c;
}

export async function connectWhatsApp(
  ctx: Ctx,
  creatorId: string,
  communityId: string,
  groupName: string,
  inviteLink: string,
): Promise<CommunityRow> {
  const c = await ownCommunity(ctx, creatorId, communityId);
  if (c.platform !== "whatsapp") throw new UserError("This community is not on WhatsApp.");
  if (!/^https:\/\/chat\.whatsapp\.com\/[A-Za-z0-9]{10,}/.test(inviteLink))
    throw new UserError("Please paste the group's invite link. It starts with https://chat.whatsapp.com/.");
  const [saved] = await ctx.db
    .update(s.communities)
    .set({
      externalId: c.externalId ?? `wa-${c.id}`,
      name: groupName.trim().slice(0, 80) || c.name,
      inviteLink,
      mode: "enforcing",
    })
    .where(eq(s.communities.id, c.id))
    .returning();
  return saved ?? c;
}

async function assertFree(
  ctx: Ctx,
  platform: Platform,
  externalId: string,
  communityId: string,
): Promise<void> {
  const [other] = await ctx.db
    .select({ id: s.communities.id })
    .from(s.communities)
    .where(
      and(
        eq(s.communities.platform, platform),
        eq(s.communities.externalId, externalId),
        ne(s.communities.id, communityId),
      ),
    );
  if (other) throw new UserError("This server or group is already connected to another community.");
}

/* ----------------------------------------------------------- payment accounts */

export async function listPaymentAccounts(
  ctx: Ctx,
  creatorId: string,
): Promise<Omit<AccountRow, "secretEnc">[]> {
  const rows = await ctx.db
    .select()
    .from(s.paymentAccounts)
    .where(eq(s.paymentAccounts.creatorId, creatorId));
  return rows.map(({ secretEnc: _secret, ...rest }) => rest);
}

export async function savePaymentAccount(
  ctx: Ctx,
  creatorId: string,
  input: { provider: Provider; externalId: string; secret?: string; country?: string },
): Promise<AccountRow> {
  const secretEnc = input.secret
    ? ctx.vault.encrypt(input.secret, input.provider === "stars" ? SECRET.botToken : SECRET.paymentKey)
    : null;
  const [existing] = await ctx.db
    .select()
    .from(s.paymentAccounts)
    .where(
      and(eq(s.paymentAccounts.provider, input.provider), eq(s.paymentAccounts.externalId, input.externalId)),
    );
  if (existing && existing.creatorId !== creatorId)
    throw new UserError("This payment account is already connected to another creator.");
  if (existing) {
    const [saved] = await ctx.db
      .update(s.paymentAccounts)
      .set({
        secretEnc: secretEnc ?? existing.secretEnc,
        status: existing.status === "disabled" ? "pending" : existing.status,
      })
      .where(eq(s.paymentAccounts.id, existing.id))
      .returning();
    return saved ?? existing;
  }
  const [created] = await ctx.db
    .insert(s.paymentAccounts)
    .values({
      creatorId,
      provider: input.provider,
      externalId: input.externalId,
      secretEnc,
      country: input.country ?? null,
      createdAt: ctx.now(),
    })
    .returning();
  if (!created) throw new Error("Could not save the payment account.");
  return created;
}

export async function usePaymentAccount(
  ctx: Ctx,
  creatorId: string,
  communityId: string,
  accountId: string,
): Promise<void> {
  const c = await ownCommunity(ctx, creatorId, communityId);
  const [a] = await ctx.db
    .select()
    .from(s.paymentAccounts)
    .where(and(eq(s.paymentAccounts.id, accountId), eq(s.paymentAccounts.creatorId, creatorId)));
  if (!a) throw new UserError("This payment account does not exist.", "not_found");
  if (!PROVIDERS_BY_PLATFORM[c.platform].includes(a.provider))
    throw new UserError(
      c.platform === "telegram"
        ? "Telegram communities can only be paid with Telegram Stars."
        : "This payment account cannot be used here.",
    );
  await ctx.db.update(s.communities).set({ paymentAccountId: a.id }).where(eq(s.communities.id, c.id));
}

/* -------------------------------------------------------------------- plans */

export interface PlanInput {
  id?: string;
  name: string;
  description?: string | null;
  kind: "renewing" | "fixed";
  periodUnit: "day" | "week" | "month" | "year";
  periodCount: number;
  amountMinor: number;
  currency: string;
}

/** Below this the payment page would not even open. Zero when the provider does not say. */
async function lowestPrice(ctx: Ctx, c: CommunityRow, currency: string): Promise<number> {
  if (c.platform === "telegram") return 0;
  const [account] = c.paymentAccountId
    ? await ctx.db
        .select({ provider: s.paymentAccounts.provider })
        .from(s.paymentAccounts)
        .where(eq(s.paymentAccounts.id, c.paymentAccountId))
    : [];
  return account && account.provider !== "stripe" ? 0 : (STRIPE_MINIMUM[currency] ?? 0);
}

/** A changed price only applies to new members. Everybody else keeps what they agreed to. */
export async function savePlan(
  ctx: Ctx,
  creatorId: string,
  communityId: string,
  input: PlanInput,
): Promise<PlanRow> {
  const c = await ownCommunity(ctx, creatorId, communityId);
  const currency = c.platform === "telegram" ? "XTR" : input.currency.trim().toUpperCase();
  const name = input.name.trim().slice(0, 60);
  if (!name) throw new UserError("Please give the plan a name.");
  if (!/^[A-Z]{3}$/.test(currency)) throw new UserError("Please choose a currency.");
  if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0 || input.amountMinor > 1_000_000_000)
    throw new UserError("Please enter a price above zero.", "not_allowed", "price");
  if (!Number.isInteger(input.periodCount) || input.periodCount < 1 || input.periodCount > 730)
    throw new UserError("Please check how long the plan lasts.");
  let { periodUnit, periodCount } = input;
  if (c.platform === "telegram" && input.kind === "renewing") {
    periodUnit = "day";
    periodCount = 30;
    if (input.amountMinor > STARS_MAX_SUBSCRIPTION_PRICE)
      throw new UserError(
        "Telegram allows at most 10,000 Stars for a renewing plan. Use a one-time pass for higher prices.",
        "not_allowed",
        "price",
      );
  }
  const least = await lowestPrice(ctx, c, currency);
  if (input.amountMinor < least)
    throw new UserError(
      `Stripe takes at least ${formatMoney(least, currency)} for one payment. Please choose a higher price.`,
      "not_allowed",
      "price",
    );
  const days = { day: 1, week: 7, month: 28, year: 365 }[periodUnit] * periodCount;
  if (days > 3 * 366) throw new UserError("A plan can last at most 3 years.");
  if (input.kind === "renewing" && days < 7)
    throw new UserError("A renewing plan must last at least a week.");
  const values = {
    name,
    description: input.description?.trim().slice(0, 500) || null,
    kind: input.kind,
    periodUnit,
    periodCount,
    amountMinor: input.amountMinor,
    currency,
  };
  if (input.id) {
    const [saved] = await ctx.db
      .update(s.plans)
      .set(values)
      .where(and(eq(s.plans.id, input.id), eq(s.plans.communityId, c.id)))
      .returning();
    if (!saved) throw new UserError("This plan does not exist.", "not_found");
    return saved;
  }
  const [created] = await ctx.db
    .insert(s.plans)
    .values({ communityId: c.id, createdAt: ctx.now(), ...values })
    .returning();
  if (!created) throw new Error("Could not save the plan.");
  return created;
}

export async function setPlanActive(
  ctx: Ctx,
  creatorId: string,
  communityId: string,
  planId: string,
  active: boolean,
): Promise<void> {
  const c = await ownCommunity(ctx, creatorId, communityId);
  await ctx.db
    .update(s.plans)
    .set({ active })
    .where(and(eq(s.plans.id, planId), eq(s.plans.communityId, c.id)));
}

export async function listPlans(ctx: Ctx, communityId: string): Promise<PlanRow[]> {
  return ctx.db
    .select()
    .from(s.plans)
    .where(eq(s.plans.communityId, communityId))
    .orderBy(desc(s.plans.active), s.plans.sortOrder, s.plans.amountMinor);
}

/* ----------------------------------------------------------------- going live */

export interface SetupStep {
  key: "connect" | "payments" | "plan" | "health" | "support";
  title: string;
  done: boolean;
  problems: string[];
}

export async function getSetup(
  ctx: Ctx,
  creatorId: string,
  communityId: string,
): Promise<{ steps: SetupStep[]; ready: boolean }> {
  const c = await ownCommunity(ctx, creatorId, communityId);
  const [account] = c.paymentAccountId
    ? await ctx.db.select().from(s.paymentAccounts).where(eq(s.paymentAccounts.id, c.paymentAccountId))
    : [];
  const [plan] = await ctx.db
    .select({ id: s.plans.id })
    .from(s.plans)
    .where(and(eq(s.plans.communityId, c.id), eq(s.plans.active, true)))
    .limit(1);
  const blocking = c.healthProblems.filter((p) => !HEALTH_WARNINGS.has(p.code));
  const place =
    c.platform === "discord"
      ? "Discord server"
      : c.platform === "telegram"
        ? "Telegram group"
        : "WhatsApp group";
  const steps: SetupStep[] = [
    { key: "connect", title: `Connect your ${place}`, done: Boolean(c.externalId), problems: [] },
    // WhatsApp has no bot. What counts there is that members can prove their number.
    c.platform === "whatsapp"
      ? {
          key: "health",
          title: "Members can confirm their number",
          done: canCheckPhones(ctx),
          problems: canCheckPhones(ctx) ? [] : [NO_PHONE_CHECK],
        }
      : {
          key: "health",
          title: "Check the bot’s rights",
          done: Boolean(c.externalId) && blocking.length === 0 && c.healthCheckedAt !== null,
          problems: blocking.map((p) => `${p.message} ${p.fix}`),
        },
    // Stars come with the bot, so on Telegram this is only a step when something is wrong with it.
    ...(c.platform === "telegram" && (!c.externalId || account?.status === "active")
      ? []
      : [
          {
            key: "payments" as const,
            title: c.platform === "telegram" ? "Get paid in Telegram Stars" : "Connect your payment account",
            done: account?.status === "active",
            problems: account?.problems ?? [],
          },
        ]),
    { key: "plan", title: "Add a plan and price", done: Boolean(plan), problems: [] },
    { key: "support", title: "Add a contact for members", done: Boolean(c.supportContact), problems: [] },
  ];
  return { steps, ready: steps.every((x) => x.done) };
}

export async function goLive(
  ctx: Ctx,
  creatorId: string,
  communityId: string,
): Promise<{ ok: boolean; problems: string[] }> {
  const c = await ownCommunity(ctx, creatorId, communityId);
  await checkHealth(ctx, c.id);
  if (c.paymentAccountId) await checkPaymentAccount(ctx, c.paymentAccountId);
  const setup = await getSetup(ctx, creatorId, communityId);
  if (!setup.ready)
    return {
      ok: false,
      problems: setup.steps
        .filter((x) => !x.done)
        .flatMap((x) => (x.problems.length > 0 ? x.problems : [`Not done yet: ${x.title}.`])),
    };
  await ctx.db
    .update(s.communities)
    .set({ status: "active" })
    .where(and(eq(s.communities.id, c.id), inArray(s.communities.status, ["setup", "paused"])));
  if (c.status === "setup") {
    const list = await importProgress(ctx, c.id);
    if (list.total > list.claimed) await startClaiming(ctx, c.id);
  }
  await audit(ctx.db, ctx.now(), { communityId: c.id, actor: "creator", action: "went_live" });
  // The first member check only reports. Nobody is removed until the creator has seen it.
  await ctx.queue.send("gap-check", { communityId: c.id });
  return { ok: true, problems: [] };
}

/** While paused, nobody can join and nobody is added or removed. */
export async function setPaused(
  ctx: Ctx,
  creatorId: string,
  communityId: string,
  paused: boolean,
): Promise<void> {
  const c = await ownCommunity(ctx, creatorId, communityId);
  if (c.status === "setup" || c.status === "archived") throw new UserError("This community is not live.");
  await ctx.db
    .update(s.communities)
    .set({ status: paused ? "paused" : "active" })
    .where(eq(s.communities.id, c.id));
  await audit(ctx.db, ctx.now(), {
    communityId: c.id,
    actor: "creator",
    action: paused ? "paused" : "resumed",
  });
}

export async function setMode(
  ctx: Ctx,
  creatorId: string,
  communityId: string,
  mode: "report_only" | "enforcing",
): Promise<void> {
  const c = await ownCommunity(ctx, creatorId, communityId);
  if (mode === "enforcing" && c.platform !== "whatsapp") {
    const [seen] = await ctx.db
      .select({ id: s.gapRuns.id })
      .from(s.gapRuns)
      .where(
        and(
          eq(s.gapRuns.communityId, c.id),
          inArray(s.gapRuns.status, ["clean", "applied", "report_only", "approved", "dismissed"]),
        ),
      )
      .limit(1);
    if (!seen)
      throw new UserError("Please look at the first member check before you turn on automatic removal.");
  }
  await ctx.db.update(s.communities).set({ mode }).where(eq(s.communities.id, c.id));
  await audit(ctx.db, ctx.now(), {
    communityId: c.id,
    actor: "creator",
    action: mode === "enforcing" ? "auto_removal_on" : "auto_removal_off",
  });
}
