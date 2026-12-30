import { randomBytes } from "node:crypto";
import {
  AccountStore,
  type CardBehaviour,
  invalid,
  type Metadata,
  must,
  type SimAccount,
  type SimCharge,
  type SimDispute,
  type SimEvent,
  type SimInvoice,
  type SimInvoicePayment,
  type SimPaymentIntent,
  type SimPrice,
  type SimRefund,
  type SimSession,
  type SimSubscription,
  StripeSimError,
} from "./stripe-objects.ts";

/** A subscription in one of these states gets charged when its period ends. */
const RENEWS = new Set<string>(["active", "trialing", "past_due"]);

import { addInterval, type SimClock } from "./stripe-paystack-shared.ts";

export const API_VERSION = "2026-12-16.endive";
export const DECLINED = "Your card was declined.";

export function newId(prefix: string): string {
  return `${prefix}_sim${randomBytes(9).toString("hex")}`;
}

/** What Stripe does with money, subscriptions and time. Knows nothing about HTTP. */
export class StripeEngine {
  readonly platform = new AccountStore(null);
  readonly stores = new Map<string, AccountStore>();
  readonly accounts = new Map<string, SimAccount>();
  readonly clock: SimClock;
  readonly #emit: (store: AccountStore, event: SimEvent) => void;
  readonly #publicUrl: () => string;

  constructor(opts: {
    clock: SimClock;
    publicUrl: () => string;
    emit: (store: AccountStore, event: SimEvent) => void;
  }) {
    this.clock = opts.clock;
    this.#emit = opts.emit;
    this.#publicUrl = opts.publicUrl;
  }

  allStores(): AccountStore[] {
    return [this.platform, ...this.stores.values()];
  }

  /** Finds which account holds an object, for control calls that only name the object. */
  storeOf(pick: (s: AccountStore) => ReadonlyMap<string, unknown>, id: string): AccountStore {
    const store = this.allStores().find((s) => pick(s).has(id));
    if (!store) throw invalid(`The simulator has no object called ${id}`, { code: "resource_missing" }, 404);
    return store;
  }

  addAccount(input: {
    id?: string;
    email?: string | null;
    country?: string;
    currency?: string;
    enabled?: boolean;
    metadata?: Metadata;
  }): SimAccount {
    const enabled = input.enabled ?? true;
    const due = enabled ? [] : ["external_account", "tos_acceptance.date", "business_profile.url"];
    const account: SimAccount = {
      id: input.id ?? newId("acct"),
      object: "account",
      type: "standard",
      email: input.email ?? null,
      country: input.country ?? "US",
      default_currency: (input.currency ?? "usd").toLowerCase(),
      charges_enabled: enabled,
      payouts_enabled: enabled,
      details_submitted: enabled,
      metadata: input.metadata ?? {},
      requirements: {
        alternatives: [],
        current_deadline: null,
        currently_due: due,
        disabled_reason: enabled ? null : "requirements.past_due",
        errors: [],
        eventually_due: due,
        past_due: due,
        pending_verification: [],
      },
    };
    this.accounts.set(account.id, account);
    if (!this.stores.has(account.id)) this.stores.set(account.id, new AccountStore(account.id));
    return account;
  }

  finishOnboarding(id: string): void {
    const a = must(this.accounts, id, "account");
    a.charges_enabled = a.payouts_enabled = a.details_submitted = true;
    Object.assign(a.requirements, {
      currently_due: [],
      past_due: [],
      eventually_due: [],
      disabled_reason: null,
    });
    const store = this.stores.get(id);
    if (store) this.event(store, "account.updated", a);
  }

  event(store: AccountStore, type: string, object: object): void {
    const event: SimEvent = {
      id: newId("evt"),
      object: "event",
      ...(store.accountId ? { account: store.accountId } : {}),
      api_version: API_VERSION,
      created: this.clock.unix(),
      data: { object: structuredClone(object) as Record<string, unknown> },
      livemode: false,
      pending_webhooks: 1,
      request: null,
      type,
    };
    store.events.set(event.id, event);
    this.#emit(store, event);
  }

  /* --------------------------------------------------------------- checkout */

  /** `processing` is a slow payment method such as a bank debit: finished now, paid (or not) later. */
  completeCheckout(
    store: AccountStore,
    session: SimSession,
    outcome: "paid" | "processing",
    email?: string,
  ): void {
    if (session.status !== "open") throw invalid(`This checkout is ${session.status}.`);
    const now = this.clock.unix();
    const address =
      email ||
      session.customer_email ||
      (session.customer ? store.customers.get(session.customer)?.email : null) ||
      null;
    if (!session.customer && (session.mode === "subscription" || session.customer_creation === "always")) {
      const id = newId("cus");
      store.customers.set(id, { id, object: "customer", email: address, created: now, metadata: {} });
      session.customer = id;
    }
    if (session.customer)
      store.cards.set(session.customer, outcome === "processing" ? "processing" : "succeeds");
    session.status = "complete";
    session.url = null;
    session.customer_details = { email: address };
    session.payment_status = outcome === "paid" ? "paid" : "unpaid";
    const plan = this.#sessionPlans.get(session.id)!;

    if (session.mode === "payment") {
      const intent = this.#newIntent(
        store,
        session.amount_total,
        session.currency,
        session.customer,
        plan.intentMetadata,
      );
      session.payment_intent = intent.id;
      this.#attempt(store, intent, outcome === "paid" ? "succeeds" : "processing");
    } else {
      const { interval, interval_count: count } = plan.price.recurring!;
      const id = newId("sub");
      const sub: SimSubscription = {
        id,
        object: "subscription",
        status: outcome === "paid" ? "active" : "incomplete",
        customer: session.customer!,
        currency: session.currency,
        created: now,
        start_date: now,
        billing_cycle_anchor: now,
        trial_end: null,
        cancel_at: null,
        cancel_at_period_end: false,
        canceled_at: null,
        ended_at: null,
        collection_method: "charge_automatically",
        latest_invoice: null,
        metadata: plan.subscriptionMetadata,
        items: {
          object: "list",
          has_more: false,
          url: `/v1/subscription_items?subscription=${id}`,
          data: [
            {
              id: newId("si"),
              object: "subscription_item",
              current_period_start: now,
              current_period_end: addInterval(now, interval, count, 1),
              price: plan.price,
              quantity: 1,
              subscription: id,
            },
          ],
        },
      };
      store.subscriptions.set(id, sub);
      session.subscription = id;
      this.event(store, "customer.subscription.created", sub);
      const invoice = this.#newInvoice(store, sub, "subscription_create");
      session.invoice = invoice.id;
      this.#finalize(store, invoice);
      this.#chargeInvoice(store, invoice);
    }
    this.event(store, "checkout.session.completed", session);
  }

  /** The bank answers about a `processing` checkout. */
  settleCheckout(store: AccountStore, session: SimSession, paid: boolean): void {
    if (session.status !== "complete" || session.payment_status !== "unpaid")
      throw invalid("This checkout is not waiting for a bank.");
    if (session.customer) store.cards.set(session.customer, paid ? "succeeds" : "fails");
    if (session.mode === "payment") {
      this.#attempt(
        store,
        must(store.paymentIntents, session.payment_intent!, "payment_intent"),
        paid ? "succeeds" : "fails",
      );
    } else {
      const sub = must(store.subscriptions, session.subscription!, "subscription");
      this.#chargeInvoice(store, must(store.invoices, session.invoice!, "invoice"));
      if (!paid) {
        sub.status = "incomplete_expired";
        sub.ended_at = this.clock.unix();
        this.event(store, "customer.subscription.updated", sub);
      }
    }
    if (paid) session.payment_status = "paid";
    this.event(
      store,
      paid ? "checkout.session.async_payment_succeeded" : "checkout.session.async_payment_failed",
      session,
    );
  }

  readonly #sessionPlans = new Map<
    string,
    { price: SimPrice; subscriptionMetadata: Metadata; intentMetadata: Metadata }
  >();

  rememberPlan(
    sessionId: string,
    plan: { price: SimPrice; subscriptionMetadata: Metadata; intentMetadata: Metadata },
  ): void {
    this.#sessionPlans.set(sessionId, plan);
  }

  priceOf(sessionId: string): SimPrice | undefined {
    return this.#sessionPlans.get(sessionId)?.price;
  }

  /* --------------------------------------------------------------- payments */

  #newIntent(
    store: AccountStore,
    amount: number,
    currency: string,
    customer: string | null,
    metadata: Metadata,
  ): SimPaymentIntent {
    const intent: SimPaymentIntent = {
      id: newId("pi"),
      object: "payment_intent",
      amount,
      amount_received: 0,
      created: this.clock.unix(),
      currency,
      customer,
      last_payment_error: null,
      latest_charge: null,
      metadata: { ...metadata },
      status: "requires_payment_method",
    };
    store.paymentIntents.set(intent.id, intent);
    return intent;
  }

  #attempt(store: AccountStore, intent: SimPaymentIntent, card: CardBehaviour): void {
    if (card === "requires_action") {
      intent.status = "requires_action";
      this.event(store, "payment_intent.requires_action", intent);
      return;
    }
    const pending =
      intent.status === "processing" && intent.latest_charge
        ? store.charges.get(intent.latest_charge)
        : undefined;
    const charge: SimCharge = pending ?? {
      id: newId("ch"),
      object: "charge",
      amount: intent.amount,
      amount_captured: 0,
      amount_refunded: 0,
      created: this.clock.unix(),
      currency: intent.currency,
      customer: intent.customer,
      disputed: false,
      metadata: { ...intent.metadata },
      paid: false,
      payment_intent: intent.id,
      refunded: false,
      status: "pending",
    };
    store.charges.set(charge.id, charge);
    intent.latest_charge = charge.id;
    if (card === "processing") {
      intent.status = "processing";
      this.event(store, "payment_intent.processing", intent);
    } else if (card === "succeeds") {
      Object.assign(charge, { status: "succeeded", paid: true, amount_captured: charge.amount });
      Object.assign(intent, {
        status: "succeeded",
        amount_received: intent.amount,
        last_payment_error: null,
      });
      this.event(store, "charge.succeeded", charge);
      this.event(store, "payment_intent.succeeded", intent);
    } else {
      charge.status = "failed";
      intent.status = "requires_payment_method";
      intent.last_payment_error = {
        type: "card_error",
        code: "card_declined",
        decline_code: "generic_decline",
        message: DECLINED,
      };
      this.event(store, "charge.failed", charge);
      this.event(store, "payment_intent.payment_failed", intent);
    }
  }

  /* --------------------------------------------------------------- invoices */

  #newInvoice(
    store: AccountStore,
    sub: SimSubscription,
    reason: string,
    amount = sub.items.data[0]!.price.unit_amount,
  ): SimInvoice {
    const item = sub.items.data[0]!;
    const id = newId("in");
    const invoice: SimInvoice = {
      id,
      object: "invoice",
      status: "draft",
      billing_reason: reason,
      amount_due: amount,
      amount_paid: 0,
      amount_remaining: amount,
      attempt_count: 0,
      attempted: false,
      auto_advance: true,
      created: this.clock.unix(),
      currency: sub.currency,
      customer: sub.customer,
      hosted_invoice_url: null,
      lines: {
        object: "list",
        has_more: false,
        url: `/v1/invoices/${id}/lines`,
        data: [
          {
            id: newId("il"),
            object: "line_item",
            amount,
            currency: sub.currency,
            invoice: id,
            metadata: sub.metadata,
            parent: {
              type: "subscription_item_details",
              invoice_item_details: null,
              subscription_item_details: {
                invoice_item: null,
                proration: false,
                proration_details: null,
                subscription: sub.id,
                subscription_item: item.id,
              },
            },
            period: { start: item.current_period_start, end: item.current_period_end },
            quantity: 1,
          },
        ],
      },
      metadata: {},
      parent: {
        type: "subscription_details",
        quote_details: null,
        subscription_details: { metadata: { ...sub.metadata }, subscription: sub.id },
      },
      status_transitions: {
        finalized_at: null,
        marked_uncollectible_at: null,
        paid_at: null,
        voided_at: null,
      },
    };
    store.invoices.set(id, invoice);
    sub.latest_invoice = id;
    this.event(store, "invoice.created", invoice);
    return invoice;
  }

  #finalize(store: AccountStore, invoice: SimInvoice): void {
    invoice.status = "open";
    invoice.status_transitions.finalized_at = this.clock.unix();
    invoice.hosted_invoice_url = `${this.#publicUrl()}/invoice/${invoice.id}`;
    const intent = this.#newIntent(store, invoice.amount_due, invoice.currency, invoice.customer, {});
    const payment: SimInvoicePayment = {
      id: newId("inpay"),
      object: "invoice_payment",
      invoice: invoice.id,
      is_default: true,
      status: "open",
      amount_paid: null,
      amount_requested: invoice.amount_due,
      created: this.clock.unix(),
      currency: invoice.currency,
      payment: { type: "payment_intent", payment_intent: intent.id },
    };
    store.invoicePayments.set(payment.id, payment);
    this.event(store, "invoice.finalized", invoice);
  }

  paymentsOf(store: AccountStore, invoiceId: string): SimInvoicePayment[] {
    return [...store.invoicePayments.values()].filter((p) => p.invoice === invoiceId);
  }

  #chargeInvoice(store: AccountStore, invoice: SimInvoice): SimPaymentIntent {
    const payment = this.paymentsOf(store, invoice.id)[0]!;
    const intent = must(store.paymentIntents, payment.payment.payment_intent, "payment_intent");
    const sub = must(store.subscriptions, invoice.parent.subscription_details.subscription, "subscription");
    const card = store.cards.get(invoice.customer) ?? "succeeds";
    invoice.attempted = true;
    invoice.attempt_count++;
    this.#attempt(store, intent, card);
    if (intent.status === "succeeded") {
      Object.assign(payment, { status: "paid", amount_paid: intent.amount });
      Object.assign(invoice, {
        status: "paid",
        amount_paid: invoice.amount_due,
        amount_remaining: 0,
        auto_advance: false,
      });
      invoice.status_transitions.paid_at = this.clock.unix();
      if (sub.status === "past_due" || sub.status === "incomplete") {
        sub.status = "active";
        this.event(store, "customer.subscription.updated", sub);
      }
      this.event(store, "invoice.paid", invoice);
      this.event(store, "invoice.payment_succeeded", invoice);
    } else if (intent.status !== "processing") {
      if (intent.status === "requires_action") this.event(store, "invoice.payment_action_required", invoice);
      this.event(store, "invoice.payment_failed", invoice);
      if (sub.status === "active") {
        sub.status = "past_due";
        this.event(store, "customer.subscription.updated", sub);
      }
    }
    return intent;
  }

  payInvoice(store: AccountStore, id: string): SimInvoice {
    const invoice = must(store.invoices, id, "invoice");
    if (invoice.status === "paid") throw invalid("Invoice is already paid");
    if (invoice.status !== "open" && invoice.status !== "uncollectible")
      throw invalid(`You cannot pay an invoice that is ${invoice.status}.`);
    const intent = this.#chargeInvoice(store, invoice);
    if (intent.status === "requires_action")
      throw new StripeSimError(402, {
        type: "card_error",
        code: "invoice_payment_intent_requires_action",
        message: "This payment requires additional user action before it can be completed successfully.",
      });
    if (intent.last_payment_error)
      throw new StripeSimError(402, {
        ...intent.last_payment_error,
        payment_intent: structuredClone(intent),
      });
    return invoice;
  }

  voidInvoice(store: AccountStore, id: string): SimInvoice {
    const invoice = must(store.invoices, id, "invoice");
    if (invoice.status !== "open" && invoice.status !== "uncollectible")
      throw invalid(
        `You can only pass in open or uncollectible invoices. This invoice is ${invoice.status}.`,
      );
    const payments = this.paymentsOf(store, id);
    if (payments.some((p) => store.paymentIntents.get(p.payment.payment_intent)?.status === "processing"))
      throw invalid("This invoice has a payment that is still processing and cannot be voided.");
    invoice.status = "void";
    invoice.status_transitions.voided_at = this.clock.unix();
    for (const p of payments) p.status = "canceled";
    this.event(store, "invoice.voided", invoice);
    return invoice;
  }

  markUncollectible(store: AccountStore, id: string): SimInvoice {
    const invoice = must(store.invoices, id, "invoice");
    if (invoice.status !== "open")
      throw invalid(`You can only mark open invoices as uncollectible. This invoice is ${invoice.status}.`);
    invoice.status = "uncollectible";
    invoice.status_transitions.marked_uncollectible_at = this.clock.unix();
    this.event(store, "invoice.marked_uncollectible", invoice);
    return invoice;
  }

  /* ---------------------------------------------------------- subscriptions */

  cancel(store: AccountStore, sub: SimSubscription): SimSubscription {
    if (sub.status === "canceled" || sub.status === "incomplete_expired")
      throw invalid(`No such subscription: '${sub.id}'`, { code: "resource_missing", param: "id" }, 404);
    const now = this.clock.unix();
    Object.assign(sub, { status: "canceled", canceled_at: sub.canceled_at ?? now, ended_at: now });
    for (const i of store.invoices.values())
      if (
        i.parent.subscription_details.subscription === sub.id &&
        (i.status === "open" || i.status === "draft")
      )
        i.auto_advance = false;
    this.event(store, "customer.subscription.deleted", sub);
    return sub;
  }

  updateSubscription(
    store: AccountStore,
    sub: SimSubscription,
    change: {
      cancelAtPeriodEnd?: boolean;
      cancelAt?: number | null;
      trialEnd?: number;
      metadata?: Metadata;
    },
  ): SimSubscription {
    if (change.trialEnd !== undefined) this.#startFreePeriod(store, sub, change.trialEnd);
    if (change.cancelAtPeriodEnd !== undefined || change.cancelAt !== undefined) {
      if (sub.status === "canceled" || sub.status === "incomplete_expired")
        throw invalid("A canceled subscription can only update its cancellation_details and metadata.");
      const now = this.clock.unix();
      if (change.cancelAtPeriodEnd !== undefined) {
        sub.cancel_at_period_end = change.cancelAtPeriodEnd;
        sub.cancel_at = change.cancelAtPeriodEnd ? sub.items.data[0]!.current_period_end : null;
      } else {
        sub.cancel_at = change.cancelAt ?? null;
        sub.cancel_at_period_end = false;
      }
      sub.canceled_at = sub.cancel_at ? now : null;
    }
    if (change.metadata) Object.assign(sub.metadata, change.metadata);
    this.event(store, "customer.subscription.updated", sub);
    return sub;
  }

  /** Free until `end`, which becomes the new billing day. Stripe notes it with an invoice of nothing. */
  #startFreePeriod(store: AccountStore, sub: SimSubscription, end: number): void {
    const now = this.clock.unix();
    if (sub.status !== "active" && sub.status !== "trialing")
      throw invalid(`This subscription is ${sub.status}.`);
    if (end <= now) throw invalid("Invalid timestamp: must be an integer Unix timestamp in the future.");
    if (end - now > 730 * 86_400)
      throw invalid("Invalid timestamp: can be no more than two years in the future.");
    const item = sub.items.data[0]!;
    Object.assign(sub, { status: "trialing", trial_end: end, billing_cycle_anchor: end });
    Object.assign(item, { current_period_start: now, current_period_end: end });
    const note = this.#newInvoice(store, sub, "subscription_update", 0);
    Object.assign(note, { status: "paid", auto_advance: false });
    note.status_transitions.finalized_at = now;
    note.status_transitions.paid_at = now;
    this.event(store, "invoice.paid", note);
  }

  /**
   * Starts the next period and charges for it. `leaveDraft` stops where Stripe pauses for about an
   * hour, before the new invoice is sent.
   */
  renew(store: AccountStore, sub: SimSubscription, opts: { leaveDraft?: boolean } = {}): SimInvoice | null {
    if (!RENEWS.has(sub.status)) throw invalid(`This subscription is ${sub.status} and cannot renew.`);
    if (sub.status === "trialing") sub.status = "active";
    const item = sub.items.data[0]!;
    if (sub.cancel_at !== null && sub.cancel_at <= item.current_period_end) {
      this.cancel(store, sub);
      return null;
    }
    const { interval, interval_count: count } = item.price.recurring!;
    let times = 1;
    while (addInterval(sub.billing_cycle_anchor, interval, count, times) <= item.current_period_end) times++;
    item.current_period_start = item.current_period_end;
    item.current_period_end = addInterval(sub.billing_cycle_anchor, interval, count, times);
    const invoice = this.#newInvoice(store, sub, "subscription_cycle");
    this.event(store, "customer.subscription.updated", sub);
    if (opts.leaveDraft) return invoice;
    this.#finalize(store, invoice);
    this.#chargeInvoice(store, invoice);
    return invoice;
  }

  /** Every renewal and ending due up to `to`, oldest first, each at its own time. */
  advance(to: Date): number {
    this.clock.moveTo(to);
    let done = 0;
    for (;;) {
      let next: { store: AccountStore; sub: SimSubscription; at: number } | null = null;
      for (const store of this.allStores())
        for (const sub of store.subscriptions.values()) {
          if (!RENEWS.has(sub.status)) continue;
          const at = Math.min(
            sub.items.data[0]!.current_period_end,
            sub.cancel_at ?? Number.POSITIVE_INFINITY,
          );
          if (at * 1000 <= to.getTime() && (!next || at < next.at)) next = { store, sub, at };
        }
      if (!next) return done;
      const { store, sub, at } = next;
      this.clock.pin(at * 1000, () =>
        sub.cancel_at !== null && sub.cancel_at <= at ? this.cancel(store, sub) : this.renew(store, sub),
      );
      done++;
    }
  }

  /* --------------------------------------------------- refunds and disputes */

  refund(
    store: AccountStore,
    target: { paymentIntent?: string; charge?: string; amount?: number },
  ): SimRefund {
    const chargeId =
      target.charge ??
      must(store.paymentIntents, target.paymentIntent ?? "", "payment_intent", "payment_intent")
        .latest_charge ??
      "";
    const charge = must(store.charges, chargeId, "charge", "charge");
    const left = charge.amount - charge.amount_refunded;
    if (charge.status !== "succeeded")
      throw invalid("This payment has not succeeded, so it cannot be refunded.");
    if (left === 0)
      throw invalid(`Charge ${charge.id} has already been refunded.`, { code: "charge_already_refunded" });
    if (
      [...store.disputes.values()].some(
        (d) => d.charge === charge.id && (d.status === "needs_response" || d.status === "lost"),
      )
    )
      throw invalid(`Charge ${charge.id} has been charged back; cannot issue a refund.`, {
        code: "charge_disputed",
      });
    const amount = target.amount ?? left;
    if (!Number.isInteger(amount) || amount <= 0 || amount > left)
      throw invalid("Refund amount is greater than unrefunded amount on charge.", { param: "amount" });
    const refund: SimRefund = {
      id: newId("re"),
      object: "refund",
      amount,
      charge: charge.id,
      created: this.clock.unix(),
      currency: charge.currency,
      payment_intent: charge.payment_intent,
      status: "succeeded",
    };
    store.refunds.set(refund.id, refund);
    charge.amount_refunded += amount;
    charge.refunded = charge.amount_refunded === charge.amount;
    this.event(store, "refund.created", refund);
    this.event(store, "charge.refunded", charge);
    return refund;
  }

  /** An inquiry is only a question from the bank. No money is taken. */
  openDispute(store: AccountStore, paymentIntentId: string, inquiry = false): SimDispute {
    const intent = must(store.paymentIntents, paymentIntentId, "payment_intent");
    const charge = must(store.charges, intent.latest_charge ?? "", "charge");
    const dispute: SimDispute = {
      id: newId("du"),
      object: "dispute",
      amount: charge.amount - charge.amount_refunded,
      charge: charge.id,
      created: this.clock.unix(),
      currency: charge.currency,
      payment_intent: intent.id,
      reason: "fraudulent",
      status: inquiry ? "warning_needs_response" : "needs_response",
    };
    store.disputes.set(dispute.id, dispute);
    charge.disputed = true;
    this.event(store, "charge.dispute.created", dispute);
    if (!inquiry) this.event(store, "charge.dispute.funds_withdrawn", dispute);
    return dispute;
  }

  closeDispute(store: AccountStore, dispute: SimDispute, outcome: "won" | "lost"): SimDispute {
    const inquiry = dispute.status === "warning_needs_response";
    dispute.status = inquiry && outcome === "won" ? "warning_closed" : outcome;
    this.event(store, "charge.dispute.closed", dispute);
    if (outcome === "won" && !inquiry) this.event(store, "charge.dispute.funds_reinstated", dispute);
    return dispute;
  }
}
