/**
 * What the Telegram conversations need from the rest of rho. The engine implements both interfaces
 * over the database. Every value is plain JSON: ids are strings and dates are ISO strings in UTC.
 *
 * Rules for every method:
 * - Safe to repeat with the same arguments. Telegram sends an update again when we fail to answer.
 * - Throw `TemporaryError` when the work should be tried again. The whole update is then retried.
 */

/** A Telegram person, as Telegram describes them. */
export interface TelegramPerson {
  /** Telegram user id. */
  userId: string;
  displayName: string;
  username: string | null;
}

/* ---------------------------------------------------------------- creator bots */

export interface BotPlan {
  id: string;
  name: string;
  description: string | null;
  kind: "renewing" | "fixed";
  /** Price in whole Stars. */
  stars: number;
  /** Ready to read: "30 days", "3 months". */
  periodText: string;
}

export interface BotCommunity {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  /** The creator's own terms. The bot adds the standard lines about Stars and renewals itself. */
  termsText: string | null;
  /** How to reach the creator: an email address, link or @username. */
  supportContact: string;
  /** Plans on sale now, cheapest first. Empty when the community is closed to new members. */
  plans: BotPlan[];
}

export interface MemberProfile {
  /** True once this person agreed to the community's current terms. */
  agreedToTerms: boolean;
  name: string | null;
  email: string | null;
  /** Two-letter ISO country code. */
  country: string | null;
}

export interface MemberProfilePatch {
  agreedToTerms?: true;
  name?: string;
  email?: string;
  country?: string;
}

export interface MemberStatus {
  /**
   * - `none`: never paid.
   * - `active`: has paid time, or was let in for free (guest, staff, gift).
   * - `ended`: had paid time before, none now.
   * - `blocked`: the creator does not want this person back.
   */
  state: "none" | "active" | "ended" | "blocked";
  planName: string | null;
  /** When access ends, or renews if `autoRenew` is true. Null when there is no end. */
  endsAt: string | null;
  /** True when Telegram will charge again by itself. */
  autoRenew: boolean;
  /** True when the plan is a Telegram subscription, even if renewal is turned off now. */
  isSubscription: boolean;
  /** Whether they are in the group now, as far as we know. */
  inside: boolean;
  /** Join-request link of the group. Null until the creator has connected a group. */
  joinUrl: string | null;
}

/** Where a conversation is. Stored as is, per bot and person. */
export interface MemberState {
  communityId: string | null;
  /** The question whose answer we are waiting for as a typed message. */
  awaiting: "name" | "email" | "country" | null;
  /** Optional questions the person chose not to answer. They are not asked again. */
  skipped: ("email" | "country")[];
  /** Last update that changed this state, so a repeated update is not read as a new answer. */
  lastUpdateId: number;
}

export type CheckoutStart =
  | { ok: true /** Telegram invoice link. */; invoiceUrl: string }
  | {
      ok: false;
      /**
       * - `plan_closed`: no longer on sale.
       * - `already_renewing`: they have a subscription that renews by itself.
       * - `blocked`: the creator does not want this person back.
       * - `paid_ahead`: they have more than a day of paid time that does not renew. A renewing plan can
       *   only start on the last day. A one-time plan can be bought now, because it adds to their time.
       * - `try_later`: their previous subscription is still being closed.
       */
      reason: "plan_closed" | "already_renewing" | "blocked" | "paid_ahead" | "try_later";
    };

export interface PreCheckout {
  userId: string;
  /** What `encodeInvoicePayload` from @rho/payments produced. */
  invoicePayload: string;
  currency: string;
  amount: number;
}

export type PreCheckoutAnswer =
  | { ok: true }
  | {
      ok: false;
      /** `wrong_person`: the invoice was made for somebody else's membership. */
      reason:
        | "plan_closed"
        | "price_changed"
        | "wrong_person"
        | "already_renewing"
        | "blocked"
        | "paid_ahead"
        | "unknown_invoice";
    };

export interface PaymentNotice {
  userId: string;
  invoicePayload: string;
  /** `telegram_payment_charge_id`; equals `providerPaymentId` in the ledger. */
  chargeId: string;
}

export type ClaimResult =
  /** `status` of the same person in that community now has their paid time. */
  | { status: "claimed"; communityId: string }
  /** `used`: claimed by a different Telegram account. The same account claiming twice is `claimed`. */
  | { status: "used" | "expired" | "not_found" };

export interface PresenceReport extends TelegramPerson {
  chatId: string;
  presence: "in" | "out";
  isBot: boolean;
  /** Owner or admin, so they cannot be removed. Missing when the update does not say. */
  isProtected?: boolean;
  /** True: used a link or was approved. False: another admin added them. Missing: not a join. */
  joinedByThemselves?: boolean;
  /** When it happened. Updates can arrive out of order, so ignore anything older than what is saved. */
  at: string;
}

export interface BotStatusReport {
  chatId: string;
  chatTitle: string;
  chatType: "group" | "supergroup" | "channel";
  /** True when the chat has a public @username. Anyone can then join without paying. */
  isPublic: boolean;
  status: "admin" | "member" | "removed";
  canInviteUsers: boolean;
  canRestrictMembers: boolean;
  /** Who added the bot or changed its rights. Connect a chat only when this is the bot's owner. */
  byUserId: string;
  at: string;
}

/** What the bot should do after its place in a chat changed. */
export interface ChatConnection {
  communityId: string;
  communityName: string;
  /** True when there is no saved join link for this chat. The bot makes one and calls `saveInviteLink`. */
  needsInviteLink: boolean;
}

export type JoinAccess =
  | { known: true; allowed: boolean; communityId: string; communityName: string; communitySlug: string }
  /** The chat is not connected to any community of this bot. The request is left alone. */
  | { known: false };

/** Already tied to one creator bot. Create one per bot. */
export interface MemberBotBackend {
  getState(userId: string): Promise<MemberState | null>;
  setState(userId: string, state: MemberState): Promise<void>;

  /** Every community this bot serves, including ones closed to new members. */
  listCommunities(): Promise<BotCommunity[]>;
  /** Null when this person never answered anything for this community. */
  getProfile(communityId: string, userId: string): Promise<MemberProfile | null>;
  /** Creates the member, identity and membership if needed. Agreeing to terms is saved with the time. */
  saveProfile(communityId: string, person: TelegramPerson, patch: MemberProfilePatch): Promise<void>;
  getStatus(communityId: string, userId: string): Promise<MemberStatus>;

  /** Makes the invoice link through StarsProvider.createCheckout. */
  startCheckout(communityId: string, planId: string, userId: string): Promise<CheckoutStart>;
  /** Must answer within about 8 seconds; the bot refuses the payment after that. No outside calls. */
  checkPreCheckout(query: PreCheckout): Promise<PreCheckoutAnswer>;
  /**
   * Called for `successful_payment`. The payment must be in the ledger when this resolves: the engine
   * normally records it from the provider event just before running the conversation. Null when the
   * invoice is not ours.
   */
  paymentReceived(notice: PaymentNotice): Promise<{ communityId: string } | null>;
  /** `turned_on` means Telegram now lets the member switch renewal back on in their own settings. */
  setAutoRenew(
    communityId: string,
    userId: string,
    autoRenew: boolean,
  ): Promise<{ ok: true } | { ok: false; reason: "no_subscription" }>;
  claimPlace(token: string, person: TelegramPerson): Promise<ClaimResult>;

  /** Whether this exact account may be in this chat right now: paid time, guest or staff. */
  hasAccess(chatId: string, userId: string): Promise<JoinAccess>;
  reportPresence(report: PresenceReport): Promise<void>;
  /** Null when the chat was not connected (for example, somebody other than the owner added the bot). */
  reportBotStatus(report: BotStatusReport): Promise<ChatConnection | null>;
  /** A basic group became a supergroup and has a new id. The saved join link stops being valid. */
  chatMigrated(oldChatId: string, newChatId: string): Promise<ChatConnection | null>;
  saveInviteLink(communityId: string, inviteLink: string): Promise<void>;
  /** The person started, blocked or unblocked the bot. */
  setCanMessage(person: TelegramPerson, canMessage: boolean): Promise<void>;
}

/* -------------------------------------------------------------------- main bot */

export interface ManagedBotInfo {
  /** Telegram user id of the bot. */
  telegramBotId: string;
  username: string;
  name: string;
}

export interface SaveBotInput extends ManagedBotInfo {
  /** Secret. Encrypt before saving and never log. */
  token: string;
  ownerTelegramId: string;
}

export type SaveBotResult =
  | {
      status: "saved";
      /** Where Telegram should send this bot's updates, and the secret it should send with them. */
      webhookUrl: string;
      webhookSecret: string;
      /** False until `markBotReady` was called for this bot. */
      ready: boolean;
    }
  /** The owner has no rho account linked. Nothing was saved, and an already saved bot was switched off. */
  | { status: "unknown_owner" };

export interface ManagerState {
  /** Bots made before the person linked their rho account. Saved as soon as they do. */
  pendingBots: ManagedBotInfo[];
}

export interface CreatorInfo {
  creatorId: string;
  /** Used to suggest a name for the bot: the community's name, or the creator's. */
  suggestedBotName: string | null;
}

export interface CreatorBot extends ManagedBotInfo {
  status: "active" | "revoked";
  /** Names of the groups or channels it looks after. */
  communities: string[];
}

export interface ManagerBackend {
  getState(telegramUserId: string): Promise<ManagerState | null>;
  setState(telegramUserId: string, state: ManagerState): Promise<void>;
  /**
   * `code` comes from the dashboard link. The same account using the same code twice is `linked`.
   * `taken`: this Telegram account already belongs to another creator.
   */
  linkCreator(code: string, person: TelegramPerson): Promise<{ status: "linked" | "expired" | "taken" }>;
  getCreator(telegramUserId: string): Promise<CreatorInfo | null>;
  /** Adds the bot, or replaces the saved token, name and owner of one we already have. */
  saveBot(input: SaveBotInput): Promise<SaveBotResult>;
  /** The webhook and commands are set and the creator was told what to do next. */
  markBotReady(telegramBotId: string): Promise<void>;
  listBots(telegramUserId: string): Promise<CreatorBot[]>;
  /** Address of the creator dashboard, for links in messages. */
  dashboardUrl(): string;
}
