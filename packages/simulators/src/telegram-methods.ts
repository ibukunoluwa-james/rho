import { randomBytes } from "node:crypto";
import { escapeHtml, type TelegramCore } from "./telegram-core.ts";
import {
  BotApiFailure,
  badRequest,
  type SimBot,
  type SimButton,
  type SimChat,
  type SimUser,
} from "./telegram-types.ts";

export type Params = Record<string, unknown>;
type Method = (core: TelegramCore, bot: SimBot, params: Params) => unknown;

const SUBSCRIPTION_PERIOD = 2_592_000;
const ALLOWED_TAGS = new Set(["b", "strong", "i", "em", "u", "s", "code", "pre", "a", "blockquote"]);

/** The Bot API methods rho uses, with Telegram's own rules and error texts. */
export const methods: Record<string, Method> = {
  getMe: (core, bot) => ({
    ...core.botJson(bot),
    can_join_groups: true,
    can_read_all_group_messages: false,
    supports_inline_queries: false,
    can_manage_bots: bot.canManageBots,
  }),

  /* -------------------------------------------------------------- updates */

  setWebhook: (core, bot, p) => {
    const url = text(p, "url", "");
    if (url === "") {
      bot.webhook = null;
      return true;
    }
    // Telegram itself only takes https. Plain http is allowed here for this machine.
    if (!/^https:\/\//.test(url) && !/^http:\/\/(localhost|127\.0\.0\.1)[:/]/.test(url))
      throw badRequest("bad webhook: An HTTPS URL must be provided for webhook");
    const secret = text(p, "secret_token", "") || null;
    if (secret && !/^[A-Za-z0-9_-]{1,256}$/.test(secret))
      throw badRequest("secret token contains unallowed characters");
    if (p.allowed_updates !== undefined) {
      const list = parsed(p.allowed_updates);
      if (!Array.isArray(list)) throw badRequest("can't parse allowed updates");
      bot.allowedUpdates = list.length > 0 ? list.map(String) : null;
    }
    if (p.drop_pending_updates === true) bot.queue.length = 0;
    bot.webhook = { url, secret };
    core.pump(bot);
    return true;
  },
  deleteWebhook: (_core, bot, p) => {
    if (p.drop_pending_updates === true) bot.queue.length = 0;
    bot.webhook = null;
    return true;
  },
  getWebhookInfo: (_core, bot) => ({
    url: bot.webhook?.url ?? "",
    has_custom_certificate: false,
    pending_update_count: bot.queue.length,
    max_connections: 40,
    ...(bot.webhook?.lastError
      ? {
          last_error_date: bot.webhook.lastError.date,
          last_error_message: bot.webhook.lastError.message,
        }
      : {}),
    ...(bot.allowedUpdates ? { allowed_updates: bot.allowedUpdates } : {}),
  }),
  getUpdates: (_core, bot, p) => {
    if (bot.webhook)
      throw new BotApiFailure(
        409,
        "Conflict: can't use getUpdates method while webhook is active; use deleteWebhook to delete the webhook first",
      );
    const offset = integer(p, "offset", 0);
    if (offset > 0) bot.queue = bot.queue.filter((u) => u.update_id >= offset);
    return bot.queue.slice(0, integer(p, "limit", 100));
  },

  /* ------------------------------------------------------------- messages */

  sendMessage: (core, bot, p) => {
    const id = integer(p, "chat_id");
    const raw = text(p, "text", "");
    if (raw.trim() === "") throw badRequest("message text is empty");
    const html = p.parse_mode === "HTML" ? checkedHtml(raw) : escapeHtml(raw);
    if (visibleLength(html) > 4096) throw badRequest("message is too long");
    const { inline, keyboard, removes } = readMarkup(bot, p.reply_markup);

    if (id < 0) {
      const chat = core.chat(id);
      requireInChat(core, bot, chat);
      const sent = core.addMessage(chat.messages, { from: "bot", senderName: bot.name, html, inline });
      return messageJson(core, bot, core.chatJson(chat), sent.id, sent.date, raw);
    }
    const user = reachable(core, bot, id);
    const dialog = core.dialog(bot.id, id);
    const sent = core.addMessage(dialog.messages, { from: "bot", senderName: bot.name, html, inline });
    if (removes) dialog.keyboard = [];
    if (keyboard) dialog.keyboard = keyboard;
    return messageJson(core, bot, core.privateChatJson(user), sent.id, sent.date, raw);
  },
  answerCallbackQuery: (core, _bot, p) => {
    if (!core.callbackQueries.delete(text(p, "callback_query_id")))
      throw badRequest("query is too old and response timeout expired or query ID is invalid");
    return true;
  },
  setMyCommands: (_core, bot, p) => {
    const list = parsed(p.commands);
    if (!Array.isArray(list)) throw badRequest("can't parse BotCommands");
    bot.commands = list.map((c: Params) => {
      const command = text(c, "command");
      const description = text(c, "description");
      if (!/^[a-z0-9_]{1,32}$/.test(command)) throw badRequest("BOT_COMMAND_INVALID");
      if (description.length < 1 || description.length > 256)
        throw badRequest("BOT_COMMAND_DESCRIPTION_INVALID");
      return { command, description };
    });
    return true;
  },
  getMyCommands: (_core, bot) => bot.commands,

  /* --------------------------------------------------------------- groups */

  getChat: (core, bot, p) => {
    const id = integer(p, "chat_id");
    if (id > 0) return { ...core.privateChatJson(reachable(core, bot, id)), accent_color_id: 0 };
    const chat = core.chat(id);
    requireInChat(core, bot, chat);
    return { ...core.chatJson(chat), accent_color_id: 0, max_reaction_count: 11 };
  },
  getChatMemberCount: (core, bot, p) => {
    const chat = core.chat(integer(p, "chat_id"));
    requireInChat(core, bot, chat);
    return core.countInside(chat);
  },
  getChatMember: (core, bot, p) => {
    const chat = core.chat(integer(p, "chat_id"));
    requireInChat(core, bot, chat);
    const id = integer(p, "user_id");
    if (!core.users.has(id) && !core.bots.has(id)) throw badRequest("PARTICIPANT_ID_INVALID");
    return core.memberJson(chat, id);
  },
  getChatAdministrators: (core, bot, p) => {
    const chat = core.chat(integer(p, "chat_id"));
    requireInChat(core, bot, chat);
    return [...chat.members]
      .filter(([id, m]) => {
        if (m.status !== "creator" && m.status !== "administrator") return false;
        return !core.bots.has(id) || id === bot.id || p.return_bots === true;
      })
      .map(([id]) => core.memberJson(chat, id));
  },
  unbanChatMember: (core, bot, p) => {
    const chat = core.chat(integer(p, "chat_id"));
    if (chat.type === "group") throw badRequest("method is available for supergroup and channel chats only");
    const id = removable(core, bot, chat, p);
    const banned = chat.members.get(id)?.status === "kicked";
    if (p.only_if_banned === true && !banned) return true;
    if (banned || core.isInside(chat, id)) core.setMember(chat, id, { status: "left" }, bot.id);
    return true;
  },
  banChatMember: (core, bot, p) => {
    const chat = core.chat(integer(p, "chat_id"));
    const id = removable(core, bot, chat, p);
    // In basic groups people are only removed and can come back through a link.
    core.setMember(chat, id, { status: chat.type === "group" ? "left" : "kicked" }, bot.id);
    return true;
  },

  createChatInviteLink: (core, bot, p) => {
    const chat = core.chat(integer(p, "chat_id"));
    requireRight(core, bot, chat, "canInviteUsers");
    const name = text(p, "name", "");
    if ([...name].length > 32) throw badRequest("invite link name is too long");
    if (p.creates_join_request === true && p.member_limit !== undefined)
      throw badRequest("member limit can't be specified for links requiring administrator approval");
    const invite = {
      link: `${core.linkRoot}/+${randomBytes(12).toString("base64url")}`,
      ...(name ? { name } : {}),
      botId: bot.id,
      createsJoinRequest: p.creates_join_request === true,
      revoked: false,
    };
    chat.invites.push(invite);
    return core.inviteJson(invite);
  },
  revokeChatInviteLink: (core, bot, p) => {
    const chat = core.chat(integer(p, "chat_id"));
    requireRight(core, bot, chat, "canInviteUsers");
    const invite = chat.invites.find((i) => i.link === text(p, "invite_link") && i.botId === bot.id);
    if (!invite) throw badRequest("INVITE_HASH_EXPIRED");
    invite.revoked = true;
    return core.inviteJson(invite);
  },
  approveChatJoinRequest: (core, bot, p) => {
    const { chat, id } = joinRequest(core, bot, p);
    const invite = chat.pending.get(id);
    chat.pending.delete(id);
    core.setMember(chat, id, { status: "member" }, id, { invite });
    return true;
  },
  declineChatJoinRequest: (core, bot, p) => {
    const { chat, id } = joinRequest(core, bot, p);
    chat.pending.delete(id);
    return true;
  },

  /* ---------------------------------------------------------------- Stars */

  createInvoiceLink: (core, bot, p) => {
    const title = text(p, "title", "");
    const description = text(p, "description", "");
    const payload = text(p, "payload", "");
    if (title.length < 1 || title.length > 32) throw badRequest("INVOICE_TITLE_INVALID");
    if (description.length < 1 || description.length > 255) throw badRequest("INVOICE_DESCRIPTION_INVALID");
    const bytes = Buffer.byteLength(payload);
    if (bytes < 1 || bytes > 128) throw badRequest("INVOICE_PAYLOAD_INVALID");
    if (p.currency !== "XTR") throw badRequest("CURRENCY_INVALID");
    if (text(p, "provider_token", "") !== "") throw badRequest("PAYMENT_PROVIDER_INVALID");
    const prices = parsed(p.prices);
    if (!Array.isArray(prices) || prices.length !== 1) throw badRequest("STARS_INVOICE_INVALID");
    const amount = integer(prices[0] as Params, "amount");
    if (amount < 1) throw badRequest("CURRENCY_TOTAL_AMOUNT_INVALID");
    const period = p.subscription_period === undefined ? undefined : integer(p, "subscription_period");
    if (period !== undefined && period !== SUBSCRIPTION_PERIOD)
      throw badRequest("SUBSCRIPTION_PERIOD_INVALID");
    if (period !== undefined && amount > 10_000) throw badRequest("STARS_AMOUNT_INVALID");
    const slug = `$${randomBytes(12).toString("base64url")}`;
    const link = `${core.linkRoot}/${slug}`;
    core.invoices.set(slug, {
      link,
      botId: bot.id,
      title,
      description,
      payload,
      amount,
      ...(period ? { subscriptionPeriod: period } : {}),
    });
    return link;
  },
  answerPreCheckoutQuery: (core, _bot, p) => {
    const answer = core.checkouts.get(text(p, "pre_checkout_query_id"));
    if (!answer) throw badRequest("query is too old and response timeout expired or query ID is invalid");
    if (p.ok !== true && text(p, "error_message", "") === "")
      throw badRequest("error message must be non-empty");
    answer({ ok: p.ok === true, message: text(p, "error_message", "") });
    return true;
  },
  getMyStarBalance: (_core, bot) => ({ amount: bot.starBalance }),
  getStarTransactions: (_core, bot, p) => {
    const offset = integer(p, "offset", 0);
    const limit = integer(p, "limit", 100);
    if (limit < 1 || limit > 100) throw badRequest("invalid limit specified");
    // "In chronological order": the oldest comes first.
    return { transactions: bot.transactions.slice(offset, offset + limit) };
  },
  refundStarPayment: (core, bot, p) => {
    core.refund(bot, integer(p, "user_id"), text(p, "telegram_payment_charge_id"));
    return true;
  },
  editUserStarSubscription: (core, bot, p) => {
    const chargeId = text(p, "telegram_payment_charge_id");
    const userId = integer(p, "user_id");
    const found = core.subscriptions.find((s) => s.id === chargeId && s.botId === bot.id);
    if (!found) throw badRequest("CHARGE_ID_INVALID");
    if (found.userId !== userId) throw badRequest("USER_ID_INVALID");
    if (found.ended) throw badRequest("SUBSCRIPTION_NOT_ACTIVE");
    if (typeof p.is_canceled !== "boolean") throw badRequest("parameter is_canceled is required");
    if (p.is_canceled) found.canceled = true;
    // Allowing it again does not turn it on. The person has to do that themselves.
    found.botCanceled = p.is_canceled;
    return true;
  },

  /* --------------------------------------------------------- managed bots */

  getManagedBotToken: (core, bot, p) => managedBot(core, bot, p).token,
  replaceManagedBotToken: (core, bot, p) => core.replaceToken(managedBot(core, bot, p)),
};

/* -------------------------------------------------------------------- helpers */

function text(p: Params, name: string, fallback?: string): string {
  const value = p[name];
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  if (fallback !== undefined) return fallback;
  throw badRequest(`parameter "${name}" is required`);
}

function integer(p: Params, name: string, fallback?: number): number {
  const value = p[name];
  const n = typeof value === "string" && value !== "" ? Number(value) : value;
  if (typeof n === "number" && Number.isSafeInteger(n)) return n;
  if (value === undefined && fallback !== undefined) return fallback;
  throw badRequest(value === undefined ? `parameter "${name}" is required` : `invalid ${name} specified`);
}

/** Nested values may come as JSON or as JSON text. */
function parsed(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    throw badRequest("can't parse JSON");
  }
}

function reachable(core: TelegramCore, bot: SimBot, userId: number): SimUser {
  if (core.bots.has(userId)) throw new BotApiFailure(403, "Forbidden: bots can't send messages to bots");
  const user = core.users.get(userId);
  if (!user) throw badRequest("chat not found");
  if (user.blocked.has(bot.id)) throw new BotApiFailure(403, "Forbidden: bot was blocked by the user");
  if (!core.mayWrite(bot, user))
    throw new BotApiFailure(403, "Forbidden: bot can't initiate conversation with a user");
  return user;
}

function requireInChat(core: TelegramCore, bot: SimBot, chat: SimChat): void {
  if (core.isInside(chat, bot.id)) return;
  const kicked = chat.members.get(bot.id)?.status === "kicked";
  throw new BotApiFailure(
    403,
    kicked
      ? `Forbidden: bot was kicked from the ${chat.type} chat`
      : `Forbidden: bot is not a member of the ${chat.type} chat`,
  );
}

function requireRight(
  core: TelegramCore,
  bot: SimBot,
  chat: SimChat,
  right: "canInviteUsers" | "canRestrictMembers",
): void {
  requireInChat(core, bot, chat);
  const me = chat.members.get(bot.id);
  if (me?.status === "administrator" && me[right]) return;
  throw badRequest(
    right === "canInviteUsers"
      ? "not enough rights to manage chat invite link"
      : "not enough rights to restrict/unrestrict chat member",
  );
}

function removable(core: TelegramCore, bot: SimBot, chat: SimChat, p: Params): number {
  requireRight(core, bot, chat, "canRestrictMembers");
  const id = integer(p, "user_id");
  if (!core.users.has(id) && !core.bots.has(id)) throw badRequest("PARTICIPANT_ID_INVALID");
  const status = chat.members.get(id)?.status;
  if (status === "creator") throw badRequest("can't remove chat owner");
  if (status === "administrator") throw badRequest("user is an administrator of the chat");
  return id;
}

function joinRequest(core: TelegramCore, bot: SimBot, p: Params): { chat: SimChat; id: number } {
  const chat = core.chat(integer(p, "chat_id"));
  requireRight(core, bot, chat, "canInviteUsers");
  const id = integer(p, "user_id");
  if (!chat.pending.has(id))
    throw badRequest(core.isInside(chat, id) ? "USER_ALREADY_PARTICIPANT" : "HIDE_REQUESTER_MISSING");
  return { chat, id };
}

function managedBot(core: TelegramCore, manager: SimBot, p: Params): SimBot {
  const bot = core.bots.get(integer(p, "user_id"));
  if (!manager.canManageBots || bot?.managerBotId !== manager.id) throw badRequest("BOT_INVALID");
  return bot;
}

function messageJson(
  core: TelegramCore,
  bot: SimBot,
  chat: Params,
  message_id: number,
  date: number,
  text: string,
): Params {
  return { message_id, from: core.botJson(bot), chat, date, text };
}

function visibleLength(html: string): number {
  return html.replace(/<[^>]*>/g, "").replace(/&(amp|lt|gt|quot);/g, "_").length;
}

/** Refuses the same mistakes Telegram refuses, so a missing escape shows up in tests. */
function checkedHtml(html: string): string {
  const open: string[] = [];
  for (const [whole, slash, name = "", rest = ""] of html.matchAll(/<(\/?)([^\s>]*)([^>]*)>?/g)) {
    const tag = name.toLowerCase();
    if (!ALLOWED_TAGS.has(tag) || !whole.endsWith(">"))
      throw badRequest(`can't parse entities: Unsupported start tag "${name}" at byte offset 0`);
    if (slash) {
      if (open.pop() !== tag) throw badRequest(`can't parse entities: Unmatched end tag "${name}"`);
      continue;
    }
    if (rest && !(tag === "a" && /^ href="https?:\/\/[^"]*"$/.test(rest)))
      throw badRequest("can't parse entities: Unexpected attribute");
    open.push(tag);
  }
  if (open.length > 0)
    throw badRequest(`can't parse entities: Can't find end tag corresponding to start tag "${open.at(-1)}"`);
  return html;
}

function readMarkup(
  bot: SimBot,
  value: unknown,
): { inline?: SimButton[][]; keyboard?: SimButton[][]; removes: boolean } {
  const markup = parsed(value) as Params | undefined;
  if (!markup) return { removes: false };
  if (Array.isArray(markup.inline_keyboard)) {
    const inline = markup.inline_keyboard as SimButton[][];
    for (const b of inline.flat()) {
      if (!b.text) throw badRequest("inline keyboard button text must be non-empty");
      if (b.url === undefined && b.callback_data === undefined)
        throw badRequest("text buttons are unallowed in the inline keyboard");
      if (b.url !== undefined && !/^(https?|tg):\/\/\S+$/.test(b.url))
        throw badRequest(`inline keyboard button URL '${b.url}' is invalid: Wrong HTTP URL`);
      const size = Buffer.byteLength(b.callback_data ?? "_");
      if (size < 1 || size > 64) throw badRequest("BUTTON_DATA_INVALID");
    }
    return { inline, removes: false };
  }
  if (Array.isArray(markup.keyboard)) {
    const keyboard = (markup.keyboard as (SimButton | string)[][]).map((row) =>
      row.map((b) => (typeof b === "string" ? { text: b } : b)),
    );
    if (keyboard.flat().some((b) => b.request_managed_bot) && !bot.canManageBots)
      throw badRequest("BOT_MANAGE_NOT_ALLOWED");
    return { keyboard, removes: false };
  }
  return { removes: markup.remove_keyboard === true };
}
