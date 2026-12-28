import { randomBytes } from "node:crypto";
import {
  BotApiFailure,
  badRequest,
  type ChatType,
  type SimBot,
  type SimButton,
  type SimChat,
  type SimDialog,
  type SimInvite,
  type SimInvoice,
  type SimMember,
  type SimMessage,
  type SimSubscription,
  type SimUpdate,
  type SimUser,
} from "./telegram-types.ts";

/** Telegram sends these only when a bot asks for them by name. */
const NOT_BY_DEFAULT = new Set(["chat_member", "message_reaction", "message_reaction_count"]);
const MAX_DELIVERY_TRIES = 8;

export interface CoreOptions {
  now: () => Date;
  /** First wait before a failed delivery is tried again. Doubles each time. */
  retryDelayMs: number;
  preCheckoutTimeoutMs: number;
}

export interface CheckoutOutcome {
  status: "paid" | "refused" | "failed" | "timeout";
  /** Text the bot gave when it refused, or what the person sees. */
  message?: string;
  chargeId?: string;
}

/** Telegram's side of the world: people, bots, groups, Stars and the delivery of updates. */
export class TelegramCore {
  readonly users = new Map<number, SimUser>();
  readonly bots = new Map<number, SimBot>();
  readonly chats = new Map<number, SimChat>();
  /** Old id to new id of groups that were upgraded. */
  readonly migrated = new Map<number, number>();
  readonly dialogs = new Map<string, SimDialog>();
  readonly invoices = new Map<string, SimInvoice>();
  readonly subscriptions: SimSubscription[] = [];
  readonly callbackQueries = new Set<string>();
  readonly checkouts = new Map<string, (answer: { ok: boolean; message?: string }) => void>();

  /** Address that stands in for https://t.me. Set once the server is listening. */
  linkRoot = "https://t.me";
  down = false;
  rateLimit: { retryAfter: number; remaining: number } | null = null;
  dropNext = 0;

  readonly #opts: CoreOptions;
  readonly #pumps = new Map<number, Promise<void>>();
  /** Time only moves forward, and never lags behind `advance`. */
  #floor = 0;
  /** The moment being acted out while `advance` works through the renewals. */
  #acting: number | null = null;
  #closed = false;
  #lastId = 100_000;
  #lastMessageId = 0;

  constructor(opts: CoreOptions) {
    this.#opts = opts;
  }

  /* --------------------------------------------------------------- basics */

  nowMs(): number {
    return this.#acting ?? Math.max(this.#opts.now().getTime(), this.#floor);
  }

  unix(): number {
    return Math.floor(this.nowMs() / 1000);
  }

  newId(): number {
    this.#lastId += 1;
    return this.#lastId;
  }

  user(id: number): SimUser {
    const user = this.users.get(id);
    if (!user) throw badRequest("user not found");
    return user;
  }

  /** By number, numeric text or username, with or without the @. */
  findBot(ref: number | string): SimBot {
    const name = String(ref).replace(/^@/, "").toLowerCase();
    for (const bot of this.bots.values())
      if (String(bot.id) === name || bot.username.toLowerCase() === name) return bot;
    throw badRequest("bot not found");
  }

  chat(id: number): SimChat {
    const chat = this.chats.get(id);
    if (chat) return chat;
    const newId = this.migrated.get(id);
    if (newId !== undefined)
      throw new BotApiFailure(400, "Bad Request: group chat was upgraded to a supergroup chat", {
        migrate_to_chat_id: newId,
      });
    throw badRequest("chat not found");
  }

  userJson(user: SimUser): Record<string, unknown> {
    return {
      id: user.id,
      is_bot: false,
      first_name: user.firstName,
      ...(user.lastName ? { last_name: user.lastName } : {}),
      ...(user.username ? { username: user.username } : {}),
      language_code: "en",
    };
  }

  botJson(bot: SimBot): Record<string, unknown> {
    return { id: bot.id, is_bot: true, first_name: bot.name, username: bot.username };
  }

  /** A person or a bot. */
  accountJson(id: number): Record<string, unknown> {
    const bot = this.bots.get(id);
    return bot ? this.botJson(bot) : this.userJson(this.user(id));
  }

  accountName(id: number): string {
    const bot = this.bots.get(id);
    if (bot) return bot.name;
    const user = this.user(id);
    return [user.firstName, user.lastName].filter(Boolean).join(" ");
  }

  chatJson(chat: SimChat): Record<string, unknown> {
    return {
      id: chat.id,
      type: chat.type,
      title: chat.title,
      ...(chat.username ? { username: chat.username } : {}),
    };
  }

  privateChatJson(user: SimUser): Record<string, unknown> {
    return {
      id: user.id,
      type: "private",
      first_name: user.firstName,
      ...(user.username ? { username: user.username } : {}),
    };
  }

  memberJson(chat: SimChat, id: number): Record<string, unknown> {
    const member = chat.members.get(id) ?? { status: "left" as const };
    const user = this.accountJson(id);
    const { status } = member;
    if (status === "creator") return { status, user, is_anonymous: false };
    if (status === "administrator")
      return {
        status,
        user,
        can_be_edited: false,
        is_anonymous: false,
        can_manage_chat: true,
        can_delete_messages: false,
        can_manage_video_chats: false,
        can_restrict_members: member.canRestrictMembers ?? false,
        can_promote_members: false,
        can_change_info: false,
        can_invite_users: member.canInviteUsers ?? false,
        can_post_stories: false,
        can_edit_stories: false,
        can_delete_stories: false,
      };
    if (status === "restricted")
      return { status, user, is_member: member.isMember ?? true, can_send_messages: false, until_date: 0 };
    if (status === "kicked") return { status, user, until_date: 0 };
    return { status, user };
  }

  inviteJson(invite: SimInvite): Record<string, unknown> {
    return {
      invite_link: invite.link,
      creator: this.accountJson(invite.botId),
      creates_join_request: invite.createsJoinRequest,
      is_primary: false,
      is_revoked: invite.revoked,
      ...(invite.name ? { name: invite.name } : {}),
    };
  }

  isInside(chat: SimChat, id: number): boolean {
    const member = chat.members.get(id);
    if (!member) return false;
    if (member.status === "restricted") return member.isMember ?? true;
    return member.status !== "left" && member.status !== "kicked";
  }

  countInside(chat: SimChat): number {
    return [...chat.members.keys()].filter((id) => this.isInside(chat, id)).length;
  }

  /* --------------------------------------------------------------- updates */

  /** Queues an update if this bot asked for its type, and starts delivering. */
  push(bot: SimBot, type: string, body: Record<string, unknown>): void {
    const wanted = bot.allowedUpdates ? bot.allowedUpdates.includes(type) : !NOT_BY_DEFAULT.has(type);
    if (!wanted) return;
    const update: SimUpdate = { update_id: bot.nextUpdateId, [type]: body };
    bot.nextUpdateId += 1;
    if (this.dropNext > 0) {
      this.dropNext -= 1;
      return;
    }
    bot.queue.push(update);
    this.pump(bot);
  }

  /** Delivers one bot's queue in order. Does nothing if it is already running. */
  pump(bot: SimBot): void {
    if (this.#pumps.has(bot.id) || !bot.webhook || this.down || this.#closed) return;
    const run = this.#deliver(bot).finally(() => {
      this.#pumps.delete(bot.id);
      if (bot.queue.length > 0) this.pump(bot);
    });
    this.#pumps.set(bot.id, run);
  }

  async #deliver(bot: SimBot): Promise<void> {
    let tries = 0;
    while (bot.queue.length > 0 && bot.webhook && !this.down && !this.#closed) {
      const [update] = bot.queue;
      const { webhook } = bot;
      let problem: string | null = null;
      try {
        const res = await fetch(webhook.url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(webhook.secret ? { "x-telegram-bot-api-secret-token": webhook.secret } : {}),
          },
          body: JSON.stringify(update),
          signal: AbortSignal.timeout(30_000),
        });
        await res.arrayBuffer();
        if (!res.ok) problem = `Wrong response from the webhook: ${res.status} ${res.statusText}`;
      } catch {
        problem = "Connection refused";
      }
      if (!problem) {
        if (bot.queue[0] === update) bot.queue.shift();
        tries = 0;
        continue;
      }
      webhook.lastError = { date: this.unix(), message: problem };
      tries += 1;
      if (tries >= MAX_DELIVERY_TRIES) {
        bot.queue.shift();
        tries = 0;
        continue;
      }
      await new Promise((resolve) => setTimeout(resolve, this.#opts.retryDelayMs * 2 ** (tries - 1)));
    }
  }

  /** Resolves when every update was delivered or given up on. */
  async settled(): Promise<void> {
    while (this.#pumps.size > 0) await Promise.all(this.#pumps.values());
  }

  async close(): Promise<void> {
    this.#closed = true;
    await this.settled();
  }

  setDown(down: boolean): void {
    this.down = down;
    if (!down) for (const bot of this.bots.values()) this.pump(bot);
  }

  /* --------------------------------------------------------- private chats */

  dialog(botId: number, userId: number): SimDialog {
    const key = `${botId}:${userId}`;
    let dialog = this.dialogs.get(key);
    if (!dialog) {
      dialog = { botId, userId, messages: [], keyboard: [] };
      this.dialogs.set(key, dialog);
    }
    return dialog;
  }

  addMessage(list: SimMessage[], message: Omit<SimMessage, "id" | "date">): SimMessage {
    this.#lastMessageId += 1;
    const added = { id: this.#lastMessageId, date: this.unix(), ...message };
    list.push(added);
    return added;
  }

  /** A message from a person to a bot. `extra` holds fields such as `successful_payment`. */
  privateMessage(bot: SimBot, user: SimUser, html: string, extra: Record<string, unknown>): void {
    const service = !("text" in extra);
    const message = this.addMessage(this.dialog(bot.id, user.id).messages, {
      from: service ? "service" : "user",
      senderName: user.firstName,
      html,
    });
    this.push(bot, "message", {
      message_id: message.id,
      from: this.userJson(user),
      chat: this.privateChatJson(user),
      date: message.date,
      ...extra,
    });
  }

  sendText(userId: number, botRef: number | string, text: string): void {
    const user = this.user(userId);
    const bot = this.findBot(botRef);
    if (user.blocked.has(bot.id)) this.setBlocked(userId, bot.id, false);
    user.started.add(bot.id);
    const command = /^\/[a-z_]+/i.exec(text)?.[0];
    this.privateMessage(bot, user, escapeHtml(text), {
      text,
      ...(command ? { entities: [{ type: "bot_command", offset: 0, length: command.length }] } : {}),
    });
  }

  setBlocked(userId: number, botRef: number | string, blocked: boolean): void {
    const user = this.user(userId);
    const bot = this.findBot(botRef);
    if (user.blocked.has(bot.id) === blocked) return;
    if (blocked) user.blocked.add(bot.id);
    else user.blocked.delete(bot.id);
    const status = (kicked: boolean) => ({
      status: kicked ? "kicked" : "member",
      user: this.botJson(bot),
      ...(kicked ? { until_date: 0 } : {}),
    });
    this.push(bot, "my_chat_member", {
      chat: this.privateChatJson(user),
      from: this.userJson(user),
      date: this.unix(),
      old_chat_member: status(!blocked),
      new_chat_member: status(blocked),
    });
  }

  /**
   * Presses the newest button with this label or callback data. Buttons that open something return
   * what to open, because that part happens in the person's app.
   */
  tapButton(
    userId: number,
    botRef: number | string,
    label: string,
  ):
    | { kind: "callback" | "message" }
    | { kind: "url"; url: string }
    | { kind: "create_bot"; suggestedName: string; suggestedUsername: string } {
    const user = this.user(userId);
    const bot = this.findBot(botRef);
    const dialog = this.dialog(bot.id, userId);
    const matches = (b: SimButton) => b.text === label || b.callback_data === label;

    const key = dialog.keyboard.flat().find(matches);
    if (key?.request_managed_bot)
      return {
        kind: "create_bot",
        suggestedName: key.request_managed_bot.suggested_name ?? "",
        suggestedUsername: key.request_managed_bot.suggested_username ?? "",
      };
    if (key) {
      this.sendText(userId, bot.id, key.text);
      return { kind: "message" };
    }
    for (const message of [...dialog.messages].reverse()) {
      const button = message.inline?.flat().find(matches);
      if (!button) continue;
      if (button.url) return { kind: "url", url: button.url };
      const id = randomBytes(8).toString("hex");
      this.callbackQueries.add(id);
      this.push(bot, "callback_query", {
        id,
        from: this.userJson(user),
        chat_instance: `${bot.id}${user.id}`,
        data: button.callback_data ?? "",
        message: {
          message_id: message.id,
          from: this.botJson(bot),
          chat: this.privateChatJson(user),
          date: message.date,
          text: message.html,
        },
      });
      return { kind: "callback" };
    }
    throw badRequest(`there is no button "${label}" in this chat`);
  }

  /* ----------------------------------------------------------------- groups */

  createChat(ownerId: number, title: string, type: ChatType, username?: string): SimChat {
    this.user(ownerId);
    const n = this.newId();
    const chat: SimChat = {
      id: type === "group" ? -(4_000_000 + n) : -(1_002_000_000_000 + n),
      type,
      title,
      ...(username ? { username } : {}),
      members: new Map([[ownerId, { status: "creator" }]]),
      invites: [],
      pending: new Map(),
      messages: [],
    };
    this.chats.set(chat.id, chat);
    return chat;
  }

  /** Changes somebody's place in a chat and tells the bots that may know. */
  setMember(
    chat: SimChat,
    id: number,
    next: SimMember,
    actorId: number,
    extra: { invite?: SimInvite } = {},
  ): void {
    const before = this.memberJson(chat, id);
    const wasInside = this.isInside(chat, id);
    chat.members.set(id, next);
    const inside = this.isInside(chat, id);
    const change = {
      chat: this.chatJson(chat),
      from: this.accountJson(actorId),
      date: this.unix(),
      old_chat_member: before,
      new_chat_member: this.memberJson(chat, id),
      ...(extra.invite ? { invite_link: this.inviteJson(extra.invite) } : {}),
    };
    const self = this.bots.get(id);
    if (self) this.push(self, "my_chat_member", change);
    for (const bot of this.adminBots(chat)) if (bot.id !== id) this.push(bot, "chat_member", change);
    if (wasInside === inside || chat.type === "channel") return;

    const byOther = actorId !== id;
    this.groupService(
      chat,
      actorId,
      inside
        ? byOther
          ? `${this.accountName(actorId)} added ${this.accountName(id)}`
          : `${this.accountName(id)} joined the group`
        : byOther
          ? `${this.accountName(actorId)} removed ${this.accountName(id)}`
          : `${this.accountName(id)} left the group`,
      inside ? { new_chat_members: [this.accountJson(id)] } : { left_chat_member: this.accountJson(id) },
    );
  }

  /** A line in the group such as "Ada joined". Admin bots receive it as a message too. */
  groupService(chat: SimChat, fromId: number, text: string, extra: Record<string, unknown>): void {
    const message = this.addMessage(chat.messages, {
      from: "service",
      senderName: "",
      html: escapeHtml(text),
    });
    this.#groupUpdate(chat, message, fromId, extra);
  }

  sendGroupText(userId: number, chatId: number, text: string): void {
    const chat = this.chat(chatId);
    if (!this.isInside(chat, userId)) throw badRequest("this person is not in the group");
    const message = this.addMessage(chat.messages, {
      from: "user",
      senderName: this.accountName(userId),
      html: escapeHtml(text),
    });
    this.#groupUpdate(chat, message, userId, { text });
  }

  #groupUpdate(chat: SimChat, message: SimMessage, fromId: number, extra: Record<string, unknown>): void {
    for (const bot of this.adminBots(chat))
      if (bot.id !== fromId)
        this.push(bot, "message", {
          message_id: message.id,
          from: this.accountJson(fromId),
          chat: this.chatJson(chat),
          date: message.date,
          ...extra,
        });
  }

  adminBots(chat: SimChat): SimBot[] {
    return [...this.bots.values()].filter((b) => chat.members.get(b.id)?.status === "administrator");
  }

  /** Basic groups become supergroups with a new id. The old id only answers with the new one. */
  upgradeGroup(chatId: number): SimChat {
    const old = this.chat(chatId);
    if (old.type !== "group") return old;
    const next: SimChat = {
      ...old,
      id: -(1_002_000_000_000 + this.newId()),
      type: "supergroup",
      members: new Map(old.members),
      invites: [],
      pending: new Map(),
      messages: [...old.messages],
    };
    const ownerId = [...old.members].find(([, m]) => m.status === "creator")?.[0] ?? 0;
    this.groupService(old, ownerId, "The group was upgraded", { migrate_to_chat_id: next.id });
    this.chats.delete(old.id);
    this.migrated.set(old.id, next.id);
    this.chats.set(next.id, next);
    this.groupService(next, ownerId, "The group was upgraded", { migrate_from_chat_id: old.id });
    return next;
  }

  /** What happens when a person taps a join link and confirms. */
  tapJoinLink(userId: number, link: string): { status: "requested" | "joined" | "already_in" | "invalid" } {
    const user = this.user(userId);
    const token = link.split("/").at(-1);
    for (const chat of this.chats.values()) {
      const invite = chat.invites.find((i) => i.link.split("/").at(-1) === token);
      if (!invite) continue;
      if (this.isInside(chat, userId)) return { status: "already_in" };
      if (invite.revoked || chat.members.get(userId)?.status === "kicked") return { status: "invalid" };
      if (!invite.createsJoinRequest) {
        this.setMember(chat, userId, { status: "member" }, userId, { invite });
        return { status: "joined" };
      }
      if (chat.pending.has(userId)) return { status: "requested" };
      chat.pending.set(userId, invite);
      for (const bot of this.adminBots(chat))
        if (chat.members.get(bot.id)?.canInviteUsers)
          this.push(bot, "chat_join_request", {
            chat: this.chatJson(chat),
            from: this.userJson(user),
            user_chat_id: user.id,
            date: this.unix(),
            invite_link: this.inviteJson(invite),
          });
      return { status: "requested" };
    }
    return { status: "invalid" };
  }

  /** The bot may write to people who opened it, and to people waiting to join a group it looks after. */
  mayWrite(bot: SimBot, user: SimUser): boolean {
    if (user.started.has(bot.id)) return true;
    return [...this.chats.values()].some(
      (c) => c.pending.has(user.id) && c.members.get(bot.id)?.canInviteUsers,
    );
  }

  /* ------------------------------------------------------------------ Stars */

  findInvoice(link: string): SimInvoice {
    const slug = decodeURIComponent(link.split("/").at(-1) ?? "");
    const invoice = this.invoices.get(slug);
    if (!invoice) throw badRequest("invoice not found");
    return invoice;
  }

  async payInvoice(userId: number, link: string, outcome: "success" | "fail"): Promise<CheckoutOutcome> {
    const user = this.user(userId);
    const invoice = this.findInvoice(link);
    const bot = this.findBot(invoice.botId);
    const queryId = randomBytes(8).toString("hex");
    let timer: NodeJS.Timeout | undefined;
    const answer = await new Promise<{ ok: boolean; message?: string } | null>((resolve) => {
      timer = setTimeout(resolve, this.#opts.preCheckoutTimeoutMs, null);
      this.checkouts.set(queryId, resolve);
      this.push(bot, "pre_checkout_query", {
        id: queryId,
        from: this.userJson(user),
        currency: "XTR",
        total_amount: invoice.amount,
        invoice_payload: invoice.payload,
      });
    });
    clearTimeout(timer);
    this.checkouts.delete(queryId);
    if (!answer) return { status: "timeout", message: "The bot did not answer in time." };
    if (!answer.ok) return { status: "refused", message: answer.message };
    if (outcome === "fail") return { status: "failed", message: "You do not have enough Stars." };

    const chargeId = `sim_${randomBytes(12).toString("base64url")}`;
    const period = invoice.subscriptionPeriod;
    let subscription: SimSubscription | undefined;
    if (period) {
      subscription = {
        id: chargeId,
        botId: bot.id,
        userId,
        payload: invoice.payload,
        title: invoice.title,
        amount: invoice.amount,
        period,
        expiresAt: this.unix() + period,
        canceled: false,
        botCanceled: false,
        failed: false,
        ended: false,
      };
      this.subscriptions.push(subscription);
    }
    this.#charge(bot, user, invoice, chargeId, subscription, true);
    return { status: "paid", chargeId };
  }

  #charge(
    bot: SimBot,
    user: SimUser,
    item: { payload: string; amount: number },
    chargeId: string,
    subscription: SimSubscription | undefined,
    first: boolean,
  ): void {
    bot.starBalance += item.amount;
    bot.transactions.push({
      id: chargeId,
      amount: item.amount,
      date: this.unix(),
      source: {
        type: "user",
        transaction_type: "invoice_payment",
        user: this.userJson(user),
        invoice_payload: item.payload,
        ...(subscription ? { subscription_period: subscription.period } : {}),
      },
    });
    this.privateMessage(bot, user, `You paid ${item.amount} Stars${first ? "" : " (renewal)"}`, {
      successful_payment: {
        currency: "XTR",
        total_amount: item.amount,
        invoice_payload: item.payload,
        telegram_payment_charge_id: chargeId,
        provider_payment_charge_id: "",
        ...(subscription
          ? {
              subscription_expiration_date: subscription.expiresAt,
              is_recurring: true,
              ...(first ? { is_first_recurring: true } : {}),
            }
          : {}),
      },
    });
  }

  refund(bot: SimBot, userId: number, chargeId: string): void {
    const user = this.user(userId);
    const paid = bot.transactions.find((t) => t.id === chargeId && t.source);
    const payer = paid?.source?.user as { id?: number } | undefined;
    if (!paid || payer?.id !== userId) throw badRequest("CHARGE_ID_INVALID");
    if (bot.transactions.some((t) => t.id === chargeId && t.receiver))
      throw badRequest("CHARGE_ALREADY_REFUNDED");
    bot.starBalance -= paid.amount;
    bot.transactions.push({ id: chargeId, amount: paid.amount, date: this.unix(), receiver: paid.source });
    this.privateMessage(bot, user, `${paid.amount} Stars were refunded`, {
      refunded_payment: {
        currency: "XTR",
        total_amount: paid.amount,
        invoice_payload: String(paid.source?.invoice_payload ?? ""),
        telegram_payment_charge_id: chargeId,
      },
    });
  }

  /** The person turns renewal off or on in Telegram's own settings. */
  changeSubscription(subscription: SimSubscription, canceled: boolean): void {
    if (subscription.ended) throw badRequest("this subscription has ended");
    if (!canceled && subscription.botCanceled)
      throw badRequest("the bot turned this subscription off, so only the bot can allow it again");
    if (subscription.canceled === canceled) return;
    subscription.canceled = canceled;
    this.#subscriptionUpdate(subscription, canceled ? "canceled" : "active");
  }

  #subscriptionUpdate(subscription: SimSubscription, state: "canceled" | "active" | "failed"): void {
    this.push(this.findBot(subscription.botId), "subscription", {
      user: this.userJson(this.user(subscription.userId)),
      invoice_payload: subscription.payload,
      state,
    });
  }

  /** Moves time forward and carries out every renewal that falls due on the way, in order. */
  advance(toMs: number): { renewed: number; failed: number; ended: number } {
    const counts = { renewed: 0, failed: 0, ended: 0 };
    const target = Math.max(toMs, this.nowMs());
    // Renewals that failed before get another try now.
    const retried = new Set<SimSubscription>();
    for (;;) {
      const [due] = this.subscriptions
        .filter((s) => !s.ended && s.expiresAt * 1000 <= target && !retried.has(s))
        .sort((a, b) => a.expiresAt - b.expiresAt);
      if (!due) break;
      if (due.canceled) {
        due.ended = true;
        counts.ended += 1;
        continue;
      }
      const user = this.user(due.userId);
      // A late retry is paid now, not on the day it was first due.
      this.#acting = due.failed ? target : due.expiresAt * 1000;
      if (user.failRenewals) {
        if (!due.failed) {
          due.failed = true;
          counts.failed += 1;
          this.#subscriptionUpdate(due, "failed");
        }
        retried.add(due);
        continue;
      }
      due.failed = false;
      due.expiresAt = Math.max(due.expiresAt, this.unix()) + due.period;
      counts.renewed += 1;
      const chargeId = `sim_${randomBytes(12).toString("base64url")}`;
      this.#charge(this.findBot(due.botId), user, due, chargeId, due, false);
    }
    this.#acting = null;
    this.#floor = Math.max(this.#floor, target);
    return counts;
  }

  /* --------------------------------------------------------------- new bots */

  addBot(input: Pick<SimBot, "id" | "token" | "name" | "username"> & Partial<SimBot>): SimBot {
    const bot: SimBot = {
      canManageBots: false,
      webhook: null,
      allowedUpdates: null,
      queue: [],
      nextUpdateId: 500_000 + Math.floor(Math.random() * 100_000),
      commands: [],
      starBalance: 0,
      transactions: [],
      ...input,
    };
    this.bots.set(bot.id, bot);
    return bot;
  }

  /** The person confirmed the "create a bot" window that a manager bot opened. */
  createManagedBot(userId: number, managerRef: number | string, name: string, username: string): SimBot {
    const user = this.user(userId);
    const manager = this.findBot(managerRef);
    if (!manager.canManageBots) throw badRequest("this bot is not allowed to manage bots");
    if (!/^[A-Za-z][A-Za-z0-9_]{1,28}bot$/i.test(username) || username.length < 5)
      throw badRequest('the username must have 5 to 32 letters, digits or _ and end in "bot"');
    if ([...this.bots.values()].some((b) => b.username.toLowerCase() === username.toLowerCase()))
      throw badRequest("this username is already taken");
    const id = 7_000_000_000 + this.newId();
    const bot = this.addBot({
      id,
      token: newToken(id),
      name,
      username,
      managerBotId: manager.id,
      ownerId: userId,
    });
    this.privateMessage(manager, user, `You created @${escapeHtml(username)}`, {
      managed_bot_created: { bot: this.botJson(bot) },
    });
    this.dialog(manager.id, userId).keyboard = [];
    this.managedBotUpdate(bot);
    return bot;
  }

  replaceToken(bot: SimBot): string {
    bot.token = newToken(bot.id);
    this.managedBotUpdate(bot);
    return bot.token;
  }

  managedBotUpdate(bot: SimBot): void {
    const manager = bot.managerBotId === undefined ? undefined : this.bots.get(bot.managerBotId);
    if (manager && bot.ownerId !== undefined)
      this.push(manager, "managed_bot", {
        user: this.userJson(this.user(bot.ownerId)),
        bot: this.botJson(bot),
      });
  }
}

function newToken(botId: number): string {
  return `${botId}:SIM${randomBytes(24).toString("base64url")}`;
}

export function escapeHtml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}
