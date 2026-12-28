import { schema as s } from "@rho/db";
import { type Ctx, errorText, type PresenceReport, reportPresence } from "@rho/engine";
import {
  Client,
  Events,
  GatewayIntentBits,
  type GuildMember,
  type PartialGuildMember,
  PermissionFlagsBits,
} from "discord.js";
import { and, eq } from "drizzle-orm";

export interface Listener {
  stop(): Promise<void>;
}

type CommunityRow = typeof s.communities.$inferSelect;

async function findCommunity(ctx: Ctx, guildId: string): Promise<CommunityRow | null> {
  const [c] = await ctx.db
    .select()
    .from(s.communities)
    .where(and(eq(s.communities.platform, "discord"), eq(s.communities.externalId, guildId)));
  return c ?? null;
}

/** With "role only" removal, being inside means having the paid role. */
function presenceOf(
  c: CommunityRow,
  isInServer: boolean,
  roleIds: readonly string[],
): PresenceReport["presence"] {
  if (!isInServer) return "out";
  if (c.removalStyle === "role") return c.paidRoleId && roleIds.includes(c.paidRoleId) ? "in" : "out";
  return "in";
}

/**
 * Listens to Discord for people who come in, leave or lose their role. This only makes things
 * faster: the member check every 6 hours finds the same people without it.
 */
export async function listenToDiscord(ctx: Ctx, token: string): Promise<Listener> {
  const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers] });
  const report = async (guildId: string, member: GuildMember | PartialGuildMember, isInServer: boolean) => {
    try {
      const c = await findCommunity(ctx, guildId);
      if (!c) return;
      const roles = member.partial ? [] : [...member.roles.cache.keys()];
      if (isInServer && member.partial && c.removalStyle === "role") return;
      await reportPresence(ctx, c.id, {
        externalUserId: member.id,
        presence: presenceOf(c, isInServer, roles),
        isBot: member.user.bot,
        isProtected: isInServer && !member.partial ? isProtected(member) : undefined,
        displayName: member.displayName,
        leftByThemselves: !isInServer,
      });
    } catch (err) {
      ctx.log.warn({ err: errorText(err) }, "Could not handle a Discord member event");
    }
  };
  client.on(Events.GuildMemberAdd, (m) => void report(m.guild.id, m, true));
  client.on(Events.GuildMemberUpdate, (before, m) => {
    const same =
      !before.partial &&
      before.roles.cache.size === m.roles.cache.size &&
      before.roles.cache.every((_, id) => m.roles.cache.has(id));
    if (!same) void report(m.guild.id, m, true);
  });
  client.on(Events.GuildMemberRemove, (m) => void report(m.guild.id, m, false));
  // The bot was removed from a server. Look at once, so the creator hears about it soon.
  client.on(Events.GuildDelete, (g) => {
    if (g.available === false) return;
    void findCommunity(ctx, g.id)
      .then((c) => c && ctx.queue.send("health", { communityId: c.id }))
      .catch((err) =>
        ctx.log.warn({ err: errorText(err) }, "Could not check a server the bot was removed from"),
      );
  });
  client.on(Events.Error, (err) => ctx.log.error({ err: errorText(err) }, "Discord connection error"));

  let stopped = false;
  let retry: NodeJS.Timeout | undefined;
  const connect = async (attempt: number): Promise<void> => {
    if (stopped) return;
    try {
      await client.login(token);
      ctx.log.info({}, "Connected to Discord");
    } catch (err) {
      const wait = Math.min(300, 5 * 2 ** attempt);
      ctx.log.error(
        { err: errorText(err), wait },
        "Could not connect to Discord. Members are still added, removed and checked without it.",
      );
      retry = setTimeout(() => void connect(attempt + 1), wait * 1000);
    }
  };
  void connect(0);
  return {
    async stop() {
      stopped = true;
      clearTimeout(retry);
      await client.destroy();
    },
  };
}

function isProtected(m: GuildMember): boolean {
  if (m.id === m.guild.ownerId || m.permissions.has(PermissionFlagsBits.Administrator)) return true;
  const own = m.guild.members.me?.roles.highest;
  return own ? m.roles.highest.comparePositionTo(own) >= 0 : false;
}

interface SimEvent {
  seq: number;
  type: "member_added" | "member_removed" | "member_updated";
  guildId: string;
  userId: string;
  username: string;
  isBot: boolean;
  roles: string[];
}

/** The local Discord simulator has no live connection, so the demo reads its list of events. */
export function listenToSimulator(ctx: Ctx, apiBase: string, everyMs = 1000): Listener {
  const url = new URL("/_sim/api/events", apiBase);
  let after: number | null = null;
  let busy = false;
  const read = async () => {
    if (busy) return;
    busy = true;
    try {
      const from: number = after ?? 0;
      url.searchParams.set("after", String(from));
      const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
      const events = (await res.json()) as SimEvent[];
      for (const e of events) {
        after = Math.max(after ?? 0, e.seq);
        const c = await findCommunity(ctx, e.guildId);
        if (c)
          await reportPresence(ctx, c.id, {
            externalUserId: e.userId,
            presence: presenceOf(c, e.type !== "member_removed", e.roles),
            isBot: e.isBot,
            displayName: e.username,
            leftByThemselves: e.type === "member_removed",
          });
      }
      after ??= 0;
    } catch (err) {
      ctx.log.debug({ err: errorText(err) }, "The Discord simulator does not answer");
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(() => void read(), everyMs);
  return {
    async stop() {
      clearInterval(timer);
    },
  };
}
