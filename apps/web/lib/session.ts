import "server-only";
import { PermanentError } from "@rho/core";
import { newSecret } from "@rho/db";
import {
  type CommunityRow,
  type CreatorRow,
  endSession,
  getCreatorSession,
  getMemberSession,
  type IdentityRow,
  type MemberRow,
  ownCommunity,
} from "@rho/engine";
import { cookies } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { cache } from "react";
import { type CookieKind, cookieName, cookieOptions, isSecureSite } from "@/lib/cookies.ts";
import { getCtx } from "@/lib/runtime.ts";

const DAYS: Record<CookieKind, number> = { creator: 30, member: 30, browser: 1 };

export async function readCookie(kind: CookieKind): Promise<string | undefined> {
  const { config } = await getCtx();
  return (await cookies()).get(cookieName(kind, isSecureSite(config.APP_URL)))?.value;
}

/** Only works where Next allows cookies to change: server actions and route handlers. */
export async function writeCookie(kind: CookieKind, value: string): Promise<void> {
  const { config } = await getCtx();
  const secure = isSecureSite(config.APP_URL);
  (await cookies()).set(cookieName(kind, secure), value, cookieOptions(secure, DAYS[kind]));
}

export async function signOut(kind: "creator" | "member"): Promise<void> {
  const ctx = await getCtx();
  const token = await readCookie(kind);
  if (token) await endSession(ctx, token);
  const secure = isSecureSite(ctx.config.APP_URL);
  (await cookies()).set(cookieName(kind, secure), "", { ...cookieOptions(secure, 0), maxAge: 0 });
}

/**
 * A random value that ties a sign-in to the browser that started it. Without it, a link with
 * somebody else's half-finished sign-in could log a visitor into the wrong account.
 */
export async function ensureBrowserKey(): Promise<string> {
  const known = await readCookie("browser");
  if (known) return known;
  const key = newSecret();
  await writeCookie("browser", key);
  return key;
}

export const currentCreator = cache(
  async (): Promise<CreatorRow | null> => getCreatorSession(await getCtx(), await readCookie("creator")),
);

export const currentMember = cache(
  async (): Promise<{ identity: IdentityRow; member: MemberRow } | null> =>
    getMemberSession(await getCtx(), await readCookie("member")),
);

/** `path` is where to return after signing in. */
export async function requireCreator(path = "/dashboard"): Promise<CreatorRow> {
  return (await currentCreator()) ?? redirect(`/login?next=${encodeURIComponent(path)}`);
}

/** For dashboard pages. Somebody else's community looks the same as one that does not exist. */
export const requireCommunity = cache(
  async (id: string, tab = ""): Promise<{ creator: CreatorRow; community: CommunityRow }> => {
    const creator = await requireCreator(`/dashboard/c/${id}${tab}`);
    try {
      return { creator, community: await ownCommunity(await getCtx(), creator.id, id) };
    } catch (err) {
      if (err instanceof PermanentError && err.code === "not_found") notFound();
      throw err;
    }
  },
);
