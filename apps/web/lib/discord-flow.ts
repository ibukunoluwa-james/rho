import "server-only";
import { hashSecret } from "@rho/db";
import {
  type Ctx,
  claimPlace,
  claimToken,
  connectDiscord,
  createSession,
  errorText,
  findClaim,
  findCommunityBySlug,
  findOrCreateCreator,
  findOwnMembership,
  issueToken,
  memberRetryAccess,
  ownCommunity,
  useToken as redeemToken,
  saveIdentity,
} from "@rho/engine";
import { z } from "zod";
import { explain } from "@/lib/action.ts";
import { leaveNote } from "@/lib/note.ts";
import { getCtx } from "@/lib/runtime.ts";
import { safePath } from "@/lib/safe-path.ts";
import { currentCreator, ensureBrowserKey, readCookie, writeCookie } from "@/lib/session.ts";

/** What a visitor is signing in for. Kept on our side, and only for ten minutes. */
const flowSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("join"), slug: z.string() }),
  z.object({ kind: z.literal("claim"), rowId: z.uuid() }),
  z.object({ kind: z.literal("me") }),
  z.object({ kind: z.literal("creator"), next: z.string() }),
  z.object({ kind: z.literal("server"), communityId: z.uuid(), creatorId: z.uuid() }),
]);
type Flow = z.infer<typeof flowSchema>;

const MEMBER_SCOPES = ["identify", "email", "guilds.join"] as const;
const LOST = "/sign-in-problem";

const redirectUri = (ctx: Ctx): string => `${ctx.config.APP_URL}/api/auth/discord/callback`;

async function readFlow(ctx: Ctx, q: URLSearchParams): Promise<Flow | null> {
  switch (q.get("flow")) {
    case "join": {
      const c = await findCommunityBySlug(ctx, q.get("slug") ?? "");
      return c?.platform === "discord" ? { kind: "join", slug: c.slug } : null;
    }
    case "claim": {
      const claim = await findClaim(ctx, q.get("token") ?? "");
      return claim?.c.platform === "discord" ? { kind: "claim", rowId: claim.row.id } : null;
    }
    case "me":
      return { kind: "me" };
    case "creator":
      return { kind: "creator", next: safePath(q.get("next"), "/dashboard") };
    case "server": {
      const creator = await currentCreator();
      const id = z.uuid().safeParse(q.get("community"));
      if (!creator || !id.success) return null;
      const c = await ownCommunity(ctx, creator.id, id.data);
      return { kind: "server", communityId: c.id, creatorId: creator.id };
    }
    default:
      return null;
  }
}

/** The address at Discord to send the visitor to. */
export async function beginDiscord(q: URLSearchParams): Promise<string> {
  const ctx = await getCtx();
  if (!ctx.discordOAuth) return `${LOST}?why=off`;
  const flow = await readFlow(ctx, q);
  if (!flow) return LOST;
  // The answer only counts in this browser. That stops somebody planting their own sign-in here.
  const browser = hashSecret(await ensureBrowserKey());
  const state = await issueToken(ctx, "oauth_state", "discord", { flow, browser }, 10);
  if (flow.kind === "server") return ctx.discordOAuth.installUrl({ redirectUri: redirectUri(ctx), state });
  return ctx.discordOAuth.authorizeUrl({
    redirectUri: redirectUri(ctx),
    state,
    scopes: flow.kind === "creator" ? ["identify", "email"] : MEMBER_SCOPES,
  });
}

/** Where a visitor goes when they pressed Cancel at Discord. */
function startOf(ctx: Ctx, flow: Flow): string {
  switch (flow.kind) {
    case "join":
      return `/join/${flow.slug}?signin=canceled`;
    case "claim":
      return `/claim/${claimToken(ctx, flow.rowId)}?signin=canceled`;
    case "me":
      return "/me";
    case "creator":
      return "/login?problem=canceled";
    case "server":
      return `/dashboard/c/${flow.communityId}/setup`;
  }
}

/** Finishes a sign-in and returns the path on our site to continue at. */
export async function finishDiscord(q: URLSearchParams): Promise<string> {
  const ctx = await getCtx();
  const used = await redeemToken(ctx, "oauth_state", q.get("state") ?? "");
  const browser = await readCookie("browser");
  if (
    !ctx.discordOAuth ||
    used?.subject !== "discord" ||
    !browser ||
    used.data.browser !== hashSecret(browser)
  )
    return LOST;
  const parsed = flowSchema.safeParse(used.data.flow);
  if (!parsed.success) return LOST;
  const flow = parsed.data;
  const code = q.get("code");
  if (!code) return startOf(ctx, flow);
  try {
    return await complete(ctx, ctx.discordOAuth, flow, code);
  } catch (err) {
    const message = await explain(`discord-${flow.kind}`, err);
    const start = startOf(ctx, flow).split("?")[0] ?? "/";
    return `${start}?note=${await leaveNote(message)}`;
  }
}

async function complete(
  ctx: Ctx,
  oauth: NonNullable<Ctx["discordOAuth"]>,
  flow: Flow,
  code: string,
): Promise<string> {
  const tokens = await oauth.exchangeCode(code, redirectUri(ctx));

  if (flow.kind === "server") {
    const creator = await currentCreator();
    if (creator?.id !== flow.creatorId) return LOST;
    // Discord names the server itself, after checking that this person may manage it.
    const setup = `/dashboard/c/${flow.communityId}/setup`;
    if (!tokens.guildId)
      return `${setup}?note=${await leaveNote("Discord did not say which server you chose. Please add the bot again.")}`;
    await connectDiscord(ctx, creator.id, flow.communityId, tokens.guildId);
    return setup;
  }

  const user = await oauth.getUser(tokens.accessToken);
  if (flow.kind === "creator") {
    // Only the name was needed, so give the sign-in back.
    void oauth
      .revoke(tokens.accessToken)
      .catch((err: unknown) =>
        ctx.log.warn({ err: errorText(err) }, "Could not end a creator's Discord sign-in"),
      );
    // An unconfirmed address could belong to somebody else.
    if (!user.email || !user.emailVerified) return "/login?problem=discord_email";
    const creator = await findOrCreateCreator(ctx, user.email, user.displayName);
    await writeCookie("creator", await createSession(ctx, { creatorId: creator.id }));
    return flow.next;
  }

  const { identity } = await saveIdentity(ctx, {
    platform: "discord",
    externalUserId: user.id,
    username: user.username,
    displayName: user.displayName,
    email: user.emailVerified ? user.email : null,
    ...(tokens.scopes.includes("guilds.join")
      ? {
          tokens: {
            accessToken: tokens.accessToken,
            refreshToken: tokens.refreshToken,
            expiresAt: tokens.expiresAt,
          },
        }
      : {}),
  });
  await writeCookie("member", await createSession(ctx, { identityId: identity.id }));
  if (flow.kind === "me") return "/me";
  if (flow.kind === "claim") {
    const token = claimToken(ctx, flow.rowId);
    const result = await claimPlace(ctx, token, identity);
    return result.status === "claimed"
      ? `/join/${result.slug}/status`
      : `/claim/${token}?result=${result.status}`;
  }
  const community = await findCommunityBySlug(ctx, flow.slug);
  if (!community) return "/me";
  // Somebody who paid and could not be let in often signs in again to fix exactly that.
  await memberRetryAccess(ctx, community.id, identity.id);
  const own = await findOwnMembership(ctx, community.id, identity.id);
  return own?.membership.desired === "in" ? `/join/${community.slug}/status` : `/join/${community.slug}`;
}
