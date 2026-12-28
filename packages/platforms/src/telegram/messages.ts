import type { BotCommunity, BotPlan, CheckoutStart, MemberStatus, PreCheckoutAnswer } from "./backend.ts";
import { escapedChunks, escapeHtml as h } from "./html.ts";

/** Every word the Telegram bots say. Message texts are Telegram HTML, so names go through `h`. */

export const MEMBER_COMMANDS = [
  { command: "start", description: "Join or see your plan" },
  { command: "status", description: "What you have and when it ends" },
  { command: "join", description: "Get the join button again" },
  { command: "cancel", description: "Turn off renewal" },
  { command: "terms", description: "Terms" },
  { command: "support", description: "Contact the creator" },
  { command: "paysupport", description: "Help with a payment" },
  { command: "help", description: "What this bot can do" },
] as const;

export const MANAGER_COMMANDS = [
  { command: "start", description: "Get started" },
  { command: "newbot", description: "Create a bot for your community" },
  { command: "mybots", description: "See your bots" },
  { command: "help", description: "What this bot can do" },
] as const;

/** "25 January 2027". UTC, like every date in rho. */
export function date(iso: string): string {
  return new Intl.DateTimeFormat("en-GB", { dateStyle: "long", timeZone: "UTC" }).format(new Date(iso));
}

function price(plan: BotPlan): string {
  const stars = `${plan.stars.toLocaleString("en")} Stars`;
  return plan.kind === "renewing" ? `${stars} every ${plan.periodText}` : `${stars} for ${plan.periodText}`;
}

export const member = {
  buttons: {
    agree: "I agree",
    skip: "Skip",
    useName: (name: string) => `Use "${name.length > 40 ? `${name.slice(0, 39)}…` : name}"`,
    plan: (plan: BotPlan) => `${plan.name}: ${price(plan)}`,
    pay: (plan: BotPlan) => `Pay ${plan.stars.toLocaleString("en")} Stars`,
    join: "Join the group",
    seePlans: "See plans",
    moreTime: "Add more time",
    turnOff: "Turn off renewal",
    keep: "Keep it on",
    turnOn: "Turn renewal back on",
  },

  chooseCommunity: "Which community would you like to open?",
  unknownLink: "That link does not match a community here.",
  noCommunity: "This bot is not ready yet. Please check back soon.",
  closed: (c: BotCommunity) =>
    `<b>${h(c.name)}</b> is not taking new members right now. Questions? Contact ${h(c.supportContact)}.`,

  intro: (c: BotCommunity) =>
    [
      `<b>${h(c.name)}</b>`,
      c.description ? h(c.description.slice(0, 1500)) : null,
      c.plans.map((p) => `• ${h(p.name)}: ${price(p)}`).join("\n"),
    ]
      .filter(Boolean)
      .join("\n\n"),
  welcomeBack: (c: BotCommunity) =>
    `Welcome back. Your time in <b>${h(c.name)}</b> has ended. You can join again here.`,

  /** Several messages when the creator's terms are long. */
  terms: (c: BotCommunity): string[] => {
    const rules = [
      `<b>Terms for ${h(c.name)}</b>`,
      "• You pay in Telegram Stars.",
      "• Plans that renew charge you every 30 days until you turn renewal off. Send /cancel at any time.",
      "• When your paid time ends, you are removed from the group. You can come back by paying again.",
      "• We keep your name, Telegram account, payments, and your email and country if you give them.",
      `• For help with a payment, contact ${h(c.supportContact)}. Telegram support cannot help with purchases made here.`,
    ].join("\n");
    return c.termsText ? [...escapedChunks(c.termsText), rules] : [rules];
  },
  agreeQuestion: "Do you agree to these terms?",

  askName: "What is your name?",
  badName: "Please send your name as a short text, up to 80 characters.",
  askEmail: "What is your email address? We use it if we cannot reach you on Telegram. You can skip this.",
  badEmail: "That does not look like an email address. Please check it and send it again, or tap Skip.",
  askCountry: "Which country are you in? Tap one, type another, or skip this.",
  badCountry: "I do not know that country. Please check the spelling, or tap Skip.",

  choosePlan: "Choose a plan:",
  invoice: (c: BotCommunity, p: BotPlan) =>
    [
      `<b>${h(p.name)}</b> for ${h(c.name)}`,
      p.description ? h(p.description.slice(0, 1000)) : null,
      p.kind === "renewing"
        ? `${price(p)}. It renews by itself until you turn it off with /cancel.`
        : `${price(p)}. You pay once and it does not renew.`,
      "After you pay, the join button appears here.",
    ]
      .filter(Boolean)
      .join("\n\n"),
  checkoutRefused: {
    plan_closed: "That plan is not on sale any more. Send /start to see the current plans.",
    already_renewing: "You already have a plan that renews by itself. Send /status to see it.",
    blocked: "You cannot join this community. Send /support to contact the creator.",
    try_later: "We are still closing your previous subscription. Please try again in a few minutes.",
  } satisfies Record<Exclude<Extract<CheckoutStart, { ok: false }>["reason"], "paid_ahead">, string>,
  paidAhead: (c: BotCommunity, s: MemberStatus) =>
    [
      `You already have access to <b>${h(c.name)}</b>${s.endsAt ? ` until ${date(s.endsAt)}` : ""}.`,
      "A plan that renews can only start on your last day, so you do not pay twice for the same time.",
      c.plans.some((p) => p.kind === "fixed")
        ? "You can buy a one-time pass now. It adds to the time you have."
        : null,
    ]
      .filter(Boolean)
      .join(" "),
  /** Shown by Telegram in the payment window, so no HTML. */
  preCheckoutRefused: {
    plan_closed: "This plan is not on sale any more. Send /start to see the current plans.",
    price_changed: "The price has changed. Send /start to get a new payment button.",
    wrong_person: "This payment button was made for someone else. Send /start to get your own.",
    already_renewing: "You already have a plan that renews by itself. Send /status to see it.",
    blocked: "You cannot join this community. Send /support to contact the creator.",
    paid_ahead:
      "You still have paid time. A plan that renews can only start on your last day. Send /status to see the date.",
    unknown_invoice: "This payment button does not work any more. Send /start to get a new one.",
  } satisfies Record<Extract<PreCheckoutAnswer, { ok: false }>["reason"], string>,
  preCheckoutFailed:
    "Something went wrong on our side. You have not been charged. Please try again in a minute.",

  paid: (c: BotCommunity, s: MemberStatus) =>
    `Thank you, your payment arrived.${s.endsAt ? ` ${ends(s)}` : ""}${
      s.joinUrl
        ? `\n\nTap the button to join <b>${h(c.name)}</b>. The link only works for your account.`
        : `\n\n${h(c.name)} is still being set up. Send /join in a while to get the join button.`
    }`,
  renewed: (c: BotCommunity, s: MemberStatus) =>
    `Your plan for <b>${h(c.name)}</b> has renewed.${s.endsAt ? ` ${ends(s)}` : ""}`,
  paidButWaiting:
    "Your payment arrived, but your access is not active. Send /paysupport and we will look into it.",

  active: (c: BotCommunity, s: MemberStatus) =>
    [
      `<b>${h(c.name)}</b>`,
      s.planName ? `Plan: ${h(s.planName)}` : null,
      s.endsAt ? ends(s) : "Your access has no end date.",
      s.inside
        ? "You are in the group."
        : s.joinUrl
          ? "You have not joined the group yet."
          : "The group is still being set up.",
    ]
      .filter(Boolean)
      .join("\n"),
  ended: (c: BotCommunity, s: MemberStatus) =>
    `<b>${h(c.name)}</b>\nYour access ended${s.endsAt ? ` on ${date(s.endsAt)}` : ""}.`,
  blocked: (c: BotCommunity) =>
    `You cannot join <b>${h(c.name)}</b>. If you think this is a mistake, contact ${h(c.supportContact)}.`,
  nothing: "You have no plan here yet. Send /start to join.",
  alreadyInside: (c: BotCommunity) => `You are already in <b>${h(c.name)}</b>.`,
  joinNow: (c: BotCommunity) => `Tap the button to join <b>${h(c.name)}</b>.`,
  groupNotReady: (c: BotCommunity) =>
    `Your plan is active. ${h(c.name)} is still being set up, so there is no join button yet. Send /join in a while.`,

  confirmCancel: (c: BotCommunity, s: MemberStatus) =>
    `Turn off renewal for <b>${h(c.name)}</b>?${s.endsAt ? ` You keep your access until ${date(s.endsAt)}, and you are not charged again.` : ""}`,
  cancelled: (s: MemberStatus) =>
    `Renewal is off.${s.endsAt ? ` You keep your access until ${date(s.endsAt)}.` : ""} You will not be charged again.`,
  kept: "Nothing has changed. Your plan still renews.",
  nothingToCancel: "You have no plan that renews, so there is nothing to turn off.",
  canTurnOn:
    "You can turn renewal back on in Telegram. Open Settings, then My Stars, choose this subscription and tap Renew.",
  noSubscription: "There is no Telegram subscription to change. Send /start to see the plans.",

  claimed: (c: BotCommunity, s: MemberStatus) =>
    `Your place in <b>${h(c.name)}</b> is confirmed.${s.endsAt ? ` ${ends(s)}` : ""}`,
  claimFailed: {
    used: "This link was already used by another Telegram account. Contact the creator if that was not you.",
    expired: "This link has expired. Contact the creator to get a new one.",
    not_found: "This link does not work. Check that you opened the whole link, or contact the creator.",
  },

  joinRefused: (community: string) =>
    `You asked to join <b>${h(community)}</b>, but this Telegram account has no active plan there. If you paid with another account, use that one. Otherwise you can get a plan here.`,
  joinFailed: (community: string) =>
    `You have an active plan for <b>${h(community)}</b>, but Telegram did not let you in just now. Send /join to try again.`,

  support: (c: BotCommunity) => `For questions about <b>${h(c.name)}</b>, contact ${h(c.supportContact)}.`,
  paySupport: (c: BotCommunity) =>
    `For help with a payment for <b>${h(c.name)}</b>, or to ask for a refund, contact ${h(c.supportContact)}. Say which day you paid. Telegram support cannot help with purchases made through this bot.`,
  help: [
    "Here is what you can send me:",
    ...MEMBER_COMMANDS.filter((c) => c.command !== "help").map((c) => `/${c.command}: ${c.description}`),
  ].join("\n"),
  useButtons: "Please use the buttons above, or send /help.",
};

function ends(s: MemberStatus): string {
  if (!s.endsAt) return "";
  return s.autoRenew ? `Renews on ${date(s.endsAt)}.` : `Your access ends on ${date(s.endsAt)}.`;
}

/** Sent by a creator's bot to its owner while a group is being connected. */
export const owner = {
  connected: (community: string, chat: string) =>
    `<b>${h(chat)}</b> is connected to ${h(community)}. People who pay can now join it.`,
  needsAdmin: (chat: string) =>
    `I am in <b>${h(chat)}</b>, but not as an admin. Make me an admin with "Invite users" and "Ban users" turned on.`,
  needsRights: (chat: string) =>
    `I am an admin of <b>${h(chat)}</b>, but I need two rights: "Invite users" to let people in, and "Ban users" to remove them. Please turn both on.`,
  needsSupergroup: (chat: string) =>
    `<b>${h(chat)}</b> is a basic group, and I cannot remove people from it properly. Open the group settings and set chat history for new members to visible. Telegram then upgrades the group.`,
  isPublic: (chat: string) =>
    `<b>${h(chat)}</b> is public, so anyone can join without paying. Open the group settings and make it private.`,
};

export const manager = {
  buttons: {
    create: "Create my bot",
    addToGroup: "Add to my group",
    addToChannel: "Add to my channel",
    dashboard: "Open the dashboard",
  },
  linked: "Your Telegram account is connected.",
  create:
    "Next, create the bot that will look after your community. It belongs to you, and the Stars your members pay go to it.\n\nTap the button below, then choose a name.",
  linkExpired: "That link has expired. Open the dashboard and tap Connect Telegram again.",
  linkTaken:
    "This Telegram account is already connected to another creator account. Use a different Telegram account.",
  openDashboard: "To begin, open the dashboard and tap Connect Telegram.",
  created: (username: string) => `Your bot @${h(username)} is ready.`,
  addToGroup: (username: string) =>
    [
      "<b>Now add it to your private group</b>",
      "1. Tap the button below and choose your group.",
      '2. Keep "Invite users" and "Ban users" turned on. The bot needs both, and nothing else.',
      "3. Confirm.",
      `If the button does not work, open your group, go to Administrators, add @${h(username)} and turn on those two rights.`,
      `Then open @${h(username)} and tap Start, so it can tell you if anything in the group needs fixing.`,
    ].join("\n"),
  notLinkedYet: (username: string) =>
    `I see your new bot @${h(username)}. First connect your account: open the dashboard and tap Connect Telegram. I will then finish the setup.`,
  noBots: "You have no bots yet.",
  bots: (bots: { username: string; status: "active" | "revoked"; communities: string[] }[]) =>
    [
      "<b>Your bots</b>",
      ...bots.map(
        (b) =>
          `@${h(b.username)}: ${
            b.status === "revoked"
              ? "not connected any more"
              : b.communities.length > 0
                ? h(b.communities.join(", "))
                : "not in a group yet"
          }`,
      ),
    ].join("\n"),
  help: [
    "I help you run a paid community on Telegram. Here is what you can send me:",
    "/newbot: create a bot for your community",
    "/mybots: see your bots",
    "Everything else is in the dashboard.",
  ].join("\n"),
};
