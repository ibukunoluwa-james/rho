import type { Message, Update } from "grammy/types";
import type { CreatorInfo, ManagedBotInfo, ManagerBackend } from "./backend.ts";
import { personFrom } from "./flow.ts";
import { MEMBER_COMMANDS, manager as text } from "./messages.ts";
import type { ReplyMarkup, TelegramPlatform } from "./platform.ts";

export interface ManagerContext {
  /** Token of our main bot. */
  token: string;
  telegram: TelegramPlatform;
  backend: ManagerBackend;
}

/** Identifies our button in Telegram's answer. Only has to be unique within one message. */
const REQUEST_ID = 1;

/** Handles one update of our main bot. Safe to run twice for the same update. */
export async function handleManagerUpdate(update: Update, ctx: ManagerContext): Promise<void> {
  if (update.managed_bot) {
    const { user, bot } = update.managed_bot;
    return connectBot(ctx, String(user.id), {
      telegramBotId: String(bot.id),
      username: bot.username ?? "",
      name: bot.first_name,
    });
  }
  // The "bot created" chat message says the same as the `managed_bot` update, so it is ignored.
  if (update.message?.chat.type === "private" && !update.message.managed_bot_created)
    return onMessage(update.message, ctx);
}

async function onMessage(message: Message, ctx: ManagerContext): Promise<void> {
  if (!message.from || message.from.is_bot) return;
  const userId = String(message.from.id);
  const say = (html: string, markup?: ReplyMarkup) => ctx.telegram.sendHtml(ctx.token, userId, html, markup);
  const [, command = "", argument] = /^\/([a-z_]+)(?:@\w+)?(?:\s+(\S+))?/i.exec(message.text ?? "") ?? [];

  switch (command.toLowerCase()) {
    case "start": {
      if (argument) {
        const { status } = await ctx.backend.linkCreator(argument, personFrom(message.from));
        if (status !== "linked") {
          await say(status === "taken" ? text.linkTaken : text.linkExpired, dashboardButton(ctx));
          return;
        }
        await say(text.linked);
        if (await connectPending(ctx, userId)) return;
      }
      return offerBot(ctx, userId);
    }
    case "newbot":
      return offerBot(ctx, userId);
    case "mybots": {
      if (!(await ctx.backend.getCreator(userId))) {
        await say(text.openDashboard, dashboardButton(ctx));
        return;
      }
      const bots = await ctx.backend.listBots(userId);
      await say(bots.length > 0 ? text.bots(bots) : text.noBots, {
        inline_keyboard: bots
          .filter((b) => b.status === "active" && b.communities.length === 0)
          .map((b) => [
            {
              text: `${text.buttons.addToGroup}: @${b.username}`,
              url: ctx.telegram.addToGroupLink(b.username),
            },
          ]),
      });
      return;
    }
    default:
      await say(text.help, dashboardButton(ctx));
  }
}

function dashboardButton(ctx: ManagerContext): ReplyMarkup {
  return { inline_keyboard: [[{ text: text.buttons.dashboard, url: ctx.backend.dashboardUrl() }]] };
}

async function offerBot(ctx: ManagerContext, userId: string): Promise<void> {
  const creator = await ctx.backend.getCreator(userId);
  if (!creator) {
    await ctx.telegram.sendHtml(ctx.token, userId, text.openDashboard, dashboardButton(ctx));
    return;
  }
  await ctx.telegram.sendHtml(ctx.token, userId, text.create, {
    keyboard: [
      [
        {
          text: text.buttons.create,
          request_managed_bot: { request_id: REQUEST_ID, ...suggestBot(creator, userId) },
        },
      ],
    ],
    resize_keyboard: true,
    one_time_keyboard: true,
  });
}

/** Telegram usernames have 5 to 32 characters, start with a letter, and a bot's ends in "bot". */
export function suggestBot(
  creator: CreatorInfo,
  userId: string,
): { suggested_name: string; suggested_username: string } {
  const name = [...(creator.suggestedBotName ?? "").trim()].slice(0, 60).join("") || "My community";
  const letters = name
    .normalize("NFD")
    .replace(/[^A-Za-z0-9]/g, "")
    .replace(/^\d+/, "")
    .slice(0, 22);
  // The last digits of the account make a clash less likely. The person can still change it.
  return { suggested_name: name, suggested_username: `${letters || "Community"}${userId.slice(-4)}_bot` };
}

/** Returns true when at least one waiting bot was connected. */
async function connectPending(ctx: ManagerContext, userId: string): Promise<boolean> {
  const pending = (await ctx.backend.getState(userId))?.pendingBots ?? [];
  if (pending.length === 0) return false;
  for (const bot of pending) await connectBot(ctx, userId, bot);
  await ctx.backend.setState(userId, { pendingBots: [] });
  return true;
}

/**
 * Runs for a new bot, a new token and a new owner alike. Always fetches the token Telegram has now,
 * so updates that arrive twice or in the wrong order still end with the right one.
 */
async function connectBot(ctx: ManagerContext, ownerId: string, bot: ManagedBotInfo): Promise<void> {
  const token = await ctx.telegram.getManagedBotToken(ctx.token, bot.telegramBotId);
  const saved = await ctx.backend.saveBot({ ...bot, token, ownerTelegramId: ownerId });

  if (saved.status === "unknown_owner") {
    const pending = (await ctx.backend.getState(ownerId))?.pendingBots ?? [];
    await ctx.backend.setState(ownerId, {
      pendingBots: [...pending.filter((b) => b.telegramBotId !== bot.telegramBotId), bot],
    });
    await ctx.telegram.sendHtml(ctx.token, ownerId, text.notLinkedYet(bot.username), dashboardButton(ctx));
    return;
  }

  await ctx.telegram.setWebhook({ token, url: saved.webhookUrl, secretToken: saved.webhookSecret });
  await ctx.telegram.setCommands(token, MEMBER_COMMANDS);
  if (saved.ready) return;

  await ctx.telegram.sendHtml(ctx.token, ownerId, text.created(bot.username), { remove_keyboard: true });
  await ctx.telegram.sendHtml(ctx.token, ownerId, text.addToGroup(bot.username), {
    inline_keyboard: [
      [{ text: text.buttons.addToGroup, url: ctx.telegram.addToGroupLink(bot.username) }],
      [{ text: text.buttons.addToChannel, url: ctx.telegram.addToChannelLink(bot.username) }],
    ],
  });
  await ctx.backend.markBotReady(bot.telegramBotId);
}
