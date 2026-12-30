import type { Period, PlanKind, Platform, Presence, Provider, RemovalStyle } from "./domain.ts";
import type { ActualMember } from "./gap.ts";

/* ------------------------------------------------------------------ payments */

/** Decrypted details of the creator's own payment account. Never log this object. */
export interface PaymentAccountRef {
  id: string;
  provider: Provider;
  /** Stripe `acct_…`, a hash of the Paystack secret key, or the Telegram bot id for Stars. */
  externalId: string;
  /** Paystack secret key or Telegram bot token. Stripe uses the platform key and `externalId`. */
  secret?: string;
}

/** What payment messages turn into. Only these reach the access rules. */
export type DomainEvent =
  | {
      type: "payment.succeeded";
      provider: Provider;
      /** Stable per charge. The same charge reported twice must give the same value. */
      providerPaymentId: string;
      membershipId: string;
      /** The plan that was bought, when the provider carries it along. */
      planId?: string;
      /** What was really paid. */
      amountMinor: number;
      /** What it counts as, when account credit or a discount from the creator made it smaller. */
      worthMinor?: number;
      currency: string;
      kind: "first" | "renewal" | "fixed";
      /** Known when the provider runs the schedule (Stripe, Stars). Otherwise the engine works it out. */
      periodStart?: Date;
      periodEnd?: Date;
      subscriptionId?: string;
      customerId?: string;
      /** Reusable card authorisation (Paystack). The engine encrypts it before saving. */
      authorization?: string;
      occurredAt: Date;
    }
  | {
      type: "renewal.failed";
      provider: Provider;
      membershipId: string;
      reason: string;
      /** Where the member can fix the payment. */
      updateUrl?: string;
      occurredAt: Date;
    }
  | {
      /** The member (or creator) turned renewal on or off, or the provider ended the subscription. */
      type: "subscription.changed";
      provider: Provider;
      membershipId: string;
      autoRenew: boolean;
      subscriptionId?: string;
      occurredAt: Date;
    }
  | {
      type: "payment.refunded";
      provider: Provider;
      providerPaymentId: string;
      /** Total refunded so far, in the smallest unit. */
      amountRefundedMinor: number;
      full: boolean;
      occurredAt: Date;
    }
  | {
      type: "dispute.changed";
      provider: Provider;
      providerPaymentId: string;
      state: "open" | "won" | "lost";
      occurredAt: Date;
    };

export interface VerifiedWebhook {
  /** Unique per provider and account. */
  eventId: string;
  eventType: string;
  /** Provider account the message is about, if the message says so (Stripe Connect `account`). */
  accountExternalId?: string;
  payload: unknown;
}

export interface CheckoutRequest {
  account: PaymentAccountRef;
  membershipId: string;
  communityName: string;
  plan: PlanRef;
  customer: {
    email?: string | null;
    name?: string | null;
    country?: string | null;
    existingId?: string | null;
  };
  successUrl: string;
  cancelUrl: string;
}

export interface PlanRef {
  id: string;
  name: string;
  description?: string | null;
  kind: PlanKind;
  period: Period;
  amountMinor: number;
  currency: string;
  /** Cached ids created at the provider, e.g. `{ priceId: "price_…" }`. */
  providerRefs: Record<string, string>;
}

export interface CheckoutResult {
  url: string;
  /** Provider's id for the checkout, for support and lookups. */
  reference: string;
  /** New ids to save on the plan. */
  providerRefs?: Record<string, string>;
}

/** What the provider says right now. Used for the last check before a removal. */
export interface SubscriptionSnapshot {
  state: "active" | "past_due" | "ended" | "unknown";
  autoRenew: boolean;
  /** Payments the provider knows about for this membership. Unseen ones get recorded. */
  payments: Extract<DomainEvent, { type: "payment.succeeded" }>[];
}

export interface MembershipBillingRef {
  membershipId: string;
  account: PaymentAccountRef;
  subscriptionId?: string | null;
  customerId?: string | null;
  /** Decrypted Paystack authorisation. */
  authorization?: string | null;
  email?: string | null;
  externalUserId?: string | null;
}

export interface RenewalRequest extends MembershipBillingRef {
  amountMinor: number;
  currency: string;
  /** Same value for the same renewal and attempt, so a repeated call cannot charge twice. */
  idempotencyKey: string;
}

export type RenewalResult =
  | { ok: true; event: Extract<DomainEvent, { type: "payment.succeeded" }> }
  /** `pending`: accepted, final answer comes later by webhook or poll. */
  | { ok: false; pending: boolean; reason: string; updateUrl?: string };

export interface PaymentProvider {
  readonly id: Provider;
  /** True when our worker has to charge each renewal itself (Paystack). */
  readonly selfManagedRenewals: boolean;

  /** Checks that the creator's account can take payments. */
  checkAccount(account: PaymentAccountRef): Promise<AccountCheck>;
  createCheckout(req: CheckoutRequest): Promise<CheckoutResult>;

  /** Throws InvalidSignatureError. Must not call the network. */
  verifyWebhook(rawBody: string, headers: Headers, account?: PaymentAccountRef): Promise<VerifiedWebhook>;
  /** Turns a saved message into events. Re-reads the payment from the provider before trusting it. */
  toDomainEvents(webhook: VerifiedWebhook, account: PaymentAccountRef): Promise<DomainEvent[]>;

  /** Throws TemporaryError when the provider cannot be reached. */
  getSnapshot(ref: MembershipBillingRef): Promise<SubscriptionSnapshot>;
  /** Tries to collect a renewal now. */
  collectRenewal(req: RenewalRequest): Promise<RenewalResult>;
  setAutoRenew(ref: MembershipBillingRef, autoRenew: boolean): Promise<void>;
  /**
   * Makes sure the next automatic charge does not come before `date`, without charging for the days
   * in between. Missing where the provider fixes the day of the charge (Telegram Stars).
   */
  moveNextCharge?(ref: MembershipBillingRef, date: Date): Promise<void>;
  /** Stops all future charges and voids unpaid invoices. Succeeds if already stopped. */
  endSubscription(ref: MembershipBillingRef): Promise<void>;
  refund(ref: MembershipBillingRef, providerPaymentId: string): Promise<void>;
  /** Everything that happened since a date, so messages we never received are still processed. */
  listRecentEvents(account: PaymentAccountRef, since: Date): AsyncIterable<DomainEvent>;
}

export interface AccountCheck {
  ok: boolean;
  country?: string;
  defaultCurrency?: string;
  /** Plain-language problems to show to the creator. */
  problems: string[];
}

/* ----------------------------------------------------------------- platforms */

export interface CommunityRef {
  id: string;
  platform: Platform;
  name: string;
  /** Discord server id, Telegram chat id, or WhatsApp group label. */
  externalId: string;
  removalStyle: RemovalStyle;
  paidRoleId?: string | null;
  /** Telegram join-request link, or WhatsApp invite link. */
  inviteLink?: string | null;
  /** Telegram bot token of the creator-owned bot. */
  botToken?: string;
}

export interface IdentityRef {
  externalUserId: string;
  username?: string | null;
  /** Discord sign-in token with `guilds.join`. */
  accessToken?: string | null;
}

export type AdmitResult =
  | { status: "added" | "already_in" }
  /** The person has to tap once (Telegram), or the creator has to act (WhatsApp). */
  | { status: "action_needed"; by: "member" | "creator"; joinUrl?: string };

export type RemoveResult = { status: "removed" | "already_out" } | { status: "action_needed"; by: "creator" };

export interface HealthReport {
  ok: boolean;
  /** Plain-language problems with a fix, to show to the creator. */
  problems: { code: string; message: string; fix: string }[];
  memberCount?: number;
  name?: string;
}

/**
 * Adapters throw TemporaryError (with `retryAfterSeconds` when the platform gives one) or
 * PermanentError. "Already in" and "already out" are successes.
 */
export interface CommunityPlatform {
  readonly id: Platform;
  /** False when members cannot be listed and must be looked up one by one (Telegram). */
  readonly canListMembers: boolean;
  admit(community: CommunityRef, identity: IdentityRef): Promise<AdmitResult>;
  remove(community: CommunityRef, identity: IdentityRef, reason: string): Promise<RemoveResult>;
  /** For role-only removal, "in" means the person has the paid role. */
  getPresence(community: CommunityRef, externalUserId: string): Promise<Presence>;
  listMembers(community: CommunityRef): AsyncIterable<ActualMember>;
  countMembers(community: CommunityRef): Promise<number | null>;
  checkHealth(community: CommunityRef): Promise<HealthReport>;
  /** Returns false when the person cannot be messaged here. */
  sendMessage(community: CommunityRef, identity: IdentityRef, message: OutgoingMessage): Promise<boolean>;
}

export interface OutgoingMessage {
  text: string;
  buttons?: { label: string; url: string }[];
}
