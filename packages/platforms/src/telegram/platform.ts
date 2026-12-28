import { timingSafeEqual } from "node:crypto";
import {
  type ActualMember,
  type AdmitResult,
  type CommunityPlatform,
  type CommunityRef,
  type HealthReport,
  type IdentityRef,
  MINUTE,
  type OutgoingMessage,
  PermanentError,
  type Presence,
  type RemoveResult,
  TemporaryError,
} from "@rho/core";
import type { Api } from "grammy";
import type { BotCommand, ChatMember, InlineKeyboardMarkup, Update, User } from "grammy/types";
import { TELEGRAM_LINK_ROOT, TelegramCaller, TelegramRefusal } from "./api.ts";
import { escapeHtml } from "./html.ts";

export interface TelegramPlatformOptions {
  apiRoot?: string;
  /** Where links to bots start. `https://t.me`, or the simulator's `linkRoot`. */
  linkRoot?: string;
  now?: () => Date;
  timeoutMs?: number;
}

/** `chat_member` has to be asked for by name: Telegram leaves it out by default. */
export const MEMBER_BOT_UPDATES = [
  "message",
  "callback_query",
  "pre_checkout_query",
  "subscription",
  "my_chat_member",
  "chat_member",
  "chat_join_request",
] as const satisfies readonly (keyof Update)[];

export const MANAGER_BOT_UPDATES = [
  "message",
  "managed_bot",
  "my_chat_member",
] as const satisfies readonly (keyof Update)[];

export interface TelegramChat {
  id: string;
  type: "private" | "group" | "supergroup" | "channel";
  title: string;
  username: string | null;
}

/** How long after a delivery failure we still call it a problem. Telegram never clears the last error. */
const RECENT_WEBHOOK_ERROR_MS = 15 * MINUTE;

export class TelegramPlatform implements CommunityPlatform {
  readonly id = "telegram" as const;
  /** Telegram has no call that lists a group's members. People are looked up one by one. */
  readonly canListMembers = false;
  readonly #calls: TelegramCaller;
  readonly #linkRoot: string;
  readonly #now: () => Date;

  constructor(opts: TelegramPlatformOptions = {}) {
    this.#calls = new TelegramCaller(opts);
    this.#linkRoot = (opts.linkRoot ?? TELEGRAM_LINK_ROOT).replace(/\/+$/, "");
    this.#now = opts.now ?? (() => new Date());
  }

  /** Runs Bot API calls for one bot. Failures come back as TemporaryError or PermanentError. */
  run<T>(token: string | undefined, work: (api: Api) => Promise<T>): Promise<T> {
    return this.#calls.run(token, work);
  }

  /* ------------------------------------------------------- CommunityPlatform */

  /** A bot cannot add anybody. The member taps the join-request link and the bot approves them. */
  async admit(community: CommunityRef, identity: IdentityRef): Promise<AdmitResult> {
    const chatId = supergroupId(community);
    const userId = toId(identity.externalUserId, "user_not_found");
    const member = await this.#lookUp(community, chatId, userId);
    if (member && isInside(member)) return { status: "already_in" };
    if (!community.inviteLink)
      throw new PermanentError(
        "invite_link_missing",
        "The group has no join link yet. Check that the bot is an admin of the group.",
      );
    // Somebody we removed is not banned, but an admin may have banned them by hand.
    if (member?.status === "kicked")
      await this.run(community.botToken, (api) =>
        api.unbanChatMember(chatId, userId, { only_if_banned: true }),
      );
    return { status: "action_needed", by: "member", joinUrl: community.inviteLink };
  }

  /**
   * Uses unbanChatMember without `only_if_banned`. Telegram guarantees that afterwards the person is
   * not in the chat but can join again. banChatMember would keep them out when they pay again.
   */
  async remove(community: CommunityRef, identity: IdentityRef): Promise<RemoveResult> {
    const chatId = supergroupId(community);
    const userId = toId(identity.externalUserId, "user_not_found");
    const member = await this.#lookUp(community, chatId, userId);
    if (!member || !isInside(member)) return { status: "already_out" };
    if (isAdmin(member))
      throw new PermanentError(
        "protected_member",
        "This person is an owner or admin of the group, so the bot is not able to remove them.",
      );
    await this.run(community.botToken, (api) => api.unbanChatMember(chatId, userId));
    const after = await this.#lookUp(community, chatId, userId);
    if (after && isInside(after)) throw new TemporaryError("Telegram still shows this person in the group.");
    return { status: "removed" };
  }

  async getPresence(community: CommunityRef, externalUserId: string): Promise<Presence> {
    const member = await this.#lookUp(
      community,
      toId(community.externalId, "chat_not_found"),
      toId(externalUserId, "user_not_found"),
    );
    return member && isInside(member) ? "in" : "out";
  }

  /**
   * Only the owner and admins, all marked `isProtected`. Telegram offers no full member list, so
   * nobody may be treated as outside because they are missing here.
   */
  async *listMembers(community: CommunityRef): AsyncIterable<ActualMember> {
    const chatId = toId(community.externalId, "chat_not_found");
    const admins = await this.run(community.botToken, (api) => api.getChatAdministrators(chatId));
    for (const { user } of admins)
      yield {
        externalUserId: String(user.id),
        isBot: user.is_bot,
        isProtected: true,
        displayName: displayName(user),
      };
  }

  countMembers(community: CommunityRef): Promise<number | null> {
    const chatId = toId(community.externalId, "chat_not_found");
    return this.run(community.botToken, (api) => api.getChatMemberCount(chatId));
  }

  /** Pass `expectedWebhookUrl` to also check that this bot's updates reach us. */
  async checkHealth(
    community: CommunityRef,
    opts: { expectedWebhookUrl?: string } = {},
  ): Promise<HealthReport> {
    const report: HealthReport = { ok: true, problems: [] };
    const add = (code: string, message: string, fix: string, warning = false) => {
      report.problems.push({ code, message, fix });
      if (!warning) report.ok = false;
    };
    const token = community.botToken;
    const chatId = toId(community.externalId, "chat_not_found");
    try {
      const chat = await this.run(token, (api) => api.getChat(chatId));
      report.name = chat.title;
      if (chat.type === "group")
        add(
          "needs_supergroup",
          "This is a basic Telegram group, so the bot cannot remove people properly.",
          "Open the group settings and set chat history for new members to visible. Telegram then upgrades the group.",
        );
      if ("username" in chat && chat.username)
        add(
          "chat_is_public",
          `Anyone can join through the public name @${chat.username} without paying.`,
          "Open the group settings and make the group private.",
          true,
        );
      const me = await this.run(token, (api) => api.getChatMember(chatId, botIdOf(token)));
      if (me.status !== "administrator")
        add(
          "bot_not_admin",
          "The bot is not an admin of the group.",
          'Make the bot an admin with "Invite users" and "Ban users" turned on.',
        );
      else {
        if (!me.can_invite_users)
          add(
            "cannot_invite",
            "The bot is not allowed to let people in.",
            'Open the bot\'s admin rights in the group and turn on "Invite users".',
          );
        if (!me.can_restrict_members)
          add(
            "cannot_remove",
            "The bot is not allowed to remove people.",
            'Open the bot\'s admin rights in the group and turn on "Ban users".',
          );
      }
      report.memberCount = await this.run(token, (api) => api.getChatMemberCount(chatId));
    } catch (err) {
      if (!(err instanceof TelegramRefusal)) throw err;
      add(err.code, err.userMessage, "Add the bot to the group again as an admin.");
      if (err.code === "bot_token_invalid") return report;
    }
    if (opts.expectedWebhookUrl) await this.#checkWebhook(token, opts.expectedWebhookUrl, add);
    return report;
  }

  async #checkWebhook(
    token: string | undefined,
    expected: string,
    add: (code: string, message: string, fix: string) => void,
  ): Promise<void> {
    const info = await this.run(token, (api) => api.getWebhookInfo());
    const reconnect = "Choose Repair in the dashboard to connect the bot again.";
    if (info.url !== expected) {
      add("webhook_wrong", "Telegram is not sending this bot's messages to us.", reconnect);
      return;
    }
    if (info.allowed_updates && MEMBER_BOT_UPDATES.some((u) => !info.allowed_updates?.includes(u)))
      add("webhook_incomplete", "Telegram is not telling us about everyone who joins or leaves.", reconnect);
    const lastError = (info.last_error_date ?? 0) * 1000;
    if (this.#now().getTime() - lastError < RECENT_WEBHOOK_ERROR_MS)
      add(
        "webhook_failing",
        "Telegram recently had trouble delivering this bot's messages to us.",
        "This usually clears by itself. If it is still here in an hour, contact support.",
      );
  }

  async sendMessage(
    community: CommunityRef,
    identity: IdentityRef,
    message: OutgoingMessage,
  ): Promise<boolean> {
    return this.sendHtml(community.botToken, identity.externalUserId, escapeHtml(message.text), {
      inline_keyboard: (message.buttons ?? []).map((b) => [{ text: b.label, url: b.url }]),
    });
  }

  /* ---------------------------------------------------------- Telegram only */

  /** Returns false when this person has not started the bot, or blocked it. */
  async sendHtml(
    token: string | undefined,
    userId: string,
    html: string,
    replyMarkup?: InlineKeyboardMarkup | ReplyMarkup,
  ): Promise<boolean> {
    const empty = replyMarkup && "inline_keyboard" in replyMarkup && replyMarkup.inline_keyboard.length === 0;
    try {
      await this.run(token, (api) =>
        api.sendMessage(toId(userId, "user_not_found"), html, {
          parse_mode: "HTML",
          link_preview_options: { is_disabled: true },
          ...(replyMarkup && !empty ? { reply_markup: replyMarkup } : {}),
        }),
      );
      return true;
    } catch (err) {
      // For a private chat "chat not found" means the person never opened the bot.
      if (err instanceof TelegramRefusal && (err.status === 403 || err.code === "chat_not_found"))
        return false;
      if (err instanceof TelegramRefusal && err.code === "cannot_message") return false;
      throw err;
    }
  }

  /** The link every member gets. Tapping it only sends a request, so forwarding it gains nothing. */
  async createJoinRequestLink(community: CommunityRef, name: string): Promise<string> {
    const chatId = supergroupId(community);
    const link = await this.run(community.botToken, (api) =>
      api.createChatInviteLink(chatId, { name: [...name].slice(0, 32).join(""), creates_join_request: true }),
    );
    return link.invite_link;
  }

  async revokeInviteLink(community: CommunityRef, inviteLink: string): Promise<void> {
    const chatId = toId(community.externalId, "chat_not_found");
    try {
      await this.run(community.botToken, (api) => api.revokeChatInviteLink(chatId, inviteLink));
    } catch (err) {
      if (!refusedWith(err, /INVITE_HASH_EXPIRED|INVITE_REVOKED_MISSING|CHAT_NOT_MODIFIED/i)) throw err;
    }
  }

  async approveJoinRequest(community: CommunityRef, externalUserId: string): Promise<void> {
    const chatId = toId(community.externalId, "chat_not_found");
    await this.#answerRequest(community.botToken, (api) =>
      api.approveChatJoinRequest(chatId, toId(externalUserId, "user_not_found")),
    );
  }

  async declineJoinRequest(community: CommunityRef, externalUserId: string): Promise<void> {
    const chatId = toId(community.externalId, "chat_not_found");
    await this.#answerRequest(community.botToken, (api) =>
      api.declineChatJoinRequest(chatId, toId(externalUserId, "user_not_found")),
    );
  }

  /** Somebody already answered this request, or the person is already inside. Both are fine. */
  async #answerRequest(token: string | undefined, work: (api: Api) => Promise<true>): Promise<void> {
    try {
      await this.run(token, work);
    } catch (err) {
      if (!refusedWith(err, /USER_ALREADY_PARTICIPANT|HIDE_REQUESTER_MISSING/i)) throw err;
    }
  }

  async getChat(token: string, chatId: string): Promise<TelegramChat> {
    const chat = await this.run(token, (api) => api.getChat(toId(chatId, "chat_not_found")));
    return {
      id: String(chat.id),
      type: chat.type,
      title: chat.title ?? displayName(chat),
      username: ("username" in chat && chat.username) || null,
    };
  }

  /** `canManageBots` must be true for our main bot. It is switched on in the BotFather mini app. */
  async getMe(
    token: string,
  ): Promise<{ id: string; username: string; name: string; canManageBots: boolean }> {
    const me = await this.run(token, (api) => api.getMe());
    return {
      id: String(me.id),
      username: me.username ?? "",
      name: me.first_name,
      canManageBots: "can_manage_bots" in me && me.can_manage_bots === true,
    };
  }

  getManagedBotToken(managerToken: string, telegramBotId: string): Promise<string> {
    return this.run(managerToken, (api) => api.getManagedBotToken(toId(telegramBotId, "user_not_found")));
  }

  /** Revokes the current token at once. Telegram then also sends a `managed_bot` update. */
  replaceManagedBotToken(managerToken: string, telegramBotId: string): Promise<string> {
    return this.run(managerToken, (api) => api.replaceManagedBotToken(toId(telegramBotId, "user_not_found")));
  }

  async setWebhook(input: {
    token: string;
    url: string;
    secretToken: string;
    /** Defaults to what a creator bot needs. Use MANAGER_BOT_UPDATES for our main bot. */
    allowedUpdates?: readonly (typeof MEMBER_BOT_UPDATES | typeof MANAGER_BOT_UPDATES)[number][];
  }): Promise<void> {
    await this.run(input.token, (api) =>
      api.setWebhook(input.url, {
        secret_token: input.secretToken,
        allowed_updates: [...(input.allowedUpdates ?? MEMBER_BOT_UPDATES)],
      }),
    );
  }

  async deleteWebhook(token: string): Promise<void> {
    await this.run(token, (api) => api.deleteWebhook());
  }

  /** Shown only in private chats, which is the only place the bots answer commands. */
  async setCommands(token: string, commands: readonly BotCommand[]): Promise<void> {
    await this.run(token, (api) =>
      api.setMyCommands([...commands], { scope: { type: "all_private_chats" } }),
    );
  }

  /** Opens a chat with the bot. `start` may hold A-Z, a-z, 0-9, _ and -, up to 64 characters. */
  botLink(username: string, start?: string): string {
    const base = `${this.#linkRoot}/${username}`;
    if (!start) return base;
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(start))
      throw new PermanentError("bad_start_value", "This link cannot be opened in Telegram.");
    return `${base}?start=${start}`;
  }

  /** Asks the creator to pick a group and adds the bot there as an admin with just these two rights. */
  addToGroupLink(username: string): string {
    return `${this.#linkRoot}/${username}?startgroup&admin=invite_users+restrict_members`;
  }

  addToChannelLink(username: string): string {
    return `${this.#linkRoot}/${username}?startchannel&admin=invite_users+restrict_members`;
  }

  /** Null when Telegram does not know this person, which means they are not inside. */
  async #lookUp(community: CommunityRef, chatId: number, userId: number): Promise<ChatMember | null> {
    try {
      return await this.run(community.botToken, (api) => api.getChatMember(chatId, userId));
    } catch (err) {
      if (err instanceof TelegramRefusal && err.code === "user_not_found") return null;
      throw err;
    }
  }
}

export type ReplyMarkup = NonNullable<NonNullable<Parameters<Api["sendMessage"]>[2]>["reply_markup"]>;

/** True when the header Telegram sent matches the secret given to setWebhook. Constant time. */
export function isTelegramSecret(headers: Headers, expected: string): boolean {
  const given = Buffer.from(headers.get("x-telegram-bot-api-secret-token") ?? "");
  const wanted = Buffer.from(expected);
  return wanted.length > 0 && given.length === wanted.length && timingSafeEqual(given, wanted);
}

/** Checks the outer shape only. Telegram's messages are trusted once the secret matched. */
export function parseUpdate(raw: unknown): Update {
  if (typeof raw === "object" && raw !== null && "update_id" in raw && typeof raw.update_id === "number")
    return raw as Update;
  throw new PermanentError("not_an_update", "This is not a Telegram update.");
}

export function isInside(member: ChatMember): boolean {
  switch (member.status) {
    case "creator":
    case "administrator":
    case "member":
      return true;
    case "restricted":
      return member.is_member;
    case "left":
    case "kicked":
      return false;
  }
}

export function isAdmin(member: ChatMember): boolean {
  return member.status === "creator" || member.status === "administrator";
}

export function displayName(
  user: Pick<User, "first_name" | "last_name"> | { first_name?: string; last_name?: string },
): string {
  return [user.first_name, user.last_name].filter(Boolean).join(" ").trim() || "Telegram user";
}

/** The number before the colon of a bot token is the bot's own user id. */
export function botIdOf(token: string | undefined): number {
  return toId((token ?? "").split(":")[0] ?? "", "bot_token_invalid");
}

function refusedWith(err: unknown, pattern: RegExp): boolean {
  return err instanceof TelegramRefusal && pattern.test(err.description);
}

function toId(value: string, code: string): number {
  const id = Number(value);
  if (/^-?\d+$/.test(value) && Number.isSafeInteger(id) && id !== 0) return id;
  throw new PermanentError(
    code,
    code === "chat_not_found"
      ? "No Telegram group is connected yet."
      : "This is not a valid Telegram account.",
  );
}

/** Supergroup and channel ids start with -100. A shorter negative id is a basic group. */
export function isBasicGroupId(chatId: string): boolean {
  return /^-\d+$/.test(chatId) && !/^-100\d{8,}$/.test(chatId);
}

function supergroupId(community: CommunityRef): number {
  if (isBasicGroupId(community.externalId))
    throw new PermanentError(
      "needs_supergroup",
      "This is a basic Telegram group, and bots cannot remove people from it properly. In the group settings, set chat history for new members to visible. Telegram then upgrades the group.",
    );
  return toId(community.externalId, "chat_not_found");
}
