import { schema as s } from "@rho/db";
import { MANAGER_BOT_UPDATES, MANAGER_COMMANDS } from "@rho/platforms";
import { eq } from "drizzle-orm";
import { type Ctx, errorText } from "./context.ts";
import { SECRET } from "./store.ts";

export function botWebhookUrl(ctx: Ctx, botId: string): string {
  return `${ctx.config.APP_URL}/api/webhooks/telegram/${botId}`;
}

/**
 * Tells Telegram where to send messages for our main bot and for every creator's bot. Safe to repeat,
 * and it repairs them all by itself after the public address of this server changed.
 */
export async function setUpBots(ctx: Ctx): Promise<number> {
  const { TELEGRAM_BOT_TOKEN: mainToken, TELEGRAM_WEBHOOK_SECRET: mainSecret } = ctx.config;
  let failed = 0;
  if (mainToken && mainSecret) {
    try {
      await ctx.telegram.setWebhook({
        token: mainToken,
        url: botWebhookUrl(ctx, "main"),
        secretToken: mainSecret,
        allowedUpdates: MANAGER_BOT_UPDATES,
      });
      await ctx.telegram.setCommands(mainToken, MANAGER_COMMANDS);
    } catch (err) {
      failed++;
      ctx.log.error({ err: errorText(err) }, "Could not set up our main Telegram bot");
    }
  }
  for (const bot of await ctx.db.select().from(s.bots).where(eq(s.bots.status, "active"))) {
    try {
      await ctx.telegram.setWebhook({
        token: ctx.vault.decrypt(bot.tokenEnc, SECRET.botToken),
        url: botWebhookUrl(ctx, bot.id),
        secretToken: bot.webhookSecret,
      });
    } catch (err) {
      // The hourly check of the community tells the creator when their bot no longer works.
      failed++;
      ctx.log.warn(
        { botId: bot.id, err: errorText(err) },
        "Could not refresh the address of a creator's bot",
      );
    }
  }
  return failed;
}
