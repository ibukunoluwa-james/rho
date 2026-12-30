import type {
  AccountCheck,
  CheckoutRequest,
  CheckoutResult,
  DomainEvent,
  MembershipBillingRef,
  PaymentAccountRef,
  PaymentProvider,
  PlanRef,
  RenewalRequest,
  RenewalResult,
  SubscriptionSnapshot,
  VerifiedWebhook,
} from "@rho/core";
import { InvalidSignatureError, PermanentError } from "@rho/core";
import Stripe from "stripe";
import {
  createStripeClient,
  fromStripeAmount,
  fromUnix,
  guard,
  guardOrNull,
  idOf,
  isMissing,
  messageOf,
  readEventRef,
  type StripeEventRef,
  shortHash,
  toRhoError,
  toStripeAmount,
} from "./stripe-client.ts";
import { describeAccount } from "./stripe-connect.ts";

export interface StripeProviderOptions {
  /** Our platform's secret key. Creators' accounts are reached through it with Connect. */
  secretKey: string;
  /** Signing secret of the webhook endpoint that listens to connected accounts. */
  connectWebhookSecret: string;
  apiBase?: string;
  now?: () => Date;
  timeoutMs?: number;
}

/** Switch these on for the Connect webhook endpoint. Stripe allows 20 types per events query. */
export const STRIPE_CONNECT_EVENTS = [
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed",
  "invoice.paid",
  "invoice.payment_failed",
  "invoice.payment_action_required",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "customer.subscription.paused",
  "customer.subscription.resumed",
  "charge.refunded",
  "charge.dispute.created",
  "charge.dispute.updated",
  "charge.dispute.closed",
  "charge.dispute.funds_withdrawn",
  "charge.dispute.funds_reinstated",
] as const;

type Payment = Extract<DomainEvent, { type: "payment.succeeded" }>;
type OnAccount = { stripeAccount: string };

const LIVE = new Set<string>(["active", "trialing", "past_due"]);
/** Stripe refuses a free period that ends more than two years from now. */
const LONGEST_FREE_DAYS = 730;
const FINISHED = new Set<string>(["canceled", "incomplete_expired"]);

export class StripeProvider implements PaymentProvider {
  readonly id = "stripe" as const;
  readonly selfManagedRenewals = false;
  readonly #stripe: Stripe;
  readonly #webhookSecret: string;
  readonly #now: () => Date;

  constructor(opts: StripeProviderOptions) {
    this.#stripe = createStripeClient(opts);
    this.#webhookSecret = opts.connectWebhookSecret;
    this.#now = opts.now ?? (() => new Date());
  }

  /* --------------------------------------------------------------- connecting */

  /**
   * Opens a Stripe account that belongs to the creator: they get the full Stripe dashboard, pay
   * Stripe's fees, and answer for their own refunds and disputes. Pass `creatorId` so that asking
   * twice within a day gives the same account.
   */
  async createConnectedAccount(input: {
    email: string;
    country: string;
    creatorId?: string;
  }): Promise<{ accountId: string }> {
    const account = await guard(() =>
      this.#stripe.accounts.create(
        {
          email: input.email,
          country: input.country.toUpperCase(),
          controller: {
            fees: { payer: "account" },
            losses: { payments: "stripe" },
            requirement_collection: "stripe",
            stripe_dashboard: { type: "full" },
          },
          ...(input.creatorId ? { metadata: { creator_id: input.creatorId } } : {}),
        },
        input.creatorId
          ? { idempotencyKey: `rho-account-${input.creatorId}-${shortHash(input.email, input.country)}` }
          : undefined,
      ),
    );
    return { accountId: account.id };
  }

  /** The link works once and for a few minutes. Stripe sends people to `refreshUrl` if it has expired. */
  async createOnboardingLink(
    accountId: string,
    urls: { returnUrl: string; refreshUrl: string },
  ): Promise<{ url: string; expiresAt: Date }> {
    const link = await guard(() =>
      this.#stripe.accountLinks.create({
        account: accountId,
        type: "account_onboarding",
        return_url: urls.returnUrl,
        refresh_url: urls.refreshUrl,
      }),
    );
    return { url: link.url, expiresAt: fromUnix(link.expires_at) };
  }

  async checkAccount(account: PaymentAccountRef): Promise<AccountCheck> {
    try {
      return describeAccount(await guard(() => this.#stripe.accounts.retrieve(account.externalId)));
    } catch (err) {
      if (
        err instanceof PermanentError &&
        (err.code === "stripe_account_disconnected" || err.code === "stripe_resource_missing")
      )
        return { ok: false, problems: ["This Stripe account is not connected. Connect it again."] };
      throw err;
    }
  }

  /* ----------------------------------------------------------------- checkout */

  async createCheckout(req: CheckoutRequest): Promise<CheckoutResult> {
    const on = onAccount(req.account);
    let refs = await this.#ensurePrice(req, on);
    let customer = req.customer.existingId ?? undefined;
    for (let attempt = 0; ; attempt++) {
      try {
        const session = await this.#openSession(req, refs, customer, on);
        if (!session.url)
          throw new PermanentError("stripe_no_url", "Stripe did not give us a payment page. Try again.");
        return { url: session.url, reference: session.id, providerRefs: refs };
      } catch (err) {
        if (attempt < 2 && err instanceof Stripe.errors.StripeInvalidRequestError) {
          // The creator deleted the customer or archived the price in their own dashboard.
          if (customer && err.param === "customer") {
            customer = undefined;
            continue;
          }
          if (
            err.param?.startsWith("line_items") &&
            (isMissing(err) || /inactive|not active/i.test(err.message))
          ) {
            refs = await this.#createPrice(req, on, refs.priceId);
            continue;
          }
        }
        throw toRhoError(err);
      }
    }
  }

  /** Pressing the button twice gives the same page, so nobody ends up with two subscriptions. */
  async #openSession(
    req: CheckoutRequest,
    refs: Record<string, string>,
    customer: string | undefined,
    on: OnAccount,
  ) {
    const metadata = { membership_id: req.membershipId, plan_id: req.plan.id };
    const renewing = req.plan.kind === "renewing";
    const params: Stripe.Checkout.SessionCreateParams = {
      mode: renewing ? "subscription" : "payment",
      line_items: [{ price: refs.priceId, quantity: 1 }],
      client_reference_id: req.membershipId,
      metadata,
      success_url: req.successUrl,
      cancel_url: req.cancelUrl,
      ...(renewing ? { subscription_data: { metadata } } : { payment_intent_data: { metadata } }),
    };
    if (customer) params.customer = customer;
    else {
      if (req.customer.email) params.customer_email = req.customer.email;
      // Keeps a customer for one-off passes too, so their payments can be found again later.
      if (!renewing) params.customer_creation = "always";
    }
    const key = `rho-checkout-${req.membershipId}-${shortHash(JSON.stringify(params))}`;
    let idempotencyKey = key;
    for (let i = 0; i < 20; i++) {
      const session = await this.#stripe.checkout.sessions.create(params, { ...on, idempotencyKey });
      if (session.lastResponse.headers["idempotent-replayed"] !== "true") return session;
      // Stripe repeated an earlier answer. That page may have been paid or closed since.
      const current = await this.#stripe.checkout.sessions.retrieve(session.id, {}, on);
      if (current.status === "open") return current;
      idempotencyKey = `${key}-${shortHash(session.id)}`;
    }
    throw new PermanentError(
      "too_many_checkouts",
      "You have opened this payment page many times today. Try again tomorrow.",
    );
  }

  async #ensurePrice(req: CheckoutRequest, on: OnAccount): Promise<Record<string, string>> {
    const refs = req.plan.providerRefs;
    const sameAccount = refs.productAccount === on.stripeAccount;
    if (!sameAccount || !refs.productId || !refs.priceId || refs.priceKey !== priceKey(req.plan, on)) {
      return this.#createPrice(req, on);
    }
    const label = productLabel(req);
    const labelKey = shortHash(label.name, label.description);
    if (refs.productLabel === labelKey) return { ...refs };
    const updated = await guardOrNull(() =>
      this.#stripe.products.update(
        refs.productId!,
        { name: label.name, description: label.description ?? "" },
        on,
      ),
    );
    return updated ? { ...refs, productLabel: labelKey } : this.#createPrice(req, on, refs.priceId);
  }

  /** `replaces` is a price that stopped working. It makes Stripe create new objects, not repeat old ones. */
  async #createPrice(req: CheckoutRequest, on: OnAccount, replaces = ""): Promise<Record<string, string>> {
    const { plan } = req;
    const label = productLabel(req);
    const labelKey = shortHash(label.name, label.description);
    const known = plan.providerRefs;
    return guard(async () => {
      const reuse = !replaces && known.productAccount === on.stripeAccount ? known.productId : undefined;
      const product =
        (reuse ? await this.#activeProduct(reuse, on) : null) ??
        (
          await this.#stripe.products.create(
            {
              name: label.name,
              ...(label.description ? { description: label.description } : {}),
              metadata: { plan_id: plan.id },
            },
            {
              ...on,
              idempotencyKey: `rho-product-${plan.id}-${shortHash(on.stripeAccount, labelKey, replaces, reuse)}`,
            },
          )
        ).id;
      const key = priceKey(plan, on);
      const price = await this.#stripe.prices.create(
        {
          product,
          currency: plan.currency.toLowerCase(),
          unit_amount: toStripeAmount(plan.amountMinor, plan.currency),
          ...(plan.kind === "renewing"
            ? { recurring: { interval: plan.period.unit, interval_count: plan.period.count } }
            : {}),
          metadata: { plan_id: plan.id },
        },
        { ...on, idempotencyKey: `rho-price-${plan.id}-${shortHash(key, product, replaces)}` },
      );
      return {
        productId: product,
        productAccount: on.stripeAccount,
        productLabel: labelKey,
        priceId: price.id,
        priceKey: key,
      };
    });
  }

  async #activeProduct(id: string, on: OnAccount): Promise<string | null> {
    const product = await guardOrNull(() => this.#stripe.products.retrieve(id, {}, on));
    return product && !product.deleted && product.active ? product.id : null;
  }

  /* ----------------------------------------------------------------- webhooks */

  async verifyWebhook(rawBody: string, headers: Headers): Promise<VerifiedWebhook> {
    const event = verifyStripeEvent(this.#stripe, rawBody, headers, this.#webhookSecret, this.#now());
    return { eventId: event.id, eventType: event.type, accountExternalId: event.account, payload: event };
  }

  async toDomainEvents(webhook: VerifiedWebhook, account: PaymentAccountRef): Promise<DomainEvent[]> {
    if (webhook.accountExternalId && webhook.accountExternalId !== account.externalId)
      throw new PermanentError("wrong_account", "This message belongs to another Stripe account.");
    const event = readEventRef(webhook.payload);
    return event ? this.#map(event, onAccount(account)) : [];
  }

  /** The message only tells us where to look. Everything we report is read from Stripe now. */
  async #map(event: StripeEventRef, on: OnAccount): Promise<DomainEvent[]> {
    const at = fromUnix(event.created);
    switch (event.type) {
      case "checkout.session.completed":
        return this.#sessionPayment(event.objectId, on);
      case "checkout.session.async_payment_succeeded":
        // A bank transfer can take days. The paid time starts when the money arrives.
        return this.#sessionPayment(event.objectId, on, at);
      case "invoice.paid": {
        const invoice = await this.#invoice(event.objectId, on);
        return invoice ? this.#withReversals(await this.#invoicePayment(invoice, on), on) : [];
      }
      case "invoice.payment_failed":
      case "invoice.payment_action_required":
        return this.#failedRenewal(event.objectId, at, on);
      case "customer.subscription.updated":
      case "customer.subscription.deleted":
      case "customer.subscription.paused":
      case "customer.subscription.resumed":
        return this.#subscriptionChange(event.objectId, at, on);
      case "charge.refunded": {
        const charge = await guardOrNull(() => this.#stripe.charges.retrieve(event.objectId, {}, on));
        return charge ? refundOf(charge, at) : [];
      }
      case "charge.dispute.created":
      case "charge.dispute.updated":
      case "charge.dispute.closed":
      case "charge.dispute.funds_withdrawn":
      case "charge.dispute.funds_reinstated": {
        const dispute = await guardOrNull(() => this.#stripe.disputes.retrieve(event.objectId, {}, on));
        return dispute ? disputeOf(dispute, at) : [];
      }
      default:
        // Includes checkout.session.async_payment_failed: nobody was let in, so nothing changes.
        return [];
    }
  }

  #invoice(id: string, on: OnAccount): Promise<Stripe.Invoice | null> {
    return guardOrNull(() => this.#stripe.invoices.retrieve(id, { expand: ["payments"] }, on));
  }

  async #sessionPayment(sessionId: string, on: OnAccount, paidAt?: Date): Promise<DomainEvent[]> {
    const session = await guardOrNull(() => this.#stripe.checkout.sessions.retrieve(sessionId, {}, on));
    if (!session || session.payment_status === "unpaid") return [];
    if (session.mode === "subscription") {
      const invoiceId = idOf(session.invoice);
      const invoice = invoiceId ? await this.#invoice(invoiceId, on) : null;
      return invoice ? this.#withReversals(await this.#invoicePayment(invoice, on), on) : [];
    }
    const intentId = idOf(session.payment_intent);
    const intent = intentId ? await this.#intent(intentId, on) : null;
    return intent ? this.#withReversals(oneOffPayment(intent, paidAt), on, intent) : [];
  }

  #intent(id: string, on: OnAccount): Promise<Stripe.PaymentIntent | null> {
    return guardOrNull(() => this.#stripe.paymentIntents.retrieve(id, { expand: ["latest_charge"] }, on));
  }

  /** Null unless the invoice is really paid, belongs to a membership and covers a whole period. */
  async #invoicePayment(invoice: Stripe.Invoice, on: OnAccount): Promise<Payment | null> {
    const details = invoice.parent?.subscription_details;
    const subscriptionId = idOf(details?.subscription);
    if (invoice.status !== "paid" || !subscriptionId) return null;
    const membershipId = details?.metadata?.membership_id ?? (await this.#membershipOf(subscriptionId, on));
    if (!membershipId) return null;
    const periods = invoice.lines.data
      .filter((l) => l.parent?.subscription_item_details && !l.parent.subscription_item_details.proration)
      .map((l) => l.period)
      .filter((p) => p.end > p.start)
      .sort((a, b) => b.end - a.end);
    const period = periods[0];
    if (!period) return null;
    const worth = Math.max(invoice.subtotal ?? 0, invoice.total ?? 0);
    // The note Stripe may write when we move a charge. Nothing was sold, and our own ledger has the days.
    if (invoice.billing_reason === "subscription_update" && worth === 0) return null;
    return {
      type: "payment.succeeded",
      provider: "stripe",
      // Invoices settled without a charge (account credit, or marked as paid by the creator) have no
      // payment intent, so the invoice stands in for it.
      providerPaymentId: paidIntentOf(invoice) ?? invoice.id,
      membershipId,
      planId: details?.metadata?.plan_id,
      amountMinor: fromStripeAmount(invoice.amount_paid, invoice.currency),
      // Only the creator can give credit or a discount on their own account, so the full price counts.
      ...(worth > invoice.amount_paid ? { worthMinor: fromStripeAmount(worth, invoice.currency) } : {}),
      currency: invoice.currency.toUpperCase(),
      kind: invoice.billing_reason === "subscription_create" ? "first" : "renewal",
      periodStart: fromUnix(period.start),
      periodEnd: fromUnix(period.end),
      subscriptionId,
      customerId: idOf(invoice.customer),
      occurredAt: fromUnix(invoice.status_transitions.paid_at ?? invoice.created),
    };
  }

  async #membershipOf(subscriptionId: string, on: OnAccount): Promise<string | undefined> {
    const sub = await guardOrNull(() => this.#stripe.subscriptions.retrieve(subscriptionId, {}, on));
    return sub?.metadata.membership_id;
  }

  /**
   * A payment message can be handled after the money already went back. Reporting both keeps the
   * order of messages from mattering.
   */
  async #withReversals(
    payment: Payment | null,
    on: OnAccount,
    known?: Stripe.PaymentIntent,
  ): Promise<DomainEvent[]> {
    if (!payment) return [];
    return [payment, ...(await this.#reversals(payment, on, known))];
  }

  async #reversals(payment: Payment, on: OnAccount, known?: Stripe.PaymentIntent): Promise<DomainEvent[]> {
    if (!payment.providerPaymentId.startsWith("pi_")) return [];
    const charge = chargeOf(known ?? (await this.#intent(payment.providerPaymentId, on)));
    if (!charge) return [];
    const events = refundOf(charge, this.#now());
    if (charge.disputed) {
      const disputes = await guard(() =>
        this.#stripe.disputes.list({ payment_intent: payment.providerPaymentId, limit: 10 }, on),
      );
      for (const d of disputes.data)
        events.push(
          ...disputeOf(d, fromUnix(d.created)).filter(
            (e) => e.type === "dispute.changed" && e.state !== "won",
          ),
        );
    }
    return events;
  }

  async #failedRenewal(invoiceId: string, at: Date, on: OnAccount): Promise<DomainEvent[]> {
    const invoice = await this.#invoice(invoiceId, on);
    // Paid or cancelled in the meantime: there is nothing left to fix.
    if (invoice?.status !== "open" || invoice.billing_reason !== "subscription_cycle") return [];
    const details = invoice.parent?.subscription_details;
    const subscriptionId = idOf(details?.subscription);
    const membershipId =
      details?.metadata?.membership_id ??
      (subscriptionId ? await this.#membershipOf(subscriptionId, on) : undefined);
    if (!membershipId) return [];
    const intentId = openIntentOf(invoice);
    const intent = intentId ? await this.#intent(intentId, on) : null;
    if (intent?.status === "processing") return [];
    return [
      {
        type: "renewal.failed",
        provider: "stripe",
        membershipId,
        reason: failureReason(intent),
        updateUrl: invoice.hosted_invoice_url ?? undefined,
        occurredAt: at,
      },
    ];
  }

  async #subscriptionChange(id: string, at: Date, on: OnAccount): Promise<DomainEvent[]> {
    const sub = await guardOrNull(() => this.#stripe.subscriptions.retrieve(id, {}, on));
    const membershipId = sub?.metadata.membership_id;
    // "incomplete" means the very first payment has not gone through, so there is nothing to renew.
    if (!sub || !membershipId || sub.status === "incomplete") return [];
    return [
      {
        type: "subscription.changed",
        provider: "stripe",
        membershipId,
        autoRenew: willRenew(sub),
        subscriptionId: sub.id,
        occurredAt: at,
      },
    ];
  }

  /* ---------------------------------------------------------------- looking up */

  /**
   * `unknown` means Stripe answered but we have nothing to look the member up with. A finished or
   * one-off purchase is `ended`. Payments that were fully refunded or are disputed are left out.
   */
  async getSnapshot(ref: MembershipBillingRef): Promise<SubscriptionSnapshot> {
    if (!ref.subscriptionId && !ref.customerId && !ref.email)
      return { state: "unknown", autoRenew: false, payments: [] };
    const on = onAccount(ref.account);
    const sessions = await this.#sessionsOf(ref, on);
    const found: Payment[] = [];

    const subscriptions = await this.#subscriptionsOf(ref, sessions, on);
    for (const sub of subscriptions) {
      const invoices = await guard(() =>
        this.#stripe.invoices.list(
          { subscription: sub.id, status: "paid", limit: 3, expand: ["data.payments"] },
          on,
        ),
      );
      for (const invoice of invoices.data) {
        const payment = await this.#invoicePayment(invoice, on);
        if (payment?.membershipId === ref.membershipId) found.push(payment);
      }
    }
    for (const s of sessions.filter((s) => s.mode === "payment" && s.payment_status === "paid").slice(0, 5)) {
      const intentId = idOf(s.payment_intent);
      const intent = intentId ? await this.#intent(intentId, on) : null;
      const payment = intent ? oneOffPayment(intent) : null;
      if (payment) found.push(payment);
    }

    const payments: Payment[] = [];
    for (const p of found) {
      const undone = (await this.#reversals(p, on)).some(
        (e) => e.type === "dispute.changed" || (e.type === "payment.refunded" && e.full),
      );
      if (!undone) payments.push(p);
    }
    payments.sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime());

    const rank = { active: 0, past_due: 1, ended: 2 } as const;
    const best = subscriptions
      .map((s) => ({ s, state: stateOf(s) }))
      .sort((a, b) => rank[a.state] - rank[b.state])[0];
    return { state: best?.state ?? "ended", autoRenew: best ? willRenew(best.s) : false, payments };
  }

  /** Finished checkouts of this membership, newest first. This is how we find purchases whose message was lost. */
  async #sessionsOf(ref: MembershipBillingRef, on: OnAccount): Promise<Stripe.Checkout.Session[]> {
    const who = ref.customerId
      ? { customer: ref.customerId }
      : ref.email
        ? { customer_details: { email: ref.email } }
        : null;
    if (!who) return [];
    const list = await guardOrNull(() =>
      this.#stripe.checkout.sessions.list({ ...who, status: "complete", limit: 100 }, on),
    );
    return (list?.data ?? []).filter((s) => s.metadata?.membership_id === ref.membershipId);
  }

  async #subscriptionsOf(
    ref: MembershipBillingRef,
    sessions: Stripe.Checkout.Session[],
    on: OnAccount,
  ): Promise<Stripe.Subscription[]> {
    const ids = new Set<string>();
    if (ref.subscriptionId) ids.add(ref.subscriptionId);
    for (const s of sessions) {
      const id = idOf(s.subscription);
      if (id && ids.size < 4) ids.add(id);
    }
    const subs: Stripe.Subscription[] = [];
    for (const id of ids) {
      const sub = await guardOrNull(() => this.#stripe.subscriptions.retrieve(id, {}, on));
      if (sub) subs.push(sub);
    }
    return subs;
  }

  /** The one we saved, or failing that whatever this membership bought. */
  async #targets(ref: MembershipBillingRef, on: OnAccount): Promise<Stripe.Subscription[]> {
    return this.#subscriptionsOf(ref, ref.subscriptionId ? [] : await this.#sessionsOf(ref, on), on);
  }

  /* ----------------------------------------------------------------- changing */

  async collectRenewal(req: RenewalRequest): Promise<RenewalResult> {
    const on = onAccount(req.account);
    const targets = await this.#targets(req, on);
    const sub = targets.find((s) => !FINISHED.has(s.status)) ?? targets[0];
    if (!sub) return { ok: false, pending: false, reason: "There is no subscription to renew." };

    const open = await guard(() =>
      this.#stripe.invoices.list(
        { subscription: sub.id, status: "open", limit: 1, expand: ["data.payments"] },
        on,
      ),
    );
    const invoice = open.data[0];
    if (!invoice) return this.#nothingToPay(sub, on);

    const intentId = openIntentOf(invoice);
    if (intentId && (await this.#intent(intentId, on))?.status === "processing")
      return { ok: false, pending: true, reason: "The payment is still being processed." };

    try {
      const paid = await this.#stripe.invoices.pay(
        invoice.id,
        { expand: ["payments"] },
        { ...on, idempotencyKey: `rho-renew-${shortHash(req.idempotencyKey, invoice.id)}` },
      );
      return await this.#renewalOutcome(paid, on);
    } catch (err) {
      const card = err instanceof Stripe.errors.StripeCardError;
      if (!card && !(err instanceof Stripe.errors.StripeInvalidRequestError)) throw toRhoError(err);
      const now = await this.#invoice(invoice.id, on);
      // Stripe's own retry or the member got there first.
      if (now?.status === "paid") return this.#renewalOutcome(now, on);
      const needsMember =
        err.code === "invoice_payment_intent_requires_action" || err.code === "authentication_required";
      return {
        ok: false,
        pending: false,
        reason: needsMember
          ? NEEDS_APPROVAL
          : card
            ? messageOf(err)
            : "The saved payment method could not be charged.",
        updateUrl: now?.hosted_invoice_url ?? undefined,
      };
    }
  }

  async #renewalOutcome(invoice: Stripe.Invoice, on: OnAccount): Promise<RenewalResult> {
    const event = await this.#invoicePayment(invoice, on);
    if (event) return { ok: true, event };
    return invoice.status === "open"
      ? { ok: false, pending: true, reason: "The payment is still being processed." }
      : { ok: false, pending: false, reason: "The invoice was closed without a payment." };
  }

  async #nothingToPay(sub: Stripe.Subscription, on: OnAccount): Promise<RenewalResult> {
    if (FINISHED.has(sub.status)) return { ok: false, pending: false, reason: "The subscription has ended." };
    const latestId = idOf(sub.latest_invoice);
    const latest = latestId ? await this.#invoice(latestId, on) : null;
    if (latest?.status === "paid") {
      const event = await this.#invoicePayment(latest, on);
      if (event) return { ok: true, event };
    }
    // Stripe keeps a new renewal invoice as a draft for about an hour before charging it.
    return latest?.status === "draft"
      ? { ok: false, pending: true, reason: "Stripe has not sent the renewal invoice yet." }
      : { ok: false, pending: false, reason: "There is no unpaid invoice for this subscription." };
  }

  async setAutoRenew(ref: MembershipBillingRef, autoRenew: boolean): Promise<void> {
    const on = onAccount(ref.account);
    const live = (await this.#targets(ref, on)).filter((s) => !FINISHED.has(s.status));
    if (live.length === 0) {
      if (!autoRenew) return;
      throw new PermanentError(
        "subscription_ended",
        "This subscription has already ended. Join again to start a new one.",
      );
    }
    for (const sub of live) {
      if (willRenew(sub) === autoRenew) continue;
      if (!autoRenew)
        await guard(() => this.#stripe.subscriptions.update(sub.id, { cancel_at_period_end: true }, on));
      // An end date set by the creator is a separate field, and Stripe refuses both in one call.
      else if (sub.cancel_at && !sub.cancel_at_period_end)
        await guard(() => this.#stripe.subscriptions.update(sub.id, { cancel_at: "" }, on));
      else if (sub.cancel_at_period_end)
        await guard(() => this.#stripe.subscriptions.update(sub.id, { cancel_at_period_end: false }, on));
      else
        throw new PermanentError(
          "subscription_not_renewing",
          "Stripe has stopped this subscription. Join again to start a new one.",
        );
    }
  }

  /**
   * Stripe has no "charge later" field. A free period until the new date, without a proration, is the
   * documented way: the billing day moves there and nothing is charged before it.
   */
  async moveNextCharge(ref: MembershipBillingRef, date: Date): Promise<void> {
    const on = onAccount(ref.account);
    const at = Math.floor(date.getTime() / 1000);
    if (at - this.#now().getTime() / 1000 > LONGEST_FREE_DAYS * 86_400)
      throw new PermanentError(
        "date_too_far",
        "Stripe can move a payment by two years at most. Please add fewer days.",
      );
    const live = (await this.#targets(ref, on)).filter(willRenew);
    if (live.length === 0)
      throw new PermanentError("subscription_ended", "This subscription does not renew any more at Stripe.");
    for (const sub of live) {
      const due = Math.max(sub.trial_end ?? 0, ...sub.items.data.map((i) => i.current_period_end));
      if (due >= at) continue;
      await guard(() =>
        this.#stripe.subscriptions.update(sub.id, { trial_end: at, proration_behavior: "none" }, on),
      );
    }
  }

  async endSubscription(ref: MembershipBillingRef): Promise<void> {
    const on = onAccount(ref.account);
    for (const sub of await this.#targets(ref, on)) {
      if (!FINISHED.has(sub.status))
        await guardOrNull(() =>
          this.#stripe.subscriptions.cancel(sub.id, { invoice_now: false, prorate: false }, on),
        );
      await this.#closeOpenInvoices(sub.id, on);
    }
  }

  /** Cancelling already stops automatic collection. This also closes the payment page of what is unpaid. */
  async #closeOpenInvoices(subscriptionId: string, on: OnAccount): Promise<void> {
    const open = await guard(() =>
      this.#stripe.invoices
        .list({ subscription: subscriptionId, status: "open", limit: 100 }, on)
        .autoPagingToArray({ limit: 1000 }),
    );
    for (const invoice of open) {
      try {
        await this.#stripe.invoices.voidInvoice(invoice.id, {}, on);
      } catch (err) {
        if (!(err instanceof Stripe.errors.StripeInvalidRequestError)) throw toRhoError(err);
        const now = await this.#invoice(invoice.id, on);
        if (now?.status !== "open") continue;
        // An invoice whose bank payment is still on its way cannot be voided.
        await guard(() => this.#stripe.invoices.markUncollectible(invoice.id, {}, on));
      }
    }
  }

  /** Gives back everything that is left. Stripe refuses to refund more than was paid, so repeats are safe. */
  async refund(ref: MembershipBillingRef, providerPaymentId: string): Promise<void> {
    if (!/^(pi|ch|py)_/.test(providerPaymentId))
      throw new PermanentError(
        "nothing_to_refund",
        "This was not paid through Stripe, so there is nothing to refund there.",
      );
    const target = providerPaymentId.startsWith("pi_")
      ? { payment_intent: providerPaymentId }
      : { charge: providerPaymentId };
    try {
      const refund = await this.#stripe.refunds.create(target, onAccount(ref.account));
      if (refund.status === "failed" || refund.status === "canceled")
        throw new PermanentError(
          "refund_failed",
          "Stripe could not send this refund. Open the payment in your Stripe dashboard.",
        );
    } catch (err) {
      if (err instanceof Stripe.errors.StripeError && err.code === "charge_already_refunded") return;
      throw toRhoError(err);
    }
  }

  /** Stripe keeps events for 30 days, so an older `since` starts at the oldest one it still has. */
  async *listRecentEvents(account: PaymentAccountRef, since: Date): AsyncIterable<DomainEvent> {
    const on = onAccount(account);
    const newestFirst: StripeEventRef[] = [];
    try {
      const list = this.#stripe.events.list(
        {
          created: { gte: Math.floor(since.getTime() / 1000) },
          types: [...STRIPE_CONNECT_EVENTS],
          limit: 100,
        },
        on,
      );
      for await (const event of list) {
        const ref = readEventRef(event);
        if (ref) newestFirst.push(ref);
      }
    } catch (err) {
      throw toRhoError(err);
    }
    // We read the current state anyway, so only the newest message about each subscription matters.
    const seen = new Set<string>();
    const useful = newestFirst.filter((e) => {
      if (!e.type.startsWith("customer.subscription.")) return true;
      if (seen.has(e.objectId)) return false;
      seen.add(e.objectId);
      return true;
    });
    for (const event of useful.reverse()) yield* await this.#map(event, on);
  }
}

/* ------------------------------------------------------------------- helpers */

const NEEDS_APPROVAL = "The bank wants the member to approve this payment.";

export function verifyStripeEvent(
  stripe: Stripe,
  rawBody: string,
  headers: Headers,
  secret: string,
  now: Date,
): Stripe.Event {
  const signature = headers.get("stripe-signature");
  if (!signature) throw new InvalidSignatureError("Stripe");
  try {
    return stripe.webhooks.constructEvent(rawBody, signature, secret, undefined, undefined, now.getTime());
  } catch {
    throw new InvalidSignatureError("Stripe");
  }
}

function onAccount(account: PaymentAccountRef): OnAccount {
  return { stripeAccount: account.externalId };
}

/** Changing any of these needs a new price, because Stripe prices cannot be edited. */
function priceKey(plan: PlanRef, on: OnAccount): string {
  const every = plan.kind === "renewing" ? `${plan.period.count}-${plan.period.unit}` : "once";
  return [on.stripeAccount, plan.currency.toLowerCase(), plan.amountMinor, every].join("|");
}

function productLabel(req: CheckoutRequest): { name: string; description?: string } {
  return {
    name: `${req.communityName}: ${req.plan.name}`.slice(0, 250),
    description: req.plan.description?.trim() || undefined,
  };
}

function willRenew(sub: Stripe.Subscription): boolean {
  return LIVE.has(sub.status) && !sub.cancel_at_period_end && !sub.cancel_at;
}

function stateOf(sub: Stripe.Subscription): "active" | "past_due" | "ended" {
  if (sub.status === "active" || sub.status === "trialing") return "active";
  return FINISHED.has(sub.status) ? "ended" : "past_due";
}

function intentsOf(invoice: Stripe.Invoice, status: string): string | undefined {
  const list = (invoice.payments?.data ?? []).filter((p) => p.status === status && p.payment.payment_intent);
  return idOf((list.find((p) => p.is_default) ?? list[0])?.payment.payment_intent);
}
const paidIntentOf = (invoice: Stripe.Invoice) => intentsOf(invoice, "paid");
const openIntentOf = (invoice: Stripe.Invoice) => intentsOf(invoice, "open");

function chargeOf(intent: Stripe.PaymentIntent | null): Stripe.Charge | null {
  return intent && typeof intent.latest_charge === "object" ? intent.latest_charge : null;
}

function oneOffPayment(intent: Stripe.PaymentIntent, paidAt?: Date): Payment | null {
  const membershipId = intent.metadata.membership_id;
  if (intent.status !== "succeeded" || !membershipId) return null;
  return {
    type: "payment.succeeded",
    provider: "stripe",
    providerPaymentId: intent.id,
    membershipId,
    planId: intent.metadata.plan_id,
    amountMinor: fromStripeAmount(intent.amount_received, intent.currency),
    currency: intent.currency.toUpperCase(),
    kind: "fixed",
    customerId: idOf(intent.customer),
    occurredAt: paidAt ?? fromUnix(chargeOf(intent)?.created ?? intent.created),
  };
}

function refundOf(charge: Stripe.Charge, at: Date): DomainEvent[] {
  if (charge.amount_refunded <= 0) return [];
  return [
    {
      type: "payment.refunded",
      provider: "stripe",
      providerPaymentId: idOf(charge.payment_intent) ?? charge.id,
      amountRefundedMinor: fromStripeAmount(charge.amount_refunded, charge.currency),
      full: charge.refunded,
      occurredAt: at,
    },
  ];
}

/**
 * Statuses starting with `warning_` are questions from the bank. No money has moved, so access stays.
 * An appeal starts after a loss, so it counts as lost until it is won.
 */
function disputeOf(dispute: Stripe.Dispute, at: Date): DomainEvent[] {
  let state: "open" | "won" | "lost";
  switch (dispute.status) {
    case "needs_response":
    case "under_review":
      state = "open";
      break;
    case "won":
    case "prevented":
    case "warning_closed":
      state = "won";
      break;
    case "lost":
    case "appeal_needs_response":
    case "appeal_under_review":
      state = "lost";
      break;
    default:
      return [];
  }
  const providerPaymentId = idOf(dispute.payment_intent) ?? idOf(dispute.charge);
  return providerPaymentId
    ? [{ type: "dispute.changed", provider: "stripe", providerPaymentId, state, occurredAt: at }]
    : [];
}

function failureReason(intent: Stripe.PaymentIntent | null): string {
  if (intent?.status === "requires_action") return NEEDS_APPROVAL;
  return intent?.last_payment_error?.message ?? "The payment did not go through.";
}
