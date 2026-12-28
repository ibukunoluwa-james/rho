import type { CommunityRef } from "@rho/core";
import type {
  CallbackQuery,
  ChatJoinRequest,
  ChatMemberUpdated,
  InlineKeyboardButton,
  Message,
  PreCheckoutQuery,
  Update,
  User,
} from "grammy/types";
import { TelegramRefusal } from "./api.ts";
import type {
  BotCommunity,
  BotStatusReport,
  ChatConnection,
  MemberBotBackend,
  MemberProfile,
  MemberState,
  MemberStatus,
  PreCheckoutAnswer,
  TelegramPerson,
} from "./backend.ts";
import { COMMON_COUNTRIES, countryName, findCountry, isCountryCode } from "./countries.ts";
import { owner as ownerText, member as text } from "./messages.ts";
import { displayName, isAdmin, isBasicGroupId, isInside, type TelegramPlatform } from "./platform.ts";

export interface MemberBotContext {
  /** Token of the creator's bot this update came to. */
  token: string;
  /** Its username without the @. */
  username: string;
  telegram: TelegramPlatform;
  backend: MemberBotBackend;
}

type Buttons = InlineKeyboardButton[][];

/** Telegram cancels the payment after 10 seconds. We must have said no before that. */
const PRE_CHECKOUT_LIMIT_MS = 7_000;

/**
 * Handles one update of a creator's bot. Safe to run twice for the same update. Throws when the
 * update should be delivered again.
 *
 * `subscription` updates and refunds are not answered here: StarsProvider turns them into events and
 * the engine tells the member.
 */
export async function handleMemberUpdate(update: Update, ctx: MemberBotContext): Promise<void> {
  if (update.pre_checkout_query) return onPreCheckout(update.pre_checkout_query, ctx);
  if (update.chat_join_request) return onJoinRequest(update.chat_join_request, ctx);
  if (update.chat_member) return onChatMember(update.chat_member, ctx);
  if (update.my_chat_member) return onMyChatMember(update.my_chat_member, ctx);
  if (update.callback_query) return onButton(update.callback_query, update.update_id, ctx);
  if (update.message)
    return update.message.chat.type === "private"
      ? onPrivateMessage(update.message, update.update_id, ctx)
      : onGroupMessage(update.message, ctx);
}

/* ----------------------------------------------------------- private messages */

/** One person's conversation while one update is handled. */
class Chat {
  readonly ctx: MemberBotContext;
  readonly person: TelegramPerson;
  readonly updateId: number;
  state: MemberState;
  communities: BotCommunity[] = [];

  constructor(ctx: MemberBotContext, user: User, updateId: number, saved: MemberState | null) {
    this.ctx = ctx;
    this.person = personFrom(user);
    this.updateId = updateId;
    this.state = saved ?? { communityId: null, awaiting: null, skipped: [], lastUpdateId: -1 };
  }

  /** Saved last, after the replies were sent. Before that point a retry repeats the whole step. */
  async save(patch: Partial<MemberState> = {}): Promise<void> {
    this.state = { ...this.state, ...patch, lastUpdateId: this.updateId };
    await this.ctx.backend.setState(this.person.userId, this.state);
  }

  say(html: string, buttons: Buttons = []): Promise<boolean> {
    return this.ctx.telegram.sendHtml(this.ctx.token, this.person.userId, html, { inline_keyboard: buttons });
  }

  status(c: BotCommunity): Promise<MemberStatus> {
    return this.ctx.backend.getStatus(c.id, this.person.userId);
  }

  current(): BotCommunity | null {
    if (this.communities.length === 1) return this.communities[0] ?? null;
    return this.communities.find((c) => c.id === this.state.communityId) ?? null;
  }
}

/** Null when this update was already handled. */
async function openChat(ctx: MemberBotContext, user: User, updateId: number): Promise<Chat | null> {
  const saved = await ctx.backend.getState(String(user.id));
  if (saved && alreadyHandled(saved.lastUpdateId, updateId)) return null;
  const chat = new Chat(ctx, user, updateId, saved);
  chat.communities = await ctx.backend.listCommunities();
  return chat;
}

/**
 * Update ids go up by one, but after a quiet week Telegram may restart from a random number. So only
 * an id slightly below the last one counts as old.
 */
function alreadyHandled(last: number, updateId: number): boolean {
  return last >= updateId && last - updateId < 10_000;
}

async function onPrivateMessage(message: Message, updateId: number, ctx: MemberBotContext): Promise<void> {
  if (!message.from || message.from.is_bot) return;
  const chat = await openChat(ctx, message.from, updateId);
  if (!chat) return;

  if (message.successful_payment) return onPaid(chat, message.successful_payment);
  if (message.refunded_payment) return;

  const command = /^\/([a-z_]+)(?:@\w+)?(?:\s+(\S+))?/i.exec(message.text ?? "");
  if (command) return onCommand(chat, (command[1] ?? "").toLowerCase(), command[2] ?? null);
  return onAnswer(chat, message.text ?? null);
}

async function onCommand(chat: Chat, command: string, argument: string | null): Promise<void> {
  const { communities } = chat;
  const current = chat.current();
  const about = current ? [current] : communities;
  if (command === "start") return onStart(chat, argument);
  // From here on nothing changes, so a repeated update only repeats the answer.
  if (command === "help") {
    await chat.say(text.help);
    return;
  }
  if (communities.length === 0) {
    await chat.say(text.noCommunity);
    return;
  }
  switch (command) {
    case "status":
      return showEverything(chat);
    case "join":
      return resendJoinButton(chat);
    case "cancel":
      return askToCancel(chat);
    case "terms":
      for (const c of about) for (const part of text.terms(c)) await chat.say(part);
      return;
    case "support":
      for (const c of about) await chat.say(text.support(c));
      return;
    case "paysupport":
      for (const c of about) await chat.say(text.paySupport(c));
      return;
    default:
      await chat.say(text.help);
  }
}

async function onStart(chat: Chat, argument: string | null): Promise<void> {
  const { backend } = chat.ctx;
  await backend.setCanMessage(chat.person, true);

  if (argument?.startsWith("claim_")) {
    const result = await backend.claimPlace(argument.slice("claim_".length), chat.person);
    if (result.status !== "claimed") {
      await chat.say(text.claimFailed[result.status]);
      return chat.save();
    }
    const community = chat.communities.find((c) => c.id === result.communityId);
    if (!community) return chat.save();
    const status = await chat.status(community);
    await chat.say(text.claimed(community, status), joinButton(status));
    return chat.save({ communityId: community.id, awaiting: null });
  }

  if (chat.communities.length === 0) {
    await chat.say(text.noCommunity);
    return chat.save();
  }
  const bySlug = argument ? chat.communities.find((c) => c.slug === argument) : undefined;
  if (argument && !bySlug) await chat.say(text.unknownLink);
  const community = bySlug ?? (chat.communities.length === 1 ? chat.communities[0] : undefined);
  if (community) return openCommunity(chat, community);
  await chat.say(
    text.chooseCommunity,
    chat.communities.map((c) => [{ text: c.name, callback_data: `g:${c.id}` }]),
  );
  return chat.save({ communityId: null, awaiting: null });
}

async function openCommunity(chat: Chat, community: BotCommunity): Promise<void> {
  const status = await chat.status(community);
  if (status.state === "blocked") {
    await chat.say(text.blocked(community));
    return chat.save({ communityId: community.id, awaiting: null });
  }
  if (status.state === "active") {
    await showStatus(chat, community, status);
    return chat.save({ communityId: community.id, awaiting: null });
  }
  if (community.plans.length > 0) {
    if (status.state === "ended") await chat.say(text.welcomeBack(community));
    await chat.say(text.intro(community));
  }
  return askNext(chat, community);
}

/* -------------------------------------------------------------------- joining */

/** Asks the first question that has no answer yet. When there is none left, offers the payment. */
async function askNext(chat: Chat, community: BotCommunity): Promise<void> {
  const save = (awaiting: MemberState["awaiting"]) => chat.save({ communityId: community.id, awaiting });
  if (community.plans.length === 0) {
    await chat.say(text.closed(community));
    return save(null);
  }
  const profile: MemberProfile = (await chat.ctx.backend.getProfile(community.id, chat.person.userId)) ?? {
    agreedToTerms: false,
    name: null,
    email: null,
    country: null,
  };
  if (!profile.agreedToTerms) {
    for (const part of text.terms(community)) await chat.say(part);
    await chat.say(text.agreeQuestion, [[{ text: text.buttons.agree, callback_data: `t:${community.id}` }]]);
    return save(null);
  }
  if (!profile.name) {
    await askName(chat, community, text.askName);
    return save("name");
  }
  if (!profile.email && !chat.state.skipped.includes("email")) {
    await askEmail(chat, community, text.askEmail);
    return save("email");
  }
  if (!profile.country && !chat.state.skipped.includes("country")) {
    await askCountry(chat, community, text.askCountry);
    return save("country");
  }
  const [only] = community.plans;
  if (community.plans.length === 1 && only) return offerPayment(chat, community, only.id);
  await chat.say(
    text.choosePlan,
    community.plans.map((p) => [{ text: text.buttons.plan(p), callback_data: `p:${p.id}` }]),
  );
  return save(null);
}

function askName(chat: Chat, community: BotCommunity, question: string): Promise<boolean> {
  const offered = cleanName(chat.person.displayName);
  return chat.say(
    question,
    offered ? [[{ text: text.buttons.useName(offered), callback_data: `n:${community.id}` }]] : [],
  );
}

function askEmail(chat: Chat, community: BotCommunity, question: string): Promise<boolean> {
  return chat.say(question, [[{ text: text.buttons.skip, callback_data: `se:${community.id}` }]]);
}

function askCountry(chat: Chat, community: BotCommunity, question: string): Promise<boolean> {
  const buttons: Buttons = [];
  for (let i = 0; i < COMMON_COUNTRIES.length; i += 3)
    buttons.push(
      COMMON_COUNTRIES.slice(i, i + 3).map((code) => ({
        text: countryName(code),
        callback_data: `c${code}:${community.id}`,
      })),
    );
  buttons.push([{ text: text.buttons.skip, callback_data: `sc:${community.id}` }]);
  return chat.say(question, buttons);
}

/** A typed message that is not a command. */
async function onAnswer(chat: Chat, typed: string | null): Promise<void> {
  const community = chat.current();
  const { awaiting } = chat.state;
  if (!community || !awaiting) {
    await chat.say(text.useButtons);
    return;
  }
  const answer = typed?.trim() ?? "";
  if (awaiting === "name") {
    const name = cleanName(answer);
    if (!name) {
      await askName(chat, community, text.badName);
      return chat.save();
    }
    return answered(chat, community, { name });
  }
  if (/^skip$/i.test(answer)) return skipped(chat, community, awaiting);
  if (awaiting === "email") {
    const email = cleanEmail(answer);
    if (!email) {
      await askEmail(chat, community, text.badEmail);
      return chat.save();
    }
    return answered(chat, community, { email });
  }
  const country = findCountry(answer);
  if (!country) {
    await askCountry(chat, community, text.badCountry);
    return chat.save();
  }
  return answered(chat, community, { country });
}

async function answered(
  chat: Chat,
  community: BotCommunity,
  patch: Parameters<MemberBotBackend["saveProfile"]>[2],
): Promise<void> {
  await chat.ctx.backend.saveProfile(community.id, chat.person, patch);
  return askNext(chat, community);
}

function skipped(chat: Chat, community: BotCommunity, question: "email" | "country"): Promise<void> {
  chat.state = { ...chat.state, skipped: [...new Set([...chat.state.skipped, question])] };
  return askNext(chat, community);
}

async function offerPayment(chat: Chat, community: BotCommunity, planId: string): Promise<void> {
  const plan = community.plans.find((p) => p.id === planId);
  const checkout = plan
    ? await chat.ctx.backend.startCheckout(community.id, plan.id, chat.person.userId)
    : ({ ok: false, reason: "plan_closed" } as const);
  const refused = checkout.ok ? null : checkout.reason;
  if (plan && checkout.ok)
    await chat.say(text.invoice(community, plan), [
      [{ text: text.buttons.pay(plan), url: checkout.invoiceUrl }],
    ]);
  else if (refused === "paid_ahead")
    await chat.say(
      text.paidAhead(community, await chat.status(community)),
      community.plans
        .filter((p) => p.kind === "fixed")
        .map((p) => [{ text: text.buttons.plan(p), callback_data: `p:${p.id}` }]),
    );
  else if (refused) await chat.say(text.checkoutRefused[refused]);
  return chat.save({ communityId: community.id, awaiting: null });
}

/* -------------------------------------------------------------------- buttons */

async function onButton(query: CallbackQuery, updateId: number, ctx: MemberBotContext): Promise<void> {
  // Stops the loading sign on the button. Fails for old presses, which does not matter.
  await ctx.telegram.run(ctx.token, (api) => api.answerCallbackQuery(query.id)).catch(ignoreRefusal);
  if (query.message && query.message.chat.type !== "private") return;
  const chat = await openChat(ctx, query.from, updateId);
  if (!chat) return;

  const [action = "", id = ""] = (query.data ?? "").split(":");
  if (action === "p") {
    const community = chat.communities.find((c) => c.plans.some((p) => p.id === id));
    if (!community) {
      await chat.say(text.checkoutRefused.plan_closed);
      return;
    }
    // The button may be older than the questions, so ask anything still missing first.
    const profile = await ctx.backend.getProfile(community.id, chat.person.userId);
    if (!profile?.agreedToTerms || !profile.name) return askNext(chat, community);
    return offerPayment(chat, community, id);
  }

  const community = chat.communities.find((c) => c.id === id);
  if (!community) {
    await chat.say(chat.communities.length > 0 ? text.useButtons : text.noCommunity);
    return;
  }
  switch (action) {
    case "g":
      return openCommunity(chat, community);
    case "t":
      return answered(chat, community, { agreedToTerms: true });
    case "n":
      return answered(chat, community, { name: cleanName(chat.person.displayName) ?? "Telegram user" });
    case "se":
      return skipped(chat, community, "email");
    case "sc":
      return skipped(chat, community, "country");
    case "b":
      return askNext(chat, community);
    case "x":
      return turnRenewal(chat, community, false);
    case "r":
      return turnRenewal(chat, community, true);
    case "k":
      await chat.say(text.kept);
      return chat.save();
    default: {
      const country = action.slice(1);
      if (action.startsWith("c") && isCountryCode(country)) return answered(chat, community, { country });
      await chat.say(text.useButtons);
    }
  }
}

async function turnRenewal(chat: Chat, community: BotCommunity, on: boolean): Promise<void> {
  const result = await chat.ctx.backend.setAutoRenew(community.id, chat.person.userId, on);
  if (!result.ok) await chat.say(text.noSubscription);
  else if (on) await chat.say(text.canTurnOn);
  else await chat.say(text.cancelled(await chat.status(community)));
  return chat.save();
}

/* ------------------------------------------------------------ status and join */

function joinButton(status: MemberStatus): Buttons {
  return status.joinUrl && !status.inside ? [[{ text: text.buttons.join, url: status.joinUrl }]] : [];
}

function showStatus(chat: Chat, community: BotCommunity, status: MemberStatus): Promise<boolean> {
  const buttons = joinButton(status);
  if (status.isSubscription && status.autoRenew)
    buttons.push([{ text: text.buttons.turnOff, callback_data: `x:${community.id}` }]);
  else if (status.isSubscription)
    buttons.push([{ text: text.buttons.turnOn, callback_data: `r:${community.id}` }]);
  else if (status.endsAt && community.plans.length > 0)
    buttons.push([{ text: text.buttons.moreTime, callback_data: `b:${community.id}` }]);
  return chat.say(text.active(community, status), buttons);
}

async function showEverything(chat: Chat): Promise<void> {
  let shown = false;
  for (const community of chat.communities) {
    const status = await chat.status(community);
    if (status.state === "none") continue;
    shown = true;
    if (status.state === "active") await showStatus(chat, community, status);
    else if (status.state === "blocked") await chat.say(text.blocked(community));
    else
      await chat.say(
        text.ended(community, status),
        community.plans.length > 0
          ? [[{ text: text.buttons.seePlans, callback_data: `b:${community.id}` }]]
          : [],
      );
  }
  if (!shown) await chat.say(text.nothing);
}

async function resendJoinButton(chat: Chat): Promise<void> {
  let shown = false;
  for (const community of chat.communities) {
    const status = await chat.status(community);
    if (status.state !== "active") continue;
    shown = true;
    if (status.inside) await chat.say(text.alreadyInside(community));
    else if (status.joinUrl) await chat.say(text.joinNow(community), joinButton(status));
    else await chat.say(text.groupNotReady(community));
  }
  if (!shown) await chat.say(text.nothing);
}

async function askToCancel(chat: Chat): Promise<void> {
  let shown = false;
  for (const community of chat.communities) {
    const status = await chat.status(community);
    if (!status.isSubscription || !status.autoRenew) continue;
    shown = true;
    await chat.say(text.confirmCancel(community, status), [
      [{ text: text.buttons.turnOff, callback_data: `x:${community.id}` }],
      [{ text: text.buttons.keep, callback_data: `k:${community.id}` }],
    ]);
  }
  if (!shown) await chat.say(text.nothingToCancel);
}

/* ------------------------------------------------------------------- payments */

async function onPreCheckout(query: PreCheckoutQuery, ctx: MemberBotContext): Promise<void> {
  let answer: PreCheckoutAnswer | null = null;
  let timer: NodeJS.Timeout | undefined;
  try {
    answer = await Promise.race([
      ctx.backend.checkPreCheckout({
        userId: String(query.from.id),
        invoicePayload: query.invoice_payload,
        currency: query.currency,
        amount: query.total_amount,
      }),
      new Promise<null>((resolve) => {
        timer = setTimeout(resolve, PRE_CHECKOUT_LIMIT_MS, null);
      }),
    ]);
  } catch {
    // Refusing is safe: nothing is charged and the person can press the button again.
  } finally {
    clearTimeout(timer);
  }
  const refusal = !answer
    ? text.preCheckoutFailed
    : answer.ok
      ? null
      : text.preCheckoutRefused[answer.reason];
  try {
    await ctx.telegram.run(ctx.token, (api) =>
      refusal === null
        ? api.answerPreCheckoutQuery(query.id, true)
        : api.answerPreCheckoutQuery(query.id, false, { error_message: refusal }),
    );
  } catch (err) {
    // Already answered, or too late. Telegram has cancelled the payment itself in that case.
    ignoreRefusal(err);
  }
}

async function onPaid(chat: Chat, payment: NonNullable<Message["successful_payment"]>): Promise<void> {
  const found = await chat.ctx.backend.paymentReceived({
    userId: chat.person.userId,
    invoicePayload: payment.invoice_payload,
    chargeId: payment.telegram_payment_charge_id,
  });
  const community = chat.communities.find((c) => c.id === found?.communityId);
  if (!community) {
    await chat.say(text.paidButWaiting);
    return chat.save();
  }
  const status = await chat.status(community);
  const isRenewal = payment.is_recurring === true && payment.is_first_recurring !== true;
  if (status.state !== "active") await chat.say(text.paidButWaiting);
  else if (status.inside)
    await chat.say(isRenewal ? text.renewed(community, status) : text.active(community, status));
  else await chat.say(text.paid(community, status), joinButton(status));
  return chat.save({ communityId: community.id, awaiting: null });
}

/* ------------------------------------------------------------------ the group */

async function onJoinRequest(request: ChatJoinRequest, ctx: MemberBotContext): Promise<void> {
  const chatId = String(request.chat.id);
  const userId = String(request.from.id);
  const access = await ctx.backend.hasAccess(chatId, userId);
  if (!access.known) return;
  const community = chatRef(ctx, chatId, access.communityName);

  if (access.allowed) {
    try {
      await ctx.telegram.approveJoinRequest(community, userId);
    } catch (err) {
      if (err instanceof TelegramRefusal)
        await ctx.telegram.sendHtml(
          ctx.token,
          String(request.user_chat_id),
          text.joinFailed(access.communityName),
        );
      throw err;
    }
    return;
  }
  // The bot may only write to a stranger until their request is answered, so explain first.
  await ctx.telegram
    .sendHtml(ctx.token, String(request.user_chat_id), text.joinRefused(access.communityName), {
      inline_keyboard: [
        [{ text: text.buttons.seePlans, url: ctx.telegram.botLink(ctx.username, access.communitySlug) }],
      ],
    })
    .catch(ignoreRefusal);
  await ctx.telegram.declineJoinRequest(community, userId);
}

async function onChatMember(change: ChatMemberUpdated, ctx: MemberBotContext): Promise<void> {
  const { user } = change.new_chat_member;
  const inside = isInside(change.new_chat_member);
  const joined = inside && !isInside(change.old_chat_member);
  await ctx.backend.reportPresence({
    ...personFrom(user),
    chatId: String(change.chat.id),
    presence: inside ? "in" : "out",
    isBot: user.is_bot,
    isProtected: isAdmin(change.new_chat_member),
    ...(joined
      ? {
          joinedByThemselves:
            change.from.id === user.id ||
            change.invite_link !== undefined ||
            change.via_join_request === true ||
            change.via_chat_folder_invite_link === true,
        }
      : {}),
    at: iso(change.date),
  });
}

/** Anybody who writes in the group is in the group. This is how quiet old members become known. */
async function onGroupMessage(message: Message, ctx: MemberBotContext): Promise<void> {
  const chatId = String(message.chat.id);
  if (message.migrate_to_chat_id !== undefined)
    return onMigrated(chatId, String(message.migrate_to_chat_id), message.chat.title ?? "", ctx);
  if (message.migrate_from_chat_id !== undefined)
    return onMigrated(String(message.migrate_from_chat_id), chatId, message.chat.title ?? "", ctx);

  const report = (user: User, presence: "in" | "out") =>
    ctx.backend.reportPresence({
      ...personFrom(user),
      chatId,
      presence,
      isBot: user.is_bot,
      at: iso(message.date),
    });
  const left = message.left_chat_member;
  if (left) await report(left, "out");
  for (const user of message.new_chat_members ?? []) await report(user, "in");
  // Messages on behalf of a channel or an anonymous admin carry a stand-in account in `from`.
  if (message.from && !message.sender_chat && message.from.id !== left?.id) await report(message.from, "in");
}

async function onMyChatMember(change: ChatMemberUpdated, ctx: MemberBotContext): Promise<void> {
  const me = change.new_chat_member;
  if (change.chat.type === "private") {
    await ctx.backend.setCanMessage(personFrom(change.from), isInside(me));
    return;
  }
  const chatId = String(change.chat.id);
  const title = change.chat.title ?? "";
  const rights = me.status === "administrator" ? me : null;
  const report: BotStatusReport = {
    chatId,
    chatTitle: title,
    chatType: change.chat.type,
    isPublic: "username" in change.chat && Boolean(change.chat.username),
    status: rights ? "admin" : isInside(me) ? "member" : "removed",
    canInviteUsers: rights?.can_invite_users ?? false,
    canRestrictMembers: rights?.can_restrict_members ?? false,
    byUserId: String(change.from.id),
    at: iso(change.date),
  };
  const connection = await ctx.backend.reportBotStatus(report);
  if (!connection || report.status === "removed") return;

  const tellOwner = (html: string) =>
    ctx.telegram.sendHtml(ctx.token, report.byUserId, html).catch(ignoreRefusal);
  if (report.status === "member") return void (await tellOwner(ownerText.needsAdmin(title)));
  if (isBasicGroupId(chatId)) return void (await tellOwner(ownerText.needsSupergroup(title)));
  if (report.canInviteUsers) await makeInviteLink(connection, chatId, ctx);
  if (!report.canInviteUsers || !report.canRestrictMembers)
    return void (await tellOwner(ownerText.needsRights(title)));
  if (report.isPublic) await tellOwner(ownerText.isPublic(title));
  await tellOwner(ownerText.connected(connection.communityName, title));
}

async function onMigrated(oldId: string, newId: string, title: string, ctx: MemberBotContext): Promise<void> {
  const connection = await ctx.backend.chatMigrated(oldId, newId);
  if (connection) await makeInviteLink(connection, newId, ctx, title);
}

async function makeInviteLink(
  connection: ChatConnection,
  chatId: string,
  ctx: MemberBotContext,
  title = connection.communityName,
): Promise<void> {
  if (!connection.needsInviteLink) return;
  const link = await ctx.telegram.createJoinRequestLink(
    chatRef(ctx, chatId, title, connection.communityId),
    `${connection.communityName} members`,
  );
  await ctx.backend.saveInviteLink(connection.communityId, link);
}

/* -------------------------------------------------------------------- helpers */

function chatRef(ctx: MemberBotContext, chatId: string, name: string, id = ""): CommunityRef {
  return { id, platform: "telegram", name, externalId: chatId, removalStyle: "kick", botToken: ctx.token };
}

export function personFrom(user: User): TelegramPerson {
  return { userId: String(user.id), displayName: displayName(user), username: user.username ?? null };
}

function iso(unixSeconds: number): string {
  return new Date(unixSeconds * 1000).toISOString();
}

export function ignoreRefusal(err: unknown): void {
  if (!(err instanceof TelegramRefusal)) throw err;
}

export function cleanName(input: string): string | null {
  const name = input
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return name.length > 0 && name.length <= 80 && /[\p{L}\p{N}]/u.test(name) ? name : null;
}

export function cleanEmail(input: string): string | null {
  const email = input.trim().toLowerCase();
  return email.length <= 254 && /^[^\s@<>"(),;:]{1,64}@[^\s@<>"(),;:.]+(\.[^\s@<>"(),;:.]+)+$/.test(email)
    ? email
    : null;
}
