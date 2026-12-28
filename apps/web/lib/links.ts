import "server-only";
import { botLink, type CommunityRow, type Ctx } from "@rho/engine";

/** The link creators share. Telegram may only be sold inside Telegram, so there it opens the bot. */
export async function joinLink(ctx: Ctx, c: CommunityRow): Promise<string | null> {
  return c.platform === "telegram" ? botLink(ctx, c, c.slug) : `${ctx.config.APP_URL}/join/${c.slug}`;
}

/** Where "Open Discord" leads. The demo opens the local stand-in. */
export function discordServerUrl(ctx: Ctx, guildId: string): string {
  const { DEMO_MODE, DISCORD_API_BASE } = ctx.config;
  if (DEMO_MODE && DISCORD_API_BASE) return `${new URL(DISCORD_API_BASE).origin}/_sim`;
  return `https://discord.com/channels/${encodeURIComponent(guildId)}`;
}
