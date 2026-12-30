import type { VerifiedWebhook } from "@rho/core";
import { PermanentError } from "@rho/core";
import type Stripe from "stripe";
import { verifyStripeEvent } from "./stripe.ts";
import {
  createStripeClient,
  fromUnix,
  guard,
  guardOrNull,
  idOf,
  readEventRef,
  shortHash,
} from "./stripe-client.ts";

export interface StripePlatformBillingOptions {
  secretKey: string;
  /** Signing secret of the webhook endpoint for our own account, not the Connect one. */
  webhookSecret: string;
  /** The monthly price creators pay us. */
  priceId: string;
  apiBase?: string;
  now?: () => Date;
  timeoutMs?: number;
}

export interface CreatorBillingUpdate {
  creatorId: string;
  status: "trialing" | "active" | "past_due" | "canceled";
  customerId: string;
  subscriptionId: string;
  occurredAt: Date;
}

/** Switch these on for our own webhook endpoint. */
export const STRIPE_PLATFORM_EVENTS = [
  "checkout.session.completed",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "customer.subscription.paused",
  "customer.subscription.resumed",
  "invoice.paid",
  "invoice.payment_failed",
] as const;

/** The flat monthly fee creators pay us, on our own Stripe account. */
export class StripePlatformBilling {
  readonly #stripe: Stripe;
  readonly #webhookSecret: string;
  readonly #priceId: string;
  readonly #now: () => Date;

  constructor(opts: StripePlatformBillingOptions) {
    this.#stripe = createStripeClient(opts);
    this.#webhookSecret = opts.webhookSecret;
    this.#priceId = opts.priceId;
    this.#now = opts.now ?? (() => new Date());
  }

  /** What creators pay each month. Null when the price is not a plain monthly amount. */
  async getMonthlyPrice(): Promise<{ amountMinor: number; currency: string } | null> {
    const price = await guard(() => this.#stripe.prices.retrieve(this.#priceId));
    const { interval, interval_count } = price.recurring ?? {};
    if (price.unit_amount === null || interval !== "month" || interval_count !== 1) return null;
    return { amountMinor: price.unit_amount, currency: price.currency.toUpperCase() };
  }

  async createCheckout(input: {
    creatorId: string;
    email: string;
    customerId?: string | null;
    successUrl: string;
    cancelUrl: string;
  }): Promise<{ url: string; reference: string }> {
    const metadata = { creator_id: input.creatorId };
    const params: Stripe.Checkout.SessionCreateParams = {
      mode: "subscription",
      line_items: [{ price: this.#priceId, quantity: 1 }],
      client_reference_id: input.creatorId,
      metadata,
      subscription_data: { metadata },
      success_url: input.successUrl,
      cancel_url: input.cancelUrl,
      ...(input.customerId ? { customer: input.customerId } : { customer_email: input.email }),
    };
    const key = `rho-fee-${input.creatorId}-${shortHash(JSON.stringify(params))}`;
    return guard(async () => {
      let session = await this.#stripe.checkout.sessions.create(params, { idempotencyKey: key });
      if (session.lastResponse.headers["idempotent-replayed"] === "true") {
        const current = await this.#stripe.checkout.sessions.retrieve(session.id);
        // Already used: start a fresh page, still the same one for everybody pressing right now.
        session =
          current.status === "open"
            ? current
            : await this.#stripe.checkout.sessions.create(params, {
                idempotencyKey: `${key}-${Math.floor(this.#now().getTime() / 60_000)}`,
              });
      }
      if (!session.url)
        throw new PermanentError("stripe_no_url", "Stripe did not give us a payment page. Try again.");
      return { url: session.url, reference: session.id };
    });
  }

  /** Stripe's own page for changing the card, seeing invoices and cancelling. */
  async createPortalUrl(input: { customerId: string; returnUrl: string }): Promise<string> {
    const session = await guard(() =>
      this.#stripe.billingPortal.sessions.create({ customer: input.customerId, return_url: input.returnUrl }),
    );
    return session.url;
  }

  /** Checks the signature. Does not use the network, so the message can be saved first. */
  parseWebhook(rawBody: string, headers: Headers): VerifiedWebhook {
    const event = verifyStripeEvent(this.#stripe, rawBody, headers, this.#webhookSecret, this.#now());
    return { eventId: event.id, eventType: event.type, accountExternalId: event.account, payload: event };
  }

  /** Reads the subscription from Stripe and says where the creator stands. Null when nothing changed. */
  async resolveUpdate(webhook: VerifiedWebhook): Promise<CreatorBillingUpdate | null> {
    const event = readEventRef(webhook.payload);
    if (!event || webhook.accountExternalId) return null;
    const subscriptionId = await this.#subscriptionIdOf(event.type, event.objectId);
    const sub = subscriptionId
      ? await guardOrNull(() => this.#stripe.subscriptions.retrieve(subscriptionId))
      : null;
    const creatorId = sub?.metadata.creator_id;
    const customerId = idOf(sub?.customer);
    const status = sub ? statusOf(sub.status) : null;
    if (!sub || !creatorId || !customerId || !status) return null;
    return { creatorId, status, customerId, subscriptionId: sub.id, occurredAt: fromUnix(event.created) };
  }

  async #subscriptionIdOf(type: string, objectId: string): Promise<string | undefined> {
    if (type.startsWith("customer.subscription.")) return objectId;
    if (type === "checkout.session.completed")
      return idOf((await guardOrNull(() => this.#stripe.checkout.sessions.retrieve(objectId)))?.subscription);
    if (type === "invoice.paid" || type === "invoice.payment_failed")
      return idOf(
        (await guardOrNull(() => this.#stripe.invoices.retrieve(objectId)))?.parent?.subscription_details
          ?.subscription,
      );
    return undefined;
  }
}

function statusOf(status: Stripe.Subscription.Status): CreatorBillingUpdate["status"] | null {
  switch (status) {
    case "trialing":
      return "trialing";
    case "active":
      return "active";
    case "canceled":
      return "canceled";
    case "past_due":
    case "unpaid":
    case "paused":
      return "past_due";
    case "incomplete_expired":
      return "canceled";
    default:
      // "incomplete": the first payment has not gone through yet.
      return null;
  }
}
