import { timingSafeEqual } from "node:crypto";
import {
  type AccountCheck,
  type CheckoutRequest,
  type CheckoutResult,
  DAY,
  type DomainEvent,
  InvalidSignatureError,
  type MembershipBillingRef,
  type PaymentAccountRef,
  type PaymentProvider,
  PermanentError,
  type PlanRef,
  type RenewalRequest,
  type RenewalResult,
  STARS_MAX_SUBSCRIPTION_PRICE,
  STARS_SUBSCRIPTION_SECONDS,
  type SubscriptionSnapshot,
  type VerifiedWebhook,
} from "@rho/core";
import { StarsApi, StarsRefusal, type TgPaymentUpdate, type TgStarTransaction } from "./stars-api.ts";
import { StarsHistory } from "./stars-history.ts";
import { decodeInvoicePayload, encodeInvoicePayload } from "./stars-payload.ts";

export { decodeInvoicePayload, encodeInvoicePayload, type InvoicePayload } from "./stars-payload.ts";

export interface StarsProviderOptions {
  apiRoot?: string;
  now?: () => Date;
  timeoutMs?: number;
  /**
   * Finds the secret that was given to setWebhook for this bot (`bots.webhook_secret`). It is not the
   * bot token. Can be left out when every verifyWebhook call passes `secretToken` instead.
   */
  webhookSecretFor?: (account: PaymentAccountRef) => string | null | Promise<string | null>;
}

type Payment = Extract<DomainEvent, { type: "payment.succeeded" }>;

/** One 30-day subscription, plus room for a renewal that came in late. */
const SNAPSHOT_DAYS = 35;

/**
 * Telegram Stars. The money goes to the bot that made the invoice, so `account.secret` is the token
 * of the creator's own bot. Telegram charges renewals itself, every 30 days.
 *
 * `subscriptionId` is the charge id of the FIRST payment of a subscription: that is the one Telegram
 * wants for turning renewal on or off. Renewals have their own charge ids, so their events leave
 * `subscriptionId` out and the saved one must be kept.
 */
export class StarsProvider implements PaymentProvider {
  readonly id = "stars" as const;
  readonly selfManagedRenewals = false;
  readonly #api: StarsApi;
  readonly #history: StarsHistory;
  readonly #now: () => Date;
  readonly #webhookSecretFor: StarsProviderOptions["webhookSecretFor"];

  constructor(opts: StarsProviderOptions = {}) {
    this.#api = new StarsApi(opts);
    this.#history = new StarsHistory(this.#api);
    this.#now = opts.now ?? (() => new Date());
    this.#webhookSecretFor = opts.webhookSecretFor;
  }

  async checkAccount(account: PaymentAccountRef): Promise<AccountCheck> {
    try {
      const me = await this.#api.call(account.secret, "getMe", {});
      if (String(me.id) !== account.externalId)
        return { ok: false, problems: ["This token belongs to a different bot. Connect the bot again."] };
      return { ok: true, defaultCurrency: "XTR", problems: [] };
    } catch (err) {
      if (err instanceof PermanentError) return { ok: false, problems: [err.userMessage] };
      throw err;
    }
  }

  async createCheckout(req: CheckoutRequest): Promise<CheckoutResult> {
    const { plan } = req;
    checkPlan(plan);
    const payload = encodeInvoicePayload({
      membershipId: req.membershipId,
      planId: plan.id,
      issuedAt: this.#now(),
    });
    const url = await this.#api.call(req.account.secret, "createInvoiceLink", {
      title: cut(plan.name, 32),
      description: cut(plan.description || `${plan.name}, ${req.communityName}`, 255),
      payload,
      provider_token: "",
      currency: "XTR",
      prices: [{ label: cut(plan.name, 32), amount: plan.amountMinor }],
      ...(plan.kind === "renewing" ? { subscription_period: STARS_SUBSCRIPTION_SECONDS } : {}),
    });
    return { url, reference: payload };
  }

  /** Telegram does not sign messages. It repeats the secret we gave it, in a header. */
  async verifyWebhook(
    rawBody: string,
    headers: Headers,
    account?: PaymentAccountRef,
    opts: { secretToken?: string } = {},
  ): Promise<VerifiedWebhook> {
    const expected = opts.secretToken ?? (account && (await this.#webhookSecretFor?.(account)));
    const given = headers.get("x-telegram-bot-api-secret-token");
    if (!expected || !given || !sameSecret(given, expected)) throw new InvalidSignatureError("Telegram");
    const update = readJson(rawBody);
    if (!isUpdate(update)) throw new PermanentError("not_an_update", "This is not a Telegram update.");
    return {
      eventId: String(update.update_id),
      eventType: eventTypeOf(update),
      ...(account ? { accountExternalId: account.externalId } : {}),
      payload: update,
    };
  }

  /**
   * Does not ask Telegram again: `successful_payment` is Telegram's own proof of payment, the secret
   * was checked, and it holds the exact end date, which the transaction list does not.
   */
  async toDomainEvents(webhook: VerifiedWebhook, _account: PaymentAccountRef): Promise<DomainEvent[]> {
    if (!isUpdate(webhook.payload)) return [];
    const { message, subscription } = webhook.payload;

    if (message?.successful_payment) {
      const p = message.successful_payment;
      const invoice = decodeInvoicePayload(p.invoice_payload);
      if (!invoice || p.currency !== "XTR") return [];
      const occurredAt = fromUnix(message.date);
      const recurring = p.is_recurring === true || p.subscription_expiration_date !== undefined;
      const first = recurring && p.is_first_recurring === true;
      return [
        {
          type: "payment.succeeded",
          provider: "stars",
          providerPaymentId: p.telegram_payment_charge_id,
          membershipId: invoice.membershipId,
          planId: invoice.planId,
          amountMinor: p.total_amount,
          currency: "XTR",
          kind: !recurring ? "fixed" : first ? "first" : "renewal",
          ...(p.subscription_expiration_date !== undefined
            ? { periodStart: occurredAt, periodEnd: fromUnix(p.subscription_expiration_date) }
            : {}),
          ...(first ? { subscriptionId: p.telegram_payment_charge_id } : {}),
          // In a private chat the chat id is the person's own id.
          customerId: String(message.from?.id ?? message.chat.id),
          occurredAt,
        },
      ];
    }

    if (message?.refunded_payment) {
      const p = message.refunded_payment;
      if (!decodeInvoicePayload(p.invoice_payload)) return [];
      return [
        {
          type: "payment.refunded",
          provider: "stars",
          providerPaymentId: p.telegram_payment_charge_id,
          amountRefundedMinor: p.total_amount,
          full: true,
          occurredAt: fromUnix(message.date),
        },
      ];
    }

    if (subscription) {
      const invoice = decodeInvoicePayload(subscription.invoice_payload);
      if (!invoice) return [];
      // This update carries no date.
      const base = {
        provider: "stars",
        membershipId: invoice.membershipId,
        occurredAt: this.#now(),
      } as const;
      switch (subscription.state) {
        case "canceled":
          return [{ type: "subscription.changed", autoRenew: false, ...base }];
        case "active":
          return [{ type: "subscription.changed", autoRenew: true, ...base }];
        case "failed":
          return [
            { type: "renewal.failed", reason: "There were not enough Stars for the renewal.", ...base },
          ];
      }
    }
    return [];
  }

  /**
   * Built from the bot's Star transactions, because Telegram has no call to look up a subscription.
   * Two limits: `autoRenew` is only a guess (true while a paid subscription period is running, even if
   * the member turned renewal off), and payments older than 35 days are left out.
   */
  async getSnapshot(ref: MembershipBillingRef): Promise<SubscriptionSnapshot> {
    const now = this.#now();
    const rows = await this.#rows(ref.account, new Date(now.getTime() - SNAPSHOT_DAYS * DAY));
    const refunded = new Set(rows.filter(isRefund).map((t) => t.id));
    const payments = rows
      .map(toPayment)
      .filter(
        (p): p is Payment => p?.membershipId === ref.membershipId && !refunded.has(p.providerPaymentId),
      );
    const ends = payments.flatMap((p) => (p.periodEnd ? [p.periodEnd.getTime()] : []));
    if (ends.length === 0) return { state: "unknown", autoRenew: false, payments };
    const active = Math.max(...ends) > now.getTime();
    return { state: active ? "active" : "ended", autoRenew: active, payments };
  }

  /** Only Telegram can charge Stars. This looks whether it already did. */
  async collectRenewal(req: RenewalRequest): Promise<RenewalResult> {
    const { state, payments } = await this.getSnapshot(req);
    const latest = payments.filter((p) => p.periodEnd).at(-1);
    if (state === "active" && latest) return { ok: true, event: latest };
    return {
      ok: false,
      pending: false,
      reason: "Telegram collects Stars renewals by itself and has not received one for this period.",
    };
  }

  /**
   * Turning it on only allows the member to switch renewal back on in Telegram. When they do, a
   * `subscription` update with the state "active" arrives.
   */
  async setAutoRenew(ref: MembershipBillingRef, autoRenew: boolean): Promise<void> {
    const changed = await this.#editSubscription(ref, !autoRenew);
    if (!changed && autoRenew)
      throw new PermanentError(
        "subscription_ended",
        "This subscription has ended. Buy the plan again to continue.",
      );
  }

  async endSubscription(ref: MembershipBillingRef): Promise<void> {
    await this.#editSubscription(ref, true);
  }

  async refund(ref: MembershipBillingRef, providerPaymentId: string): Promise<void> {
    const user_id = this.#userId(ref);
    try {
      await this.#api.call(ref.account.secret, "refundStarPayment", {
        user_id,
        telegram_payment_charge_id: providerPaymentId,
      });
    } catch (err) {
      if (err instanceof StarsRefusal && /ALREADY_REFUNDED/i.test(err.description)) return;
      throw err;
    }
  }

  async *listRecentEvents(account: PaymentAccountRef, since: Date): AsyncIterable<DomainEvent> {
    for (const row of await this.#rows(account, since)) {
      const payment = toPayment(row);
      if (payment) yield payment;
      else if (isRefund(row) && decodeInvoicePayload(row.receiver?.invoice_payload ?? ""))
        yield {
          type: "payment.refunded",
          provider: "stars",
          providerPaymentId: row.id,
          amountRefundedMinor: Math.abs(row.amount),
          full: true,
          occurredAt: fromUnix(row.date),
        };
    }
  }

  #rows(account: PaymentAccountRef, since: Date): Promise<TgStarTransaction[]> {
    return this.#history.since(account.externalId, account.secret, since);
  }

  /** False when there was no running subscription to change, so nothing can be charged any more. */
  async #editSubscription(ref: MembershipBillingRef, canceled: boolean): Promise<boolean> {
    const user_id = this.#userId(ref);
    let refusal: StarsRefusal | null = null;
    const tryWith = async (chargeId: string): Promise<boolean> => {
      try {
        await this.#api.call(ref.account.secret, "editUserStarSubscription", {
          user_id,
          telegram_payment_charge_id: chargeId,
          is_canceled: canceled,
        });
        return true;
      } catch (err) {
        if (!(err instanceof StarsRefusal) || err.code === "bot_token_invalid") throw err;
        if (/ALREADY|NOT_MODIFIED/i.test(err.description)) return true;
        refusal = err;
        return false;
      }
    };
    if (ref.subscriptionId && (await tryWith(ref.subscriptionId))) return true;

    // Refused. Either it already ended, or we hold the wrong id. Telegram's own list tells which.
    const { state, payments } = await this.getSnapshot(ref);
    if (state !== "active") return false;
    const others = new Set(payments.filter((p) => p.periodEnd).map((p) => p.providerPaymentId));
    const first = await this.#firstPaymentId(ref);
    for (const id of new Set([...(first ? [first] : []), ...others]))
      if (id !== ref.subscriptionId && (await tryWith(id))) return true;
    throw (
      refusal ?? new PermanentError("subscription_not_found", "Telegram does not know this subscription.")
    );
  }

  /** Reads the whole history, so it is only used when the saved id does not work. */
  async #firstPaymentId(ref: MembershipBillingRef): Promise<string | null> {
    const mine = (await this.#rows(ref.account, new Date(0)))
      .map(toPayment)
      .filter((p) => p?.membershipId === ref.membershipId && p.kind === "first");
    return mine.at(-1)?.providerPaymentId ?? null;
  }

  #userId(ref: MembershipBillingRef): number {
    // The membership may have moved to another account since. Telegram wants the one that paid.
    const id = Number(ref.customerId ?? ref.externalUserId ?? Number.NaN);
    if (Number.isSafeInteger(id) && id > 0) return id;
    throw new PermanentError("telegram_user_missing", "We do not know which Telegram account paid.");
  }
}

/* -------------------------------------------------------------------- helpers */

function checkPlan(plan: PlanRef): void {
  const refuse = (code: string, message: string) => {
    throw new PermanentError(code, message);
  };
  if (plan.currency.toUpperCase() !== "XTR")
    refuse("wrong_currency", "Plans for Telegram must be priced in Telegram Stars.");
  if (!Number.isSafeInteger(plan.amountMinor) || plan.amountMinor < 1)
    refuse("bad_price", "The price must be a whole number of Stars, at least 1.");
  if (plan.kind !== "renewing") return;
  if (plan.period.unit !== "day" || plan.period.count * (DAY / 1000) !== STARS_SUBSCRIPTION_SECONDS)
    refuse(
      "bad_period",
      "Telegram plans that renew must be exactly 30 days. Use a one-time plan for longer.",
    );
  if (plan.amountMinor > STARS_MAX_SUBSCRIPTION_PRICE)
    refuse("price_too_high", "Telegram plans that renew can cost at most 10,000 Stars.");
}

/** Null for anything that is not a payment of one of our invoices. */
function toPayment(row: TgStarTransaction): Payment | null {
  const from = row.source;
  if (from?.type !== "user" || from.transaction_type !== "invoice_payment") return null;
  const invoice = decodeInvoicePayload(from.invoice_payload ?? "");
  if (!invoice) return null;
  const occurredAt = fromUnix(row.date);
  const period = from.subscription_period;
  // The list does not say which payment was the first. A renewal is always at least 30 days younger
  // than its invoice, and nobody waits that long to pay a new one.
  const renewal = occurredAt.getTime() - invoice.issuedAt.getTime() > 29 * DAY;
  return {
    type: "payment.succeeded",
    provider: "stars",
    providerPaymentId: row.id,
    membershipId: invoice.membershipId,
    planId: invoice.planId,
    amountMinor: row.amount,
    currency: "XTR",
    kind: !period ? "fixed" : renewal ? "renewal" : "first",
    ...(period ? { periodStart: occurredAt, periodEnd: new Date(occurredAt.getTime() + period * 1000) } : {}),
    ...(period && !renewal ? { subscriptionId: row.id } : {}),
    ...(from.user ? { customerId: String(from.user.id) } : {}),
    occurredAt,
  };
}

function isRefund(row: TgStarTransaction): boolean {
  return row.receiver?.type === "user" && row.receiver.transaction_type === "invoice_payment";
}

function fromUnix(seconds: number): Date {
  return new Date(seconds * 1000);
}

function cut(text: string, max: number): string {
  const chars = [...text.trim()];
  if (chars.length <= max) return chars.join("");
  return `${chars.slice(0, max - 1).join("")}…`;
}

function sameSecret(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function readJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function isUpdate(value: unknown): value is TgPaymentUpdate {
  return (
    typeof value === "object" && value !== null && "update_id" in value && typeof value.update_id === "number"
  );
}

function eventTypeOf(update: TgPaymentUpdate): string {
  if (update.message?.successful_payment) return "successful_payment";
  if (update.message?.refunded_payment) return "refunded_payment";
  return Object.keys(update).find((key) => key !== "update_id") ?? "unknown";
}
