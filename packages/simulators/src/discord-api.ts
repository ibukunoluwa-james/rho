import { createHash } from "node:crypto";
import type { Context, MiddlewareHandler } from "hono";
import { Hono } from "hono";
import {
  type DiscordWorld,
  type Grant,
  PERMISSIONS,
  type SimGuild,
  type SimMember,
  type SimRole,
  type SimUser,
} from "./discord-state.ts";

/** Codes and texts as listed in discord-api-types' RESTJSONErrorCodes. */
const ERRORS = {
  unauthorized: [401, 0, "401: Unauthorized"],
  notFound: [404, 0, "404: Not Found"],
  unknownChannel: [404, 10003, "Unknown Channel"],
  unknownGuild: [404, 10004, "Unknown Guild"],
  unknownInvite: [404, 10006, "Unknown Invite"],
  unknownMember: [404, 10007, "Unknown Member"],
  unknownRole: [404, 10011, "Unknown Role"],
  unknownUser: [404, 10013, "Unknown User"],
  serverLimit: [400, 30001, "Maximum number of guilds reached (100)"],
  banned: [403, 40007, "The user is banned from this guild."],
  missingAccess: [403, 50001, "Missing Access"],
  emptyMessage: [400, 50006, "Cannot send an empty message"],
  cannotMessage: [403, 50007, "Cannot send messages to this user"],
  missingPermissions: [403, 50013, "Missing Permissions"],
  invalidUserToken: [403, 50025, "Invalid OAuth2 access token"],
  missingScope: [403, 50026, "Missing required OAuth2 scope"],
  invalidForm: [400, 50035, "Invalid Form Body"],
  noMutualGuilds: [403, 50278, "Cannot send messages to this user due to having no mutual guilds"],
} as const satisfies Record<string, readonly [400 | 401 | 403 | 404, number, string]>;

class ApiError extends Error {
  constructor(readonly kind: keyof typeof ERRORS) {
    super(kind);
  }
}

export interface RateLimit {
  /** Calls allowed per route and server in each window. */
  limit: number;
  windowSeconds: number;
}

/** Runs on the real clock, because the bot library does too. */
export class RateLimiter {
  rule: RateLimit | null = null;
  #forced: { times: number; retryAfterSeconds: number; isGlobal: boolean } | null = null;
  readonly #buckets = new Map<string, { used: number; resetAt: number }>();

  setRule(rule: RateLimit | null): void {
    this.rule = rule;
    this.#buckets.clear();
  }

  /** The next calls are refused with this wait, whatever the rule says. */
  refuseNext(times: number, retryAfterSeconds: number, isGlobal: boolean): void {
    this.#forced = times > 0 ? { times, retryAfterSeconds, isGlobal } : null;
  }

  readonly middleware: MiddlewareHandler = async (c, next) => {
    if (this.#forced) {
      const { retryAfterSeconds, isGlobal } = this.#forced;
      this.#forced.times -= 1;
      if (this.#forced.times <= 0) this.#forced = null;
      return refuse(c, retryAfterSeconds, isGlobal);
    }
    if (!this.rule) return next();

    const { route, major } = routeOf(c.req.method, c.req.path);
    const key = `${route}:${major}`;
    const now = Date.now();
    let bucket = this.#buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { used: 0, resetAt: now + this.rule.windowSeconds * 1_000 };
      this.#buckets.set(key, bucket);
    }
    const isOver = bucket.used >= this.rule.limit;
    if (!isOver) bucket.used += 1;
    const waitSeconds = (bucket.resetAt - now) / 1_000;
    c.header("X-RateLimit-Limit", String(this.rule.limit));
    c.header("X-RateLimit-Remaining", String(this.rule.limit - bucket.used));
    c.header("X-RateLimit-Reset", (bucket.resetAt / 1_000).toFixed(3));
    c.header("X-RateLimit-Reset-After", waitSeconds.toFixed(3));
    c.header("X-RateLimit-Bucket", createHash("md5").update(route).digest("hex"));
    if (isOver) return refuse(c, waitSeconds, false);
    return next();
  };
}

function refuse(c: Context, retryAfterSeconds: number, isGlobal: boolean): Response {
  c.header("Retry-After", String(Math.ceil(retryAfterSeconds)));
  c.header("X-RateLimit-Scope", isGlobal ? "global" : "user");
  if (isGlobal) c.header("X-RateLimit-Global", "true");
  const body = { message: "You are being rate limited.", retry_after: retryAfterSeconds, global: isGlobal };
  return c.json(body, 429);
}

/** Discord counts per route shape and per server or channel, not per member. */
function routeOf(method: string, path: string): { route: string; major: string } {
  const major = /\/(?:guilds|channels)\/(\d+)/.exec(path)?.[1] ?? "none";
  return { route: `${method} ${path.replace(/\d{17,}/g, ":id")}`, major };
}

/** The part of Discord's web API that a member-managing bot uses. */
export function discordApi(world: DiscordWorld, botToken: string): Hono {
  const api = new Hono();

  api.onError((error, c) => {
    if (!(error instanceof ApiError)) throw error;
    const [status, code, message] = ERRORS[error.kind];
    return c.json({ message, code }, status);
  });

  const requireBot = (c: Context): void => {
    if (c.req.header("Authorization") !== `Bot ${botToken}`) throw new ApiError("unauthorized");
  };
  const requirePerson = (c: Context, scope: string): Grant => {
    const token = /^Bearer (.+)$/.exec(c.req.header("Authorization") ?? "")?.[1];
    const grant = token ? world.grantFor(token) : null;
    if (!grant) throw new ApiError("unauthorized");
    if (!grant.scopes.includes(scope)) throw new ApiError("missingScope");
    return grant;
  };
  /** The server in the address, once the bot has shown it is a member of it. */
  const botGuild = (c: Context): SimGuild => {
    requireBot(c);
    const guild = world.guilds.get(idParam(c, "guild"));
    if (!guild?.members.has(world.bot.id)) throw new ApiError("unknownGuild");
    return guild;
  };
  const botNeeds = (guild: SimGuild, ...anyOf: bigint[]): void => {
    const granted = world.permissionsOf(guild, world.bot.id);
    if (!anyOf.some((bit) => granted & bit)) throw new ApiError("missingPermissions");
  };
  const manageableRole = (guild: SimGuild, roleId: string): SimRole => {
    botNeeds(guild, PERMISSIONS.manageRoles);
    const role = guild.roles.get(roleId);
    if (!role) throw new ApiError("unknownRole");
    const isBelowBot = role.position < world.topPosition(guild, world.bot.id);
    if (role.managed || role.id === guild.id || !isBelowBot) throw new ApiError("missingPermissions");
    return role;
  };
  const memberOf = (guild: SimGuild, c: Context): SimMember => {
    const userId = idParam(c, "user");
    if (!world.users.has(userId)) throw new ApiError("unknownUser");
    const member = guild.members.get(userId);
    if (!member) throw new ApiError("unknownMember");
    return member;
  };
  const audit = (
    c: Context,
    guild: SimGuild,
    action: "member_kick" | "member_role_update" | "role_create" | "invite_delete",
    targetId: string,
  ): void => {
    const reason = c.req.header("X-Audit-Log-Reason");
    world.auditLog.push({
      guildId: guild.id,
      action,
      targetId,
      reason: reason ? decodeURIComponent(reason) : null,
    });
  };

  api.get("/users/@me", (c) => {
    if (c.req.header("Authorization")?.startsWith("Bot ")) {
      requireBot(c);
      return c.json(userJson(world.bot));
    }
    const grant = requirePerson(c, "identify");
    const user = world.user(grant.userId);
    const email = grant.scopes.includes("email") ? { email: user.email, verified: user.emailVerified } : {};
    return c.json({ ...userJson(user), ...email });
  });

  api.get("/users/@me/guilds", (c) => {
    const { userId } = requirePerson(c, "guilds");
    const page = pageOf(c, world.guildsOf(userId), (guild) => guild.id, { max: 200, fallback: 200 });
    return c.json(
      page.map((guild) => ({
        id: guild.id,
        name: guild.name,
        icon: null,
        banner: null,
        owner: guild.ownerId === userId,
        permissions: allowedBits(world.permissionsOf(guild, userId)),
        features: [],
      })),
    );
  });

  api.post("/users/@me/channels", async (c) => {
    requireBot(c);
    const body = await jsonBody(c);
    const userId = typeof body.recipient_id === "string" ? body.recipient_id : "";
    const user = world.users.get(userId);
    if (!user) throw new ApiError("unknownUser");
    return c.json({ id: world.openDm(userId), type: 1, last_message_id: null, recipients: [userJson(user)] });
  });

  api.post("/channels/:channel/messages", async (c) => {
    requireBot(c);
    const channelId = idParam(c, "channel");
    const user = world.users.get(world.dmChannels.get(channelId) ?? "");
    if (!user) throw new ApiError("unknownChannel");
    const { content, buttons, nonce } = readMessage(await jsonBody(c));
    if (world.guildsOf(world.bot.id).every((guild) => !guild.members.has(user.id))) {
      throw new ApiError("noMutualGuilds");
    }
    if (user.dmsClosed || user.isBot) throw new ApiError("cannotMessage");
    const id = world.deliver({ userId: user.id, text: content, buttons }, nonce);
    return c.json({
      id,
      channel_id: channelId,
      content,
      author: userJson(world.bot),
      timestamp: world.now().toISOString(),
      nonce,
    });
  });

  api.get("/applications/@me", (c) => {
    requireBot(c);
    return c.json({
      id: world.bot.id,
      name: world.bot.displayName,
      flags: world.membersIntent ? 1 << 15 : 0,
      bot_public: true,
    });
  });

  api.get("/guilds/:guild", (c) => {
    const guild = botGuild(c);
    const counts =
      c.req.query("with_counts") === "true"
        ? { approximate_member_count: guild.members.size, approximate_presence_count: 1 }
        : {};
    return c.json({
      id: guild.id,
      name: guild.name,
      icon: null,
      owner_id: guild.ownerId,
      roles: [...guild.roles.values()].map(roleJson),
      features: guild.invitesPaused ? ["INVITES_DISABLED"] : [],
      vanity_url_code: null,
      ...counts,
    });
  });

  api.get("/guilds/:guild/roles", (c) => c.json([...botGuild(c).roles.values()].map(roleJson)));

  api.post("/guilds/:guild/roles", async (c) => {
    const guild = botGuild(c);
    botNeeds(guild, PERMISSIONS.manageRoles);
    const body = await jsonBody(c);
    const name = typeof body.name === "string" && body.name ? body.name : "new role";
    const wanted = typeof body.permissions === "string" ? body.permissions : "0";
    if (!/^\d+$/.test(wanted) || name.length > 100) throw new ApiError("invalidForm");
    const permissions = BigInt(wanted);
    // A bot can only hand out permissions it has itself.
    if (permissions & ~world.permissionsOf(guild, world.bot.id)) throw new ApiError("missingPermissions");
    const role = world.createRole(guild, { name, permissions });
    audit(c, guild, "role_create", role.id);
    return c.json(roleJson(role));
  });

  api.get("/guilds/:guild/members", (c) => {
    const guild = botGuild(c);
    if (!world.membersIntent) throw new ApiError("missingAccess");
    const members = [...guild.members.values()];
    const page = pageOf(c, members, (member) => member.user.id, { max: 1_000, fallback: 1 });
    return c.json(page.map(memberJson));
  });

  api.get("/guilds/:guild/members/:user", (c) => c.json(memberJson(memberOf(botGuild(c), c))));

  api.put("/guilds/:guild/members/:user", async (c) => {
    const guild = botGuild(c);
    botNeeds(guild, PERMISSIONS.createInvite);
    const user = world.users.get(idParam(c, "user"));
    if (!user) throw new ApiError("unknownUser");
    const body = await jsonBody(c);
    const grant = typeof body.access_token === "string" ? world.grantFor(body.access_token) : null;
    if (grant?.userId !== user.id) throw new ApiError("invalidUserToken");
    if (!grant.scopes.includes("guilds.join")) throw new ApiError("missingScope");
    if (guild.bans.has(user.id)) throw new ApiError("banned");
    if (guild.members.has(user.id)) return c.body(null, 204);
    if (world.isAtServerLimit(user)) throw new ApiError("serverLimit");
    const roleIds = Array.isArray(body.roles) ? body.roles.map(String) : [];
    for (const roleId of roleIds) manageableRole(guild, roleId);
    return c.json(memberJson(world.addMember(guild, user, roleIds)), 201);
  });

  api.delete("/guilds/:guild/members/:user", (c) => {
    const guild = botGuild(c);
    botNeeds(guild, PERMISSIONS.kickMembers);
    const { user } = memberOf(guild, c);
    const outranksBot = world.topPosition(guild, user.id) >= world.topPosition(guild, world.bot.id);
    if (user.id === guild.ownerId || outranksBot) throw new ApiError("missingPermissions");
    world.removeMember(guild, user.id);
    audit(c, guild, "member_kick", user.id);
    return c.body(null, 204);
  });

  const setRole = (has: boolean) => (c: Context) => {
    const guild = botGuild(c);
    const member = memberOf(guild, c);
    const role = manageableRole(guild, idParam(c, "role"));
    world.setMemberRole(guild, member, role.id, has);
    audit(c, guild, "member_role_update", member.user.id);
    return c.body(null, 204);
  };
  api.put("/guilds/:guild/members/:user/roles/:role", setRole(true));
  api.delete("/guilds/:guild/members/:user/roles/:role", setRole(false));

  api.get("/guilds/:guild/invites", (c) => {
    const guild = botGuild(c);
    botNeeds(guild, PERMISSIONS.manageGuild, PERMISSIONS.viewAuditLog);
    return c.json(
      [...guild.invites.values()].map((invite) => ({
        type: 0,
        code: invite.code,
        guild: { id: guild.id, name: guild.name },
        channel: { id: guild.id, name: "general", type: 0 },
        inviter: userJson(invite.createdBy),
        uses: invite.uses,
        max_uses: invite.maxUses,
        max_age: 0,
        temporary: false,
        expires_at: null,
      })),
    );
  });

  api.delete("/invites/:code", (c) => {
    requireBot(c);
    const code = c.req.param("code") ?? "";
    const guild = [...world.guilds.values()].find((g) => g.invites.has(code));
    if (!guild) throw new ApiError("unknownInvite");
    botNeeds(guild, PERMISSIONS.manageGuild);
    guild.invites.delete(code);
    audit(c, guild, "invite_delete", code);
    return c.json({ type: 0, code });
  });

  api.all("*", () => {
    throw new ApiError("notFound");
  });

  return api;
}

/* ----------------------------------------------------------------- reading */

function idParam(c: Context, name: string): string {
  const id = c.req.param(name) ?? "";
  if (!/^\d{17,20}$/.test(id)) throw new ApiError("invalidForm");
  return id;
}

async function jsonBody(c: Context): Promise<Record<string, unknown>> {
  try {
    const body: unknown = await c.req.json();
    if (typeof body === "object" && body !== null) return Object.fromEntries(Object.entries(body));
  } catch {
    // Falls through to the same answer as any other unreadable body.
  }
  throw new ApiError("invalidForm");
}

function pageOf<T>(
  c: Context,
  all: T[],
  idOf: (item: T) => string,
  size: { max: number; fallback: number },
): T[] {
  const limit = Number(c.req.query("limit") ?? size.fallback);
  const after = c.req.query("after") ?? "0";
  const isValid = Number.isInteger(limit) && limit >= 1 && limit <= size.max && /^\d+$/.test(after);
  if (!isValid) throw new ApiError("invalidForm");
  return all
    .filter((item) => compareIds(idOf(item), after) > 0)
    .sort((a, b) => compareIds(idOf(a), idOf(b)))
    .slice(0, limit);
}

/** Orders long numbers without the cost of turning thousands of them into BigInts. */
function compareIds(a: string, b: string): number {
  if (a.length !== b.length) return a.length - b.length;
  return a < b ? -1 : a > b ? 1 : 0;
}

interface MessageInput {
  content: string;
  buttons: { label: string; url: string }[];
  nonce: string | null;
}

function readMessage(body: Record<string, unknown>): MessageInput {
  const content = typeof body.content === "string" ? body.content : "";
  if (content.length > 2_000) throw new ApiError("invalidForm");
  if (!content.trim()) throw new ApiError("emptyMessage");
  const rows = Array.isArray(body.components) ? body.components : [];
  if (rows.length > 5) throw new ApiError("invalidForm");
  const buttons = rows.flatMap((row) => {
    const components: unknown = row?.type === 1 ? row.components : null;
    if (!Array.isArray(components) || components.length < 1 || components.length > 5) {
      throw new ApiError("invalidForm");
    }
    return components.map(readLinkButton);
  });
  const nonce = body.nonce === undefined ? null : String(body.nonce);
  if (nonce !== null && nonce.length > 25) throw new ApiError("invalidForm");
  return { content, buttons, nonce: body.enforce_nonce === true ? nonce : null };
}

function readLinkButton(button: unknown): { label: string; url: string } {
  const { type, style, label, url } = Object.fromEntries(Object.entries(button ?? {}));
  const isLink = type === 2 && style === 5 && typeof label === "string" && typeof url === "string";
  if (!isLink || label.length < 1 || label.length > 80 || !/^https?:\/\//.test(url)) {
    throw new ApiError("invalidForm");
  }
  return { label, url };
}

/* ----------------------------------------------------------------- writing */

function userJson(user: SimUser) {
  return {
    id: user.id,
    username: user.username,
    global_name: user.isBot ? null : user.displayName,
    discriminator: "0",
    avatar: null,
    bot: user.isBot || undefined,
  };
}

function memberJson(member: SimMember) {
  return {
    user: userJson(member.user),
    nick: member.nick,
    avatar: null,
    roles: [...member.roles],
    joined_at: member.joinedAt.toISOString(),
    premium_since: null,
    deaf: false,
    mute: false,
    flags: 0,
    pending: false,
  };
}

function roleJson(role: SimRole) {
  return {
    id: role.id,
    name: role.name,
    color: 0,
    hoist: false,
    icon: null,
    unicode_emoji: null,
    position: role.position,
    permissions: allowedBits(role.permissions),
    managed: role.managed,
    mentionable: false,
    flags: 0,
  };
}

/** Owners hold every permission, kept as -1 inside the simulator. */
function allowedBits(permissions: bigint): string {
  return BigInt.asUintN(53, permissions).toString();
}
