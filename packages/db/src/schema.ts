import type {
  CommunityMode,
  Desired,
  LedgerStatus,
  PeriodUnit,
  PlanKind,
  Platform,
  Presence,
  Provider,
  RemovalStyle,
} from "@rho/core";
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

const id = () => uuid("id").primaryKey().defaultRandom();
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });
const createdAt = () => ts("created_at").notNull().defaultNow();

/* ----------------------------------------------------------------- creators */

export type CreatorBillingStatus = "trialing" | "active" | "past_due" | "canceled" | "exempt";

export const creators = pgTable("creators", {
  id: id(),
  /** Always stored in lower case. */
  email: text("email").notNull().unique(),
  name: text("name"),
  country: text("country"),
  /** Links the creator to the Telegram account that owns their bot. */
  telegramUserId: text("telegram_user_id").unique(),
  billingStatus: text("billing_status").$type<CreatorBillingStatus>().notNull().default("trialing"),
  trialEndsAt: ts("trial_ends_at"),
  billingCustomerId: text("billing_customer_id").unique(),
  billingSubscriptionId: text("billing_subscription_id"),
  billingChangedAt: ts("billing_changed_at"),
  dailySummary: boolean("daily_summary").notNull().default(true),
  createdAt: createdAt(),
});

/** One-time codes and links. Only a hash of the secret is stored. */
export const oneTimeTokens = pgTable(
  "one_time_tokens",
  {
    tokenHash: text("token_hash").primaryKey(),
    purpose: text("purpose")
      .$type<"creator_login" | "telegram_link" | "whatsapp_verify" | "oauth_state">()
      .notNull(),
    /** What the token proves: an email, a creator id, or a flow's saved state. */
    subject: text("subject").notNull(),
    data: jsonb("data").$type<Record<string, unknown>>().notNull().default({}),
    expiresAt: ts("expires_at").notNull(),
    usedAt: ts("used_at"),
    createdAt: createdAt(),
  },
  (t) => [
    index("one_time_tokens_expires_idx").on(t.expiresAt),
    index("one_time_tokens_subject_idx").on(t.purpose, t.subject),
  ],
);

export const sessions = pgTable(
  "sessions",
  {
    tokenHash: text("token_hash").primaryKey(),
    kind: text("kind").$type<"creator" | "member">().notNull(),
    creatorId: uuid("creator_id").references(() => creators.id, { onDelete: "cascade" }),
    identityId: uuid("identity_id").references(() => identities.id, { onDelete: "cascade" }),
    expiresAt: ts("expires_at").notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("sessions_expires_idx").on(t.expiresAt)],
);

/* -------------------------------------------------------------- communities */

export type CommunityStatus = "setup" | "active" | "paused" | "archived";
export interface HealthProblem {
  code: string;
  message: string;
  fix: string;
}

export const bots = pgTable("bots", {
  id: id(),
  creatorId: uuid("creator_id")
    .notNull()
    .references(() => creators.id, { onDelete: "cascade" }),
  telegramBotId: text("telegram_bot_id").notNull().unique(),
  username: text("username").notNull(),
  name: text("name").notNull().default(""),
  tokenEnc: text("token_enc").notNull(),
  /** Sent by Telegram in a header with every update. */
  webhookSecret: text("webhook_secret").notNull(),
  ownerTelegramId: text("owner_telegram_id").notNull(),
  status: text("status").$type<"active" | "revoked">().notNull().default("active"),
  /** Its webhook and commands are set. */
  readyAt: ts("ready_at"),
  createdAt: createdAt(),
});

export const paymentAccounts = pgTable(
  "payment_accounts",
  {
    id: id(),
    creatorId: uuid("creator_id")
      .notNull()
      .references(() => creators.id, { onDelete: "cascade" }),
    provider: text("provider").$type<Provider>().notNull(),
    externalId: text("external_id").notNull(),
    secretEnc: text("secret_enc"),
    status: text("status").$type<"pending" | "active" | "disabled">().notNull().default("pending"),
    country: text("country"),
    defaultCurrency: text("default_currency"),
    problems: jsonb("problems").$type<string[]>().notNull().default([]),
    /** Everything up to this moment has been read from the provider's own history. */
    polledThrough: ts("polled_through"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("payment_accounts_provider_external_idx").on(t.provider, t.externalId)],
);

export const communities = pgTable(
  "communities",
  {
    id: id(),
    creatorId: uuid("creator_id")
      .notNull()
      .references(() => creators.id, { onDelete: "cascade" }),
    platform: text("platform").$type<Platform>().notNull(),
    /** Discord server id, Telegram chat id. Null until connected. */
    externalId: text("external_id"),
    name: text("name").notNull(),
    description: text("description"),
    /** The public join link is /join/<slug>. */
    slug: text("slug").notNull().unique(),
    status: text("status").$type<CommunityStatus>().notNull().default("setup"),
    mode: text("mode").$type<CommunityMode>().notNull().default("report_only"),
    renewalWindowHours: integer("renewal_window_hours").notNull().default(24),
    removalStyle: text("removal_style").$type<RemovalStyle>().notNull().default("kick"),
    paidRoleId: text("paid_role_id"),
    inviteLink: text("invite_link"),
    paymentAccountId: uuid("payment_account_id").references(() => paymentAccounts.id, {
      onDelete: "set null",
    }),
    botId: uuid("bot_id").references(() => bots.id, { onDelete: "set null" }),
    termsText: text("terms_text"),
    termsUpdatedAt: ts("terms_updated_at").notNull().defaultNow(),
    supportContact: text("support_contact"),
    healthProblems: jsonb("health_problems").$type<HealthProblem[]>().notNull().default([]),
    healthCheckedAt: ts("health_checked_at"),
    memberCount: integer("member_count"),
    /** Set while existing members are claiming their places. */
    claimStartedAt: ts("claim_started_at"),
    claimEndsAt: ts("claim_ends_at"),
    lastGapCheckAt: ts("last_gap_check_at"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("communities_platform_external_idx").on(t.platform, t.externalId),
    index("communities_creator_idx").on(t.creatorId),
    check("communities_window_range", sql`${t.renewalWindowHours} between 24 and 168`),
  ],
);

export const plans = pgTable(
  "plans",
  {
    id: id(),
    communityId: uuid("community_id")
      .notNull()
      .references(() => communities.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description"),
    kind: text("kind").$type<PlanKind>().notNull(),
    periodUnit: text("period_unit").$type<PeriodUnit>().notNull(),
    periodCount: integer("period_count").notNull(),
    /** Smallest currency unit. Whole Stars for XTR. */
    amountMinor: integer("amount_minor").notNull(),
    currency: text("currency").notNull(),
    providerRefs: jsonb("provider_refs").$type<Record<string, string>>().notNull().default({}),
    active: boolean("active").notNull().default(true),
    sortOrder: integer("sort_order").notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [
    index("plans_community_idx").on(t.communityId),
    check("plans_amount_positive", sql`${t.amountMinor} > 0`),
    check("plans_period_positive", sql`${t.periodCount} > 0`),
  ],
);

/* ------------------------------------------------------------------ members */

export const members = pgTable("members", {
  id: id(),
  name: text("name"),
  email: text("email"),
  country: text("country"),
  createdAt: createdAt(),
  /** Personal details were erased at the member's request. Payment records stay. */
  erasedAt: ts("erased_at"),
  /** They left everything and want to be erased. We still need their accounts until they are out. */
  eraseRequestedAt: ts("erase_requested_at"),
});

export const identities = pgTable(
  "identities",
  {
    id: id(),
    memberId: uuid("member_id")
      .notNull()
      .references(() => members.id, { onDelete: "cascade" }),
    platform: text("platform").$type<Platform>().notNull(),
    /** Discord user id, Telegram user id, or phone number in E.164 form. */
    externalUserId: text("external_user_id").notNull(),
    username: text("username"),
    accessTokenEnc: text("access_token_enc"),
    refreshTokenEnc: text("refresh_token_enc"),
    tokenExpiresAt: ts("token_expires_at"),
    /** The person opened a chat with the bot, so it may write to them. */
    canMessage: boolean("can_message").notNull().default(false),
    /** When they last wrote to us. WhatsApp allows free text for 24 hours after that. */
    lastInboundAt: ts("last_inbound_at"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("identities_platform_user_idx").on(t.platform, t.externalUserId),
    index("identities_member_idx").on(t.memberId),
  ],
);

export const memberships = pgTable(
  "memberships",
  {
    id: id(),
    communityId: uuid("community_id")
      .notNull()
      .references(() => communities.id, { onDelete: "cascade" }),
    memberId: uuid("member_id")
      .notNull()
      .references(() => members.id),
    identityId: uuid("identity_id")
      .notNull()
      .references(() => identities.id),
    planId: uuid("plan_id").references(() => plans.id, { onDelete: "set null" }),
    paymentAccountId: uuid("payment_account_id").references(() => paymentAccounts.id, {
      onDelete: "set null",
    }),

    /* Worked out from the ledger by decideAccess(). Never set by hand. */
    paidThrough: ts("paid_through"),
    removeAt: ts("remove_at"),
    desired: text("desired").$type<Desired>().notNull().default("out"),
    desiredReason: text("desired_reason").notNull().default("never_paid"),

    /** What the platform last told us. */
    actual: text("actual").$type<Presence>().notNull().default("out"),
    actualCheckedAt: ts("actual_checked_at"),

    autoRenew: boolean("auto_renew").notNull().default(false),
    /** Time of the message that last set `autoRenew`, so an older message cannot undo it. */
    autoRenewChangedAt: ts("auto_renew_changed_at"),
    revokedAt: ts("revoked_at"),
    banned: boolean("banned").notNull().default(false),

    /* What the member agreed to pay. Kept here because the plan can change later. */
    planKind: text("plan_kind").$type<PlanKind>(),
    priceMinor: integer("price_minor"),
    priceCurrency: text("price_currency"),
    periodUnit: text("period_unit").$type<PeriodUnit>(),
    periodCount: integer("period_count"),

    subscriptionId: text("subscription_id"),
    customerId: text("customer_id"),
    authorizationEnc: text("authorization_enc"),
    /** The email the card was saved with. Paystack only charges it with this one, even if theirs changes. */
    billingEmail: text("billing_email"),
    /** Renewal dates are counted from here, so they never drift. */
    billingAnchor: ts("billing_anchor"),
    /** Next time our worker should try to collect a renewal. */
    nextChargeAt: ts("next_charge_at"),
    chargeAttempts: integer("charge_attempts").notNull().default(0),
    lastRenewalError: text("last_renewal_error"),
    paymentUpdateUrl: text("payment_update_url"),

    /** Future charges must be stopped at the provider. Retried until `billingEndedAt` is set. */
    billingEndRequestedAt: ts("billing_end_requested_at"),
    billingEndedAt: ts("billing_ended_at"),
    billingEndRetryAt: ts("billing_end_retry_at"),
    /** Second subscriptions, made by paying twice at the same moment. Ended in the background. */
    extraSubscriptionIds: jsonb("extra_subscription_ids").$type<string[]>().notNull().default([]),
    agreedToTermsAt: ts("agreed_to_terms_at"),

    /** The provider could not be reached for the last check. Removal waits until then at most. */
    holdUntil: ts("hold_until"),
    needsDecision: boolean("needs_decision").notNull().default(false),

    accessAttempts: integer("access_attempts").notNull().default(0),
    nextAccessAttemptAt: ts("next_access_attempt_at"),
    accessErrorCode: text("access_error_code"),
    accessError: text("access_error"),
    /** The member must tap, or the creator must act, before `actual` can change. */
    waitingFor: text("waiting_for").$type<"member" | "creator">(),
    joinUrl: text("join_url"),

    /** Start of the current stay, for "paid but not in". */
    accessGrantedAt: ts("access_granted_at"),
    joinedAt: ts("joined_at"),
    removedAt: ts("removed_at"),
    /** Put back once by the gap check. If they are gone again, they probably left on purpose. */
    restoredAt: ts("restored_at"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("memberships_community_identity_idx").on(t.communityId, t.identityId),
    index("memberships_member_idx").on(t.memberId),
    index("memberships_due_idx").on(t.removeAt).where(sql`${t.actual} <> 'out' or ${t.desired} = 'in'`),
    index("memberships_waiting_in_idx")
      .on(t.communityId)
      .where(sql`${t.desired} = 'in' and ${t.actual} <> 'in'`),
    index("memberships_billing_end_idx")
      .on(t.billingEndRequestedAt)
      .where(sql`${t.billingEndRequestedAt} is not null and ${t.billingEndedAt} is null`),
    index("memberships_charge_idx").on(t.nextChargeAt).where(sql`${t.nextChargeAt} is not null`),
    index("memberships_subscription_idx").on(t.subscriptionId),
  ],
);

/**
 * What we offered before the money moved. A first payment only counts if it matches one of these, so
 * a payment made up elsewhere (for example with a public key and a smaller amount) gives no access.
 */
export const checkouts = pgTable(
  "checkouts",
  {
    id: id(),
    membershipId: uuid("membership_id")
      .notNull()
      .references(() => memberships.id, { onDelete: "cascade" }),
    planId: uuid("plan_id")
      .notNull()
      .references(() => plans.id, { onDelete: "cascade" }),
    paymentAccountId: uuid("payment_account_id")
      .notNull()
      .references(() => paymentAccounts.id, { onDelete: "cascade" }),
    reference: text("reference"),
    url: text("url"),
    email: text("email"),
    kind: text("kind").$type<PlanKind>().notNull(),
    periodUnit: text("period_unit").$type<PeriodUnit>().notNull(),
    periodCount: integer("period_count").notNull(),
    amountMinor: integer("amount_minor").notNull(),
    currency: text("currency").notNull(),
    completedAt: ts("completed_at"),
    createdAt: createdAt(),
  },
  (t) => [index("checkouts_membership_idx").on(t.membershipId, t.createdAt)],
);

/** Where each person is in a conversation with a Telegram bot. */
export const botStates = pgTable(
  "bot_states",
  {
    botId: text("bot_id").notNull(),
    userId: text("user_id").notNull(),
    state: jsonb("state").$type<Record<string, unknown>>().notNull(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.botId, t.userId] })],
);

/** The ledger. One row per charge or grant. */
export const payments = pgTable(
  "payments",
  {
    id: id(),
    membershipId: uuid("membership_id")
      .notNull()
      .references(() => memberships.id),
    communityId: uuid("community_id")
      .notNull()
      .references(() => communities.id),
    planId: uuid("plan_id").references(() => plans.id, { onDelete: "set null" }),
    /** `manual` is a gift, an extension, or an imported end date. */
    provider: text("provider").$type<Provider | "manual">().notNull(),
    /** Payment account id, or `manual`. Part of the unique key. */
    accountKey: text("account_key").notNull(),
    providerPaymentId: text("provider_payment_id").notNull(),
    kind: text("kind").$type<"first" | "renewal" | "fixed" | "grant" | "import">().notNull(),
    status: text("status").$type<LedgerStatus>().notNull().default("succeeded"),
    amountMinor: integer("amount_minor").notNull(),
    amountRefundedMinor: integer("amount_refunded_minor").notNull().default(0),
    currency: text("currency").notNull(),
    periodStart: ts("period_start").notNull(),
    periodEnd: ts("period_end").notNull(),
    occurredAt: ts("occurred_at").notNull(),
    statusChangedAt: ts("status_changed_at"),
    note: text("note"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("payments_provider_payment_idx").on(t.provider, t.accountKey, t.providerPaymentId),
    index("payments_membership_idx").on(t.membershipId),
    index("payments_community_time_idx").on(t.communityId, t.occurredAt),
  ],
);

/** Every message a provider or platform sent us. Saved first, processed after. */
export const providerEvents = pgTable(
  "provider_events",
  {
    id: id(),
    /** A payment provider, `telegram`, `whatsapp`, or `stripe_platform`. */
    source: text("source").notNull(),
    accountKey: text("account_key").notNull(),
    eventId: text("event_id").notNull(),
    eventType: text("event_type").notNull(),
    payload: jsonb("payload").notNull(),
    receivedAt: ts("received_at").notNull().defaultNow(),
    processedAt: ts("processed_at"),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: ts("next_attempt_at"),
    lastError: text("last_error"),
  },
  (t) => [
    uniqueIndex("provider_events_unique_idx").on(t.source, t.accountKey, t.eventId),
    index("provider_events_open_idx").on(t.receivedAt).where(sql`${t.processedAt} is null`),
  ],
);

/** Refunds and disputes that arrived before the payment they belong to. */
export const pendingAdjustments = pgTable(
  "pending_adjustments",
  {
    provider: text("provider").$type<Provider>().notNull(),
    accountKey: text("account_key").notNull(),
    providerPaymentId: text("provider_payment_id").notNull(),
    kind: text("kind").$type<"refund" | "dispute">().notNull(),
    data: jsonb("data").$type<Record<string, unknown>>().notNull(),
    occurredAt: ts("occurred_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.provider, t.accountKey, t.providerPaymentId, t.kind] })],
);

/* ---------------------------------------------------- exemptions and checks */

export const exemptions = pgTable(
  "exemptions",
  {
    id: id(),
    communityId: uuid("community_id")
      .notNull()
      .references(() => communities.id, { onDelete: "cascade" }),
    externalUserId: text("external_user_id").notNull(),
    label: text("label"),
    kind: text("kind").$type<"staff" | "bot" | "guest" | "gift">().notNull(),
    endsAt: ts("ends_at"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("exemptions_unique_idx").on(t.communityId, t.externalUserId)],
);

/** Accounts we have seen inside. Needed on Telegram, where bots cannot list members. */
export const observedMembers = pgTable(
  "observed_members",
  {
    communityId: uuid("community_id")
      .notNull()
      .references(() => communities.id, { onDelete: "cascade" }),
    externalUserId: text("external_user_id").notNull(),
    displayName: text("display_name"),
    isBot: boolean("is_bot").notNull().default(false),
    isProtected: boolean("is_protected").notNull().default(false),
    presence: text("presence").$type<Presence>().notNull(),
    seenAt: ts("seen_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.communityId, t.externalUserId] })],
);

export type GapRunStatus =
  "running" | "clean" | "applied" | "report_only" | "needs_approval" | "approved" | "dismissed" | "failed";

export const gapRuns = pgTable(
  "gap_runs",
  {
    id: id(),
    communityId: uuid("community_id")
      .notNull()
      .references(() => communities.id, { onDelete: "cascade" }),
    status: text("status").$type<GapRunStatus>().notNull().default("running"),
    startedAt: ts("started_at").notNull().defaultNow(),
    finishedAt: ts("finished_at"),
    checkedCount: integer("checked_count").notNull().default(0),
    platformCount: integer("platform_count"),
    /** Telegram: people inside that the bot has never seen. */
    unknownCount: integer("unknown_count").notNull().default(0),
    toRemove: jsonb("to_remove")
      .$type<{ externalUserId: string; membershipId: string | null; displayName?: string }[]>()
      .notNull()
      .default([]),
    /** People of `toRemove` the creator already looked at and left inside. They stay counted, quietly. */
    leftInside: jsonb("left_inside").$type<string[]>().notNull().default([]),
    toAdd: jsonb("to_add").$type<{ externalUserId: string; membershipId: string }[]>().notNull().default([]),
    removedCount: integer("removed_count").notNull().default(0),
    error: text("error"),
  },
  (t) => [index("gap_runs_community_idx").on(t.communityId, t.startedAt)],
);

/** Existing members uploaded by the creator, waiting to be claimed. */
export const importRows = pgTable(
  "import_rows",
  {
    id: id(),
    communityId: uuid("community_id")
      .notNull()
      .references(() => communities.id, { onDelete: "cascade" }),
    email: text("email"),
    name: text("name"),
    externalUserId: text("external_user_id"),
    username: text("username"),
    paidUntil: ts("paid_until").notNull(),
    claimTokenHash: text("claim_token_hash").unique(),
    membershipId: uuid("membership_id").references(() => memberships.id, { onDelete: "set null" }),
    claimedAt: ts("claimed_at"),
    createdAt: createdAt(),
  },
  (t) => [
    index("import_rows_community_idx").on(t.communityId),
    uniqueIndex("import_rows_email_idx").on(t.communityId, t.email),
    uniqueIndex("import_rows_account_idx").on(t.communityId, t.externalUserId).where(sql`${t.email} is null`),
  ],
);

/** WhatsApp: things only the creator can tap. */
export const manualTasks = pgTable(
  "manual_tasks",
  {
    id: id(),
    communityId: uuid("community_id")
      .notNull()
      .references(() => communities.id, { onDelete: "cascade" }),
    membershipId: uuid("membership_id")
      .notNull()
      .references(() => memberships.id, { onDelete: "cascade" }),
    kind: text("kind").$type<"approve" | "remove">().notNull(),
    dueAt: ts("due_at").notNull(),
    doneAt: ts("done_at"),
    /** Closed because the membership changed before anybody acted. */
    canceledAt: ts("canceled_at"),
    remindedAt: ts("reminded_at"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("manual_tasks_open_idx")
      .on(t.membershipId, t.kind)
      .where(sql`${t.doneAt} is null and ${t.canceledAt} is null`),
    index("manual_tasks_community_idx").on(t.communityId),
  ],
);

/* ------------------------------------------------------- messages and record */

export const notifications = pgTable(
  "notifications",
  {
    id: id(),
    /** The same key is never sent twice. */
    dedupeKey: text("dedupe_key").notNull().unique(),
    kind: text("kind").notNull(),
    membershipId: uuid("membership_id").references(() => memberships.id, { onDelete: "cascade" }),
    creatorId: uuid("creator_id").references(() => creators.id, { onDelete: "cascade" }),
    channel: text("channel"),
    status: text("status").$type<"pending" | "sent" | "failed" | "skipped">().notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    error: text("error"),
    data: jsonb("data").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: createdAt(),
    sentAt: ts("sent_at"),
  },
  (t) => [index("notifications_open_idx").on(t.createdAt).where(sql`${t.status} = 'pending'`)],
);

export const auditLog = pgTable(
  "audit_log",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    at: ts("at").notNull().defaultNow(),
    communityId: uuid("community_id").references(() => communities.id, { onDelete: "cascade" }),
    membershipId: uuid("membership_id").references(() => memberships.id, { onDelete: "set null" }),
    actor: text("actor").$type<"system" | "creator" | "member" | "provider">().notNull(),
    action: text("action").notNull(),
    reason: text("reason"),
    detail: jsonb("detail").$type<Record<string, unknown>>().notNull().default({}),
  },
  (t) => [
    index("audit_log_community_idx").on(t.communityId, t.at),
    index("audit_log_membership_idx").on(t.membershipId, t.at),
  ],
);

/** The worker and scheduled jobs write here, so a stopped worker can be noticed. */
export const heartbeats = pgTable("heartbeats", {
  name: text("name").primaryKey(),
  at: ts("at").notNull(),
  detail: jsonb("detail").$type<Record<string, unknown>>().notNull().default({}),
});
