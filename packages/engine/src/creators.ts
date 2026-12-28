import { DAY, HOUR, MINUTE } from "@rho/core";
import { hashSecret, newSecret, schema as s } from "@rho/db";
import { and, count, eq, gt, isNull } from "drizzle-orm";
import type { Ctx } from "./context.ts";
import { toEmail } from "./messages.ts";
import type { CreatorRow, IdentityRow, MemberRow } from "./store.ts";

const LOGIN_LINK_MINUTES = 20;
const MAX_LINKS_PER_HOUR = 5;
export const CREATOR_SESSION_DAYS = 30;
export const MEMBER_SESSION_DAYS = 30;

/** Emails a one-time sign-in link. Always looks successful, so nobody can test which emails exist. */
export async function requestCreatorLogin(
  ctx: Ctx,
  rawEmail: string,
  next?: string,
): Promise<{ ok: boolean; message?: string }> {
  const email = rawEmail.trim().toLowerCase();
  if (!/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>".]{2,}$/.test(email) || email.length > 254)
    return { ok: false, message: "Please check your email address." };
  const now = ctx.now();
  const [recent] = await ctx.db
    .select({ n: count() })
    .from(s.oneTimeTokens)
    .where(
      and(
        eq(s.oneTimeTokens.purpose, "creator_login"),
        eq(s.oneTimeTokens.subject, email),
        gt(s.oneTimeTokens.createdAt, new Date(now.getTime() - HOUR)),
      ),
    );
  if ((recent?.n ?? 0) >= MAX_LINKS_PER_HOUR) return { ok: true };
  const token = newSecret();
  await issueToken(ctx, "creator_login", email, next ? { next } : {}, LOGIN_LINK_MINUTES, token);
  await ctx.mailer.send({
    to: email,
    ...toEmail(
      {
        subject: `Sign in to ${ctx.config.APP_NAME}`,
        text: `Use this link to sign in. It works once, for ${LOGIN_LINK_MINUTES} minutes.\n\nIf you did not ask for it, you can ignore this email.`,
        buttons: [{ label: "Sign in", url: `${ctx.config.APP_URL}/login/verify?token=${token}` }],
      },
      ctx.config.APP_NAME,
    ),
  });
  return { ok: true };
}

/** Swaps the link for a session. Creates the creator the first time. */
export async function completeCreatorLogin(
  ctx: Ctx,
  token: string,
): Promise<{ session: string; creator: CreatorRow; next: string | null } | null> {
  const used = await useToken(ctx, "creator_login", token);
  if (!used) return null;
  const creator = await findOrCreateCreator(ctx, used.subject);
  return {
    session: await createSession(ctx, { creatorId: creator.id }),
    creator,
    next: typeof used.data.next === "string" ? used.data.next : null,
  };
}

export async function findOrCreateCreator(
  ctx: Ctx,
  email: string,
  name?: string | null,
): Promise<CreatorRow> {
  const now = ctx.now();
  await ctx.db
    .insert(s.creators)
    .values({
      email: email.toLowerCase(),
      name: name ?? null,
      createdAt: now,
      trialEndsAt: new Date(now.getTime() + ctx.config.TRIAL_DAYS * DAY),
    })
    .onConflictDoNothing();
  const [creator] = await ctx.db.select().from(s.creators).where(eq(s.creators.email, email.toLowerCase()));
  if (!creator) throw new Error("Could not save the creator.");
  return creator;
}

/* --------------------------------------------------------- one-time secrets */

type Purpose = typeof s.oneTimeTokens.$inferSelect.purpose;

export async function issueToken(
  ctx: Ctx,
  purpose: Purpose,
  subject: string,
  data: Record<string, unknown>,
  minutes: number,
  secret = newSecret(),
): Promise<string> {
  const now = ctx.now();
  await ctx.db.insert(s.oneTimeTokens).values({
    tokenHash: hashSecret(`${purpose}:${secret}`),
    purpose,
    subject,
    data,
    createdAt: now,
    expiresAt: new Date(now.getTime() + minutes * MINUTE),
  });
  return secret;
}

/** Works exactly once. */
export async function useToken(
  ctx: Ctx,
  purpose: Purpose,
  secret: string,
): Promise<{ subject: string; data: Record<string, unknown> } | null> {
  const now = ctx.now();
  const hash = hashSecret(`${purpose}:${secret}`);
  const [row] = await ctx.db
    .update(s.oneTimeTokens)
    .set({ usedAt: now })
    .where(
      and(
        eq(s.oneTimeTokens.tokenHash, hash),
        eq(s.oneTimeTokens.purpose, purpose),
        isNull(s.oneTimeTokens.usedAt),
        gt(s.oneTimeTokens.expiresAt, now),
      ),
    )
    .returning();
  return row ? { subject: row.subject, data: row.data } : null;
}

export async function peekToken(
  ctx: Ctx,
  purpose: Purpose,
  secret: string,
): Promise<{ subject: string; data: Record<string, unknown>; used: boolean } | null> {
  const [row] = await ctx.db
    .select()
    .from(s.oneTimeTokens)
    .where(
      and(
        eq(s.oneTimeTokens.tokenHash, hashSecret(`${purpose}:${secret}`)),
        eq(s.oneTimeTokens.purpose, purpose),
        gt(s.oneTimeTokens.expiresAt, ctx.now()),
      ),
    );
  return row ? { subject: row.subject, data: row.data, used: row.usedAt !== null } : null;
}

/* ----------------------------------------------------------------- sessions */

export async function createSession(
  ctx: Ctx,
  who: { creatorId: string } | { identityId: string },
): Promise<string> {
  const token = newSecret();
  const isCreator = "creatorId" in who;
  const days = isCreator ? CREATOR_SESSION_DAYS : MEMBER_SESSION_DAYS;
  await ctx.db.insert(s.sessions).values({
    tokenHash: hashSecret(token),
    kind: isCreator ? "creator" : "member",
    ...who,
    createdAt: ctx.now(),
    expiresAt: new Date(ctx.now().getTime() + days * DAY),
  });
  return token;
}

export async function getCreatorSession(ctx: Ctx, token: string | undefined): Promise<CreatorRow | null> {
  if (!token) return null;
  const [row] = await ctx.db
    .select({ creator: s.creators })
    .from(s.sessions)
    .innerJoin(s.creators, eq(s.creators.id, s.sessions.creatorId))
    .where(
      and(
        eq(s.sessions.tokenHash, hashSecret(token)),
        eq(s.sessions.kind, "creator"),
        gt(s.sessions.expiresAt, ctx.now()),
      ),
    );
  return row?.creator ?? null;
}

export async function getMemberSession(
  ctx: Ctx,
  token: string | undefined,
): Promise<{ identity: IdentityRow; member: MemberRow } | null> {
  if (!token) return null;
  const [row] = await ctx.db
    .select({ identity: s.identities, member: s.members })
    .from(s.sessions)
    .innerJoin(s.identities, eq(s.identities.id, s.sessions.identityId))
    .innerJoin(s.members, eq(s.members.id, s.identities.memberId))
    .where(
      and(
        eq(s.sessions.tokenHash, hashSecret(token)),
        eq(s.sessions.kind, "member"),
        gt(s.sessions.expiresAt, ctx.now()),
      ),
    );
  return row ?? null;
}

export async function endSession(ctx: Ctx, token: string): Promise<void> {
  await ctx.db.delete(s.sessions).where(eq(s.sessions.tokenHash, hashSecret(token)));
}
