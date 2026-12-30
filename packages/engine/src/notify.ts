import { TemporaryError } from "@rho/core";
import { type DbOrTx, schema as s } from "@rho/db";
import { and, eq, lt } from "drizzle-orm";
import { type AfterCommit, type Ctx, errorText } from "./context.ts";
import {
  type CreatorMessageKind,
  creatorMessage,
  type MemberFacts,
  type MemberMessageKind,
  memberMessage,
  type Rendered,
  timeLeft,
  toEmail,
} from "./messages.ts";
import {
  type CommunityRow,
  communityRef,
  type IdentityRow,
  type MemberRow,
  type MembershipRow,
} from "./store.ts";

/** Queues a message for a member. The same `kind` and `key` is only ever sent once. */
export async function notifyMember(
  ctx: Ctx,
  tx: DbOrTx,
  after: AfterCommit,
  n: { membershipId: string; kind: MemberMessageKind; key: string },
): Promise<void> {
  await enqueue(ctx, tx, after, {
    dedupeKey: `${n.kind}:${n.key}`,
    kind: n.kind,
    membershipId: n.membershipId,
    data: {},
  });
}

export async function notifyCreator(
  ctx: Ctx,
  tx: DbOrTx,
  after: AfterCommit,
  n: {
    communityId: string;
    membershipId?: string;
    kind: CreatorMessageKind;
    key: string;
    data: Record<string, unknown>;
  },
): Promise<void> {
  const [c] = await tx
    .select({ creatorId: s.communities.creatorId })
    .from(s.communities)
    .where(eq(s.communities.id, n.communityId));
  if (!c) return;
  await enqueue(ctx, tx, after, {
    dedupeKey: `creator:${n.kind}:${n.key}`,
    kind: n.kind,
    creatorId: c.creatorId,
    membershipId: n.membershipId,
    data: { ...n.data, communityId: n.communityId },
  });
}

async function enqueue(
  ctx: Ctx,
  tx: DbOrTx,
  after: AfterCommit,
  row: typeof s.notifications.$inferInsert,
): Promise<void> {
  const [saved] = await tx
    .insert(s.notifications)
    .values({ ...row, createdAt: ctx.now() })
    .onConflictDoNothing()
    .returning({ id: s.notifications.id });
  if (saved) after.send("notify", { notificationId: saved.id });
}

const MAX_ATTEMPTS = 6;

export async function sendNotification(ctx: Ctx, notificationId: string): Promise<void> {
  const [n] = await ctx.db.select().from(s.notifications).where(eq(s.notifications.id, notificationId));
  if (n?.status !== "pending") return;
  // Claim it first, so two workers never send the same message.
  const claimed = await ctx.db
    .update(s.notifications)
    .set({ attempts: n.attempts + 1 })
    .where(
      and(
        eq(s.notifications.id, n.id),
        eq(s.notifications.status, "pending"),
        eq(s.notifications.attempts, n.attempts),
      ),
    )
    .returning({ id: s.notifications.id });
  if (claimed.length === 0) return;

  const finish = (status: "sent" | "failed" | "skipped", channel: string | null, error?: string) =>
    ctx.db
      .update(s.notifications)
      .set({ status, channel, error: error ?? null, sentAt: status === "sent" ? ctx.now() : null })
      .where(eq(s.notifications.id, n.id));
  try {
    const channel = n.creatorId ? await sendToCreator(ctx, n) : await sendToMember(ctx, n);
    await finish(channel ? "sent" : "skipped", channel);
  } catch (err) {
    if (n.attempts + 1 >= MAX_ATTEMPTS) {
      await finish("failed", null, errorText(err));
      return;
    }
    await ctx.db
      .update(s.notifications)
      .set({ error: errorText(err) })
      .where(eq(s.notifications.id, n.id));
    const wait =
      err instanceof TemporaryError && err.retryAfterSeconds ? err.retryAfterSeconds : 30 * 2 ** n.attempts;
    await ctx.queue.send("notify", { notificationId: n.id }, { delaySeconds: wait });
  }
}

/** Messages whose wake-up job was lost. */
export async function resendStuckNotifications(ctx: Ctx): Promise<number> {
  const old = await ctx.db
    .select({ id: s.notifications.id })
    .from(s.notifications)
    .where(
      and(
        eq(s.notifications.status, "pending"),
        lt(s.notifications.createdAt, new Date(ctx.now().getTime() - 5 * 60_000)),
      ),
    )
    .limit(200);
  for (const n of old) await ctx.queue.send("notify", { notificationId: n.id });
  return old.length;
}

type NotificationRow = typeof s.notifications.$inferSelect;

export function memberFacts(ctx: Ctx, m: MembershipRow, c: CommunityRow, member: MemberRow): MemberFacts {
  const app = ctx.config.APP_URL;
  return {
    community: c.name,
    name: member.name,
    platform: c.platform,
    paidThrough: m.paidThrough,
    renews: m.autoRenew,
    removeAt: m.removeAt,
    left: timeLeft(m.removeAt, ctx.now()),
    canResume:
      m.planKind === "renewing" &&
      !m.autoRenew &&
      !m.billingEndRequestedAt &&
      m.paidThrough !== null &&
      m.paidThrough > ctx.now(),
    desiredReason: m.desiredReason,
    joinUrl: m.joinUrl,
    statusUrl: `${app}/join/${c.slug}/status`,
    rejoinUrl: `${app}/join/${c.slug}`,
    updateUrl: m.paymentUpdateUrl,
    support: c.supportContact,
    accessError: m.accessError,
  };
}

async function sendToMember(ctx: Ctx, n: NotificationRow): Promise<string | null> {
  if (!n.membershipId) return null;
  const [row] = await ctx.db
    .select({ m: s.memberships, c: s.communities, member: s.members, identity: s.identities })
    .from(s.memberships)
    .innerJoin(s.communities, eq(s.communities.id, s.memberships.communityId))
    .innerJoin(s.members, eq(s.members.id, s.memberships.memberId))
    .innerJoin(s.identities, eq(s.identities.id, s.memberships.identityId))
    .where(eq(s.memberships.id, n.membershipId));
  // Somebody who left and asked us to forget them hears nothing more.
  if (!row || row.member.erasedAt || row.member.eraseRequestedAt) return null;
  const kind = n.kind as MemberMessageKind;
  if (!stillTrue(kind, row.m)) return null;

  const facts = memberFacts(ctx, row.m, row.c, row.member);
  // Telegram may only be sold inside Telegram, so links there lead back to the bot, not to a web page.
  if (row.c.platform === "telegram") {
    const back = await botLink(ctx, row.c, row.c.slug);
    if (back) Object.assign(facts, { statusUrl: back, rejoinUrl: back, updateUrl: null });
  }
  const message = memberMessage(kind, facts);
  if (await sendOnPlatform(ctx, row.c, row.identity, message)) {
    // The status page says "we email you when you are in". A private message alone is easy to miss.
    if (kind === "joined" && row.member.email && ctx.mailer.configured)
      await ctx.mailer
        .send({ to: row.member.email, ...toEmail(message, ctx.config.APP_NAME) })
        .catch((err) => ctx.log.warn({ err: errorText(err) }, "Could not email a welcome"));
    return row.c.platform;
  }
  if (row.member.email && ctx.mailer.configured) {
    await ctx.mailer.send({ to: row.member.email, ...toEmail(message, ctx.config.APP_NAME) });
    return "email";
  }
  return null;
}

export async function botLink(ctx: Ctx, c: CommunityRow, start?: string): Promise<string | null> {
  if (!c.botId) return null;
  const [bot] = await ctx.db.select({ username: s.bots.username }).from(s.bots).where(eq(s.bots.id, c.botId));
  return bot ? ctx.telegram.botLink(bot.username, start) : null;
}

async function sendOnPlatform(
  ctx: Ctx,
  c: CommunityRow,
  identity: IdentityRow,
  message: Rendered,
): Promise<boolean> {
  const platform = ctx.platforms[c.platform];
  if (!platform) return false;
  try {
    return await platform.sendMessage(
      await communityRef(ctx, c),
      { externalUserId: identity.externalUserId, username: identity.username },
      message,
    );
  } catch (err) {
    if (err instanceof TemporaryError) throw err;
    ctx.log.warn(
      { err: errorText(err), communityId: c.id },
      "Could not message a member on the platform, trying email",
    );
    return false;
  }
}

/** The situation can change between queueing a message and sending it. */
function stillTrue(kind: MemberMessageKind, m: MembershipRow): boolean {
  switch (kind) {
    case "join_ready":
    case "join_10m":
    case "join_24h":
    case "join_72h":
    case "join_problem":
    case "left_early":
      return m.desired === "in" && m.actual !== "in";
    case "ending_7d":
    case "ending_3d":
    case "ending_1d":
      return m.desired === "in" && !m.autoRenew;
    case "renewal_failed":
      return m.desired === "in" && m.lastRenewalError !== null;
    case "renewal_off":
      return m.desired === "in" && !m.autoRenew;
    case "removed":
      return m.desired === "out";
    default:
      return true;
  }
}

async function sendToCreator(ctx: Ctx, n: NotificationRow): Promise<string | null> {
  if (!n.creatorId) return null;
  const [creator] = await ctx.db.select().from(s.creators).where(eq(s.creators.id, n.creatorId));
  if (!creator || !ctx.mailer.configured) return null;
  const communityId = String(n.data.communityId ?? "");
  const [c] = communityId
    ? await ctx.db.select().from(s.communities).where(eq(s.communities.id, communityId))
    : [];
  let memberName: string | null = null;
  if (n.membershipId) {
    const [m] = await ctx.db
      .select({ name: s.members.name, username: s.identities.username })
      .from(s.memberships)
      .innerJoin(s.members, eq(s.members.id, s.memberships.memberId))
      .innerJoin(s.identities, eq(s.identities.id, s.memberships.identityId))
      .where(eq(s.memberships.id, n.membershipId));
    memberName = m?.name ?? m?.username ?? null;
  }
  const message = creatorMessage(n.kind as CreatorMessageKind, {
    community: c?.name ?? ctx.config.APP_NAME,
    dashboardUrl: c ? `${ctx.config.APP_URL}/dashboard/c/${c.id}` : `${ctx.config.APP_URL}/dashboard`,
    data: n.data,
    memberName,
  });
  await ctx.mailer.send({ to: creator.email, ...toEmail(message, ctx.config.APP_NAME) });
  return "email";
}
