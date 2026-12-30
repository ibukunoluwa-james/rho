import type {
  CheckoutRequest,
  DomainEvent,
  MembershipBillingRef,
  PaymentAccountRef,
  PlanRef,
} from "@rho/core";
import { InvalidSignatureError, PermanentError, TemporaryError } from "@rho/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type StripeSimulator, startStripeSimulator } from "../../simulators/src/stripe.ts";
import { StripeProvider } from "../src/stripe.ts";
import { collect, openInbox, openSilentServer } from "./stripe-inbox.ts";

const KEY = "sk_test_platformkey123";
const SECRET = "whsec_connect_test";
const START = new Date("2026-01-31T10:00:00Z");
const DAY = 86_400_000;

let clock: Date;
let sim: StripeSimulator;
let inbox: Awaited<ReturnType<typeof openInbox>>;
let stripe: StripeProvider;
let account: PaymentAccountRef;

const monthly: PlanRef = {
  id: "plan_monthly",
  name: "Monthly",
  description: "Full access",
  kind: "renewing",
  period: { unit: "month", count: 1 },
  amountMinor: 1500,
  currency: "USD",
  providerRefs: {},
};
const pass: PlanRef = {
  ...monthly,
  id: "plan_pass",
  name: "30-day pass",
  kind: "fixed",
  period: { unit: "day", count: 30 },
  amountMinor: 4000,
};

beforeEach(async () => {
  clock = START;
  inbox = await openInbox();
  sim = await startStripeSimulator({
    now: () => clock,
    webhookUrl: inbox.url,
    webhookSecret: SECRET,
    secretKey: KEY,
  });
  stripe = new StripeProvider({
    secretKey: KEY,
    connectWebhookSecret: SECRET,
    apiBase: sim.url,
    now: () => clock,
  });
  account = { id: "row-1", provider: "stripe", externalId: sim.createAccount({ id: "acct_creator" }).id };
});
afterEach(async () => {
  await sim.close();
  await inbox.close();
});

const request = (plan: PlanRef, over: Partial<CheckoutRequest> = {}): CheckoutRequest => ({
  account,
  membershipId: "m-1",
  communityName: "Night Owls",
  plan,
  customer: { email: "ada@example.com" },
  successUrl: "https://rho.test/ok",
  cancelUrl: "https://rho.test/no",
  ...over,
});
const store = () => sim.state.stores[account.externalId]!;

async function eventsFor(type: string): Promise<DomainEvent[]> {
  const m = inbox.last(type);
  return stripe.toDomainEvents(await stripe.verifyWebhook(m.body, m.headers), account);
}
type Payment = Extract<DomainEvent, { type: "payment.succeeded" }>;
async function subscribe(): Promise<{ ref: MembershipBillingRef; first: Payment }> {
  const checkout = await stripe.createCheckout(request(monthly));
  await sim.completeCheckout(checkout.reference);
  const [first] = (await eventsFor("invoice.paid")) as [Payment];
  return {
    first,
    ref: {
      membershipId: "m-1",
      account,
      subscriptionId: first.subscriptionId,
      customerId: first.customerId,
      email: "ada@example.com",
    },
  };
}
async function buyPass(): Promise<{ ref: MembershipBillingRef; paid: Payment }> {
  const checkout = await stripe.createCheckout(request(pass));
  await sim.completeCheckout(checkout.reference);
  const [paid] = (await eventsFor("checkout.session.completed")) as [Payment];
  return {
    paid,
    ref: { membershipId: "m-1", account, customerId: paid.customerId, email: "ada@example.com" },
  };
}

describe("checkout", () => {
  it("creates a subscription on the creator's account and labels it with the membership", async () => {
    const result = await stripe.createCheckout(request(monthly));
    expect(result.url).toContain("/pay/");
    expect(store().sessions[0]).toMatchObject({
      mode: "subscription",
      client_reference_id: "m-1",
      customer_email: "ada@example.com",
      metadata: { membership_id: "m-1" },
    });
    expect(sim.state.stores.platform!.sessions).toEqual([]);
    expect(sim.state.requests.every((r) => r.account === "acct_creator")).toBe(true);
    await sim.completeCheckout(result.url);
    expect(store().subscriptions[0]!.metadata.membership_id).toBe("m-1");
  });

  it("gives the same page when the button is pressed twice, and a new one once it was used", async () => {
    const first = await stripe.createCheckout(request(pass));
    const again = await stripe.createCheckout(request({ ...pass, providerRefs: first.providerRefs! }));
    expect(again.reference).toBe(first.reference);
    await sim.completeCheckout(first.reference);
    const third = await stripe.createCheckout(request({ ...pass, providerRefs: first.providerRefs! }));
    const fourth = await stripe.createCheckout(request({ ...pass, providerRefs: first.providerRefs! }));
    expect(third.reference).not.toBe(first.reference);
    expect(fourth.reference).toBe(third.reference);
  });

  it("reuses the saved price, and makes a new one on the same product when the terms change", async () => {
    const { providerRefs } = await stripe.createCheckout(request(monthly));
    const same = await stripe.createCheckout(
      request({ ...monthly, providerRefs: providerRefs! }, { membershipId: "m-2" }),
    );
    expect(same.providerRefs).toEqual(providerRefs);
    for (const change of [
      { amountMinor: 1600 },
      { currency: "EUR" },
      { period: { unit: "month" as const, count: 3 } },
    ]) {
      const next = await stripe.createCheckout(
        request({ ...monthly, ...change, providerRefs: providerRefs! }),
      );
      expect(next.providerRefs!.priceId).not.toBe(providerRefs!.priceId);
      expect(next.providerRefs!.productId).toBe(providerRefs!.productId);
    }
  });

  it("does not use ids that belong to another Stripe account", async () => {
    const { providerRefs } = await stripe.createCheckout(request(monthly));
    const other = { ...account, externalId: sim.createAccount({ id: "acct_other" }).id };
    const moved = await stripe.createCheckout(
      request({ ...monthly, providerRefs: providerRefs! }, { account: other }),
    );
    expect(moved.providerRefs!.priceId).not.toBe(providerRefs!.priceId);
    expect(sim.state.stores.acct_other!.sessions).toHaveLength(1);
  });

  it("recovers when the saved price or customer is gone from Stripe", async () => {
    const result = await stripe.createCheckout(
      request(
        {
          ...monthly,
          providerRefs: {
            productId: "prod_x",
            productAccount: "acct_creator",
            productLabel: "x",
            priceId: "price_x",
            priceKey: "acct_creator|usd|1500|1-month",
          },
        },
        { customer: { email: "ada@example.com", existingId: "cus_deleted" } },
      ),
    );
    expect(result.providerRefs!.priceId).not.toBe("price_x");
    expect(store().sessions[0]).toMatchObject({ customer: null, customer_email: "ada@example.com" });
  });

  it("makes a new price when the creator archived the old one", async () => {
    const { providerRefs } = await stripe.createCheckout(request(monthly));
    await fetch(`${sim.url}/v1/prices/${providerRefs!.priceId}`, {
      method: "POST",
      headers: { authorization: `Bearer ${KEY}`, "stripe-account": "acct_creator" },
      body: new URLSearchParams({ active: "false" }),
    });
    const next = await stripe.createCheckout(
      request({ ...monthly, providerRefs: providerRefs! }, { membershipId: "m-2" }),
    );
    expect(next.providerRefs!.priceId).not.toBe(providerRefs!.priceId);
    expect(store().sessions).toHaveLength(2);
  });

  it("reuses the customer who paid before", async () => {
    const { paid } = await buyPass();
    await stripe.createCheckout(
      request(monthly, { customer: { email: "ada@example.com", existingId: paid.customerId } }),
    );
    expect(store().sessions[1]).toMatchObject({ customer: paid.customerId, customer_email: null });
  });

  it("explains a wrong email address and an amount Stripe refuses", async () => {
    await expect(
      stripe.createCheckout(request(monthly, { customer: { email: "nope" } })),
    ).rejects.toMatchObject({ code: "stripe_email_invalid" });
    await expect(stripe.createCheckout(request({ ...monthly, amountMinor: 10 }))).rejects.toMatchObject({
      code: "stripe_amount_too_small",
    });
    await expect(
      stripe.createCheckout(request({ ...monthly, amountMinor: 1255, currency: "KWD" })),
    ).rejects.toMatchObject({ code: "invalid_amount" });
  });

  it("sends Ugandan shillings the way Stripe counts them and reads them back", async () => {
    const checkout = await stripe.createCheckout(request({ ...pass, amountMinor: 50_000, currency: "UGX" }));
    expect(store().sessions[0]!.amount_total).toBe(5_000_000);
    await sim.completeCheckout(checkout.reference);
    expect(await eventsFor("checkout.session.completed")).toMatchObject([
      { amountMinor: 50_000, currency: "UGX" },
    ]);
  });
});

describe("signatures", () => {
  it("accepts a genuine message and says which account it is about", async () => {
    await subscribe();
    const m = inbox.last("invoice.paid");
    const verified = await stripe.verifyWebhook(m.body, m.headers);
    expect(verified).toMatchObject({ eventType: "invoice.paid", accountExternalId: "acct_creator" });
    expect(verified.eventId).toMatch(/^evt_/);
  });

  it("refuses a changed body, a wrong secret, a missing signature and an old message", async () => {
    await subscribe();
    const m = inbox.last("invoice.paid");
    const wrong = new StripeProvider({
      secretKey: KEY,
      connectWebhookSecret: "whsec_other",
      now: () => clock,
    });
    await expect(stripe.verifyWebhook(m.body.replace("m-1", "m-9"), m.headers)).rejects.toBeInstanceOf(
      InvalidSignatureError,
    );
    await expect(wrong.verifyWebhook(m.body, m.headers)).rejects.toBeInstanceOf(InvalidSignatureError);
    await expect(stripe.verifyWebhook(m.body, new Headers())).rejects.toBeInstanceOf(InvalidSignatureError);
    clock = new Date(START.getTime() + 10 * 60_000);
    await expect(stripe.verifyWebhook(m.body, m.headers)).rejects.toBeInstanceOf(InvalidSignatureError);
  });

  it("refuses to apply a message to a different account", async () => {
    await subscribe();
    const m = inbox.last("invoice.paid");
    const verified = await stripe.verifyWebhook(m.body, m.headers);
    await expect(
      stripe.toDomainEvents(verified, { ...account, externalId: "acct_other" }),
    ).rejects.toBeInstanceOf(PermanentError);
  });
});

describe("payments", () => {
  it("reports the first subscription payment with the period Stripe charged for", async () => {
    const { first } = await subscribe();
    expect(first).toMatchObject({
      type: "payment.succeeded",
      membershipId: "m-1",
      amountMinor: 1500,
      currency: "USD",
      kind: "first",
      periodStart: START,
      periodEnd: new Date("2026-02-28T10:00:00Z"),
      occurredAt: START,
    });
    expect(first.providerPaymentId).toMatch(/^pi_/);
    expect(await eventsFor("checkout.session.completed")).toEqual([first]);
  });

  it("reports a one-off pass without a period", async () => {
    const { paid } = await buyPass();
    expect(paid).toMatchObject({ kind: "fixed", amountMinor: 4000, membershipId: "m-1", occurredAt: START });
    expect(paid.periodStart).toBeUndefined();
    expect(paid.customerId).toMatch(/^cus_/);
  });

  it.each([monthly, pass])("waits for slow payment methods to pay ($kind)", async (plan) => {
    const checkout = await stripe.createCheckout(request(plan));
    await sim.completeCheckout(checkout.reference, { outcome: "processing" });
    expect(await eventsFor("checkout.session.completed")).toEqual([]);
    clock = new Date(START.getTime() + 3 * DAY);
    await sim.settleCheckout(checkout.reference, true);
    const events = await eventsFor("checkout.session.async_payment_succeeded");
    expect(events).toMatchObject([{ type: "payment.succeeded", occurredAt: clock }]);
  });

  it.each([monthly, pass])("reports nothing when the slow payment fails ($kind)", async (plan) => {
    const checkout = await stripe.createCheckout(request(plan));
    await sim.completeCheckout(checkout.reference, { outcome: "processing" });
    await sim.settleCheckout(checkout.reference, false);
    for (const m of inbox.messages) {
      const events = await stripe.toDomainEvents(await stripe.verifyWebhook(m.body, m.headers), account);
      expect(events.filter((e) => e.type !== "subscription.changed")).toEqual([]);
    }
  });

  it("believes Stripe, not the message", async () => {
    const checkout = await stripe.createCheckout(request(pass));
    await sim.completeCheckout(checkout.reference, { outcome: "processing" });
    const forged = {
      id: "evt_1",
      type: "checkout.session.completed",
      created: 1,
      data: { object: { id: checkout.reference, payment_status: "paid" } },
    };
    expect(
      await stripe.toDomainEvents({ eventId: "evt_1", eventType: forged.type, payload: forged }, account),
    ).toEqual([]);
  });

  it("ignores messages that mean nothing to us, unknown objects and broken payloads", async () => {
    await subscribe();
    expect(await eventsFor("invoice.finalized")).toEqual([]);
    expect(await eventsFor("charge.succeeded")).toEqual([]);
    const gone = { id: "evt_2", type: "invoice.paid", created: 1, data: { object: { id: "in_gone" } } };
    expect(
      await stripe.toDomainEvents({ eventId: "evt_2", eventType: "invoice.paid", payload: gone }, account),
    ).toEqual([]);
    expect(await stripe.toDomainEvents({ eventId: "x", eventType: "x", payload: null }, account)).toEqual([]);
  });
});

describe("renewals", () => {
  it("reports a renewal with its own period, keeping the billing day", async () => {
    const { first } = await subscribe();
    clock = new Date("2026-03-31T11:00:00Z");
    expect(await sim.advance(clock)).toBe(2);
    const [second] = (await eventsFor("invoice.paid")) as [Payment];
    expect(second).toMatchObject({
      kind: "renewal",
      periodStart: new Date("2026-03-31T10:00:00Z"),
      periodEnd: new Date("2026-04-30T10:00:00Z"),
    });
    expect(second.providerPaymentId).not.toBe(first.providerPaymentId);
  });

  it("reports a failed renewal with a link, then the recovery", async () => {
    const { ref } = await subscribe();
    await sim.renew(ref.subscriptionId!, { outcome: "fails" });
    const failed = inbox.last("invoice.payment_failed");
    expect(await eventsFor("invoice.payment_failed")).toEqual([
      {
        type: "renewal.failed",
        provider: "stripe",
        membershipId: "m-1",
        reason: "Your card was declined.",
        updateUrl: expect.stringContaining("/invoice/in_"),
        occurredAt: START,
      },
    ]);
    expect(await stripe.getSnapshot(ref)).toMatchObject({ state: "past_due", autoRenew: true });

    const again = { ...ref, amountMinor: 1500, currency: "USD" };
    expect(await stripe.collectRenewal({ ...again, idempotencyKey: "k0" })).toMatchObject({
      ok: false,
      pending: false,
      reason: "Your card was declined.",
      updateUrl: expect.any(String),
    });
    sim.setCard(ref.customerId!, "succeeds");
    // The same attempt repeated gives the same answer. The next attempt charges.
    expect(await stripe.collectRenewal({ ...again, idempotencyKey: "k0" })).toMatchObject({ ok: false });
    const result = await stripe.collectRenewal({ ...again, idempotencyKey: "k1" });
    expect(result).toMatchObject({ ok: true, event: { kind: "renewal", membershipId: "m-1" } });
    expect(await stripe.collectRenewal({ ...again, idempotencyKey: "k2" })).toEqual(result);
    expect(await stripe.getSnapshot(ref)).toMatchObject({ state: "active" });
    // The old failure message handled late must not bother anybody.
    expect(
      await stripe.toDomainEvents(await stripe.verifyWebhook(failed.body, failed.headers), account),
    ).toEqual([]);
  });

  it("asks the member to approve when the bank wants that", async () => {
    const { ref } = await subscribe();
    await sim.renew(ref.subscriptionId!, { outcome: "requires_action" });
    expect(await eventsFor("invoice.payment_action_required")).toMatchObject([
      { type: "renewal.failed", reason: expect.stringContaining("approve"), updateUrl: expect.any(String) },
    ]);
    expect(
      await stripe.collectRenewal({ ...ref, amountMinor: 1500, currency: "USD", idempotencyKey: "k" }),
    ).toMatchObject({
      ok: false,
      pending: false,
      reason: expect.stringContaining("approve"),
      updateUrl: expect.any(String),
    });
  });

  it("waits while a bank payment is on its way or the invoice is still a draft", async () => {
    const { ref } = await subscribe();
    const req = { ...ref, amountMinor: 1500, currency: "USD", idempotencyKey: "k" };
    await sim.renew(ref.subscriptionId!, { outcome: "processing" });
    expect(await stripe.collectRenewal(req)).toMatchObject({ ok: false, pending: true });
  });

  it("waits for a draft renewal invoice", async () => {
    const { ref } = await subscribe();
    await sim.renew(ref.subscriptionId!, { leaveDraft: true });
    expect(
      await stripe.collectRenewal({ ...ref, amountMinor: 1500, currency: "USD", idempotencyKey: "k" }),
    ).toMatchObject({ ok: false, pending: true });
  });

  it("does not call a failed first payment a renewal", async () => {
    const checkout = await stripe.createCheckout(request(monthly));
    await sim.completeCheckout(checkout.reference, { outcome: "processing" });
    await sim.settleCheckout(checkout.reference, false);
    expect(await eventsFor("invoice.payment_failed")).toEqual([]);
  });
});

describe("turning renewal off and on", () => {
  it("follows the subscription", async () => {
    const { ref } = await subscribe();
    await stripe.setAutoRenew(ref, false);
    await stripe.setAutoRenew(ref, false);
    await sim.flush();
    expect(await eventsFor("customer.subscription.updated")).toMatchObject([
      { type: "subscription.changed", autoRenew: false, subscriptionId: ref.subscriptionId },
    ]);
    expect(await stripe.getSnapshot(ref)).toMatchObject({ state: "active", autoRenew: false });
    await stripe.setAutoRenew(ref, true);
    await sim.flush();
    expect(await eventsFor("customer.subscription.updated")).toMatchObject([{ autoRenew: true }]);
  });

  it("moves the next charge without charging for the days in between, and keeps the new day", async () => {
    const { ref, first } = await subscribe();
    const due = first.periodEnd as Date;
    const later = new Date(due.getTime() + 7 * 86_400_000);
    await stripe.moveNextCharge(ref, later);
    await stripe.moveNextCharge(ref, later);
    await sim.flush();
    // Stripe's own note about the free days is no payment.
    expect(await eventsFor("invoice.paid")).toEqual([]);
    expect(await stripe.getSnapshot(ref)).toMatchObject({ state: "active", autoRenew: true });
    expect((await stripe.getSnapshot(ref)).payments).toHaveLength(1);
    clock = new Date(later.getTime() - 60_000);
    expect(await sim.advance(clock)).toBe(0);
    clock = new Date(later.getTime() + 60_000);
    expect(await sim.advance(clock)).toBe(1);
    expect(await eventsFor("invoice.paid")).toMatchObject([
      { kind: "renewal", amountMinor: first.amountMinor, periodStart: later },
    ]);
  });

  it("explains a date Stripe cannot move to, and a subscription that does not renew", async () => {
    const { ref } = await subscribe();
    const far = new Date(clock.getTime() + 731 * 86_400_000);
    await expect(stripe.moveNextCharge(ref, far)).rejects.toMatchObject({ code: "date_too_far" });
    await stripe.setAutoRenew(ref, false);
    await expect(
      stripe.moveNextCharge(ref, new Date(clock.getTime() + 60 * 86_400_000)),
    ).rejects.toMatchObject({
      code: "subscription_ended",
    });
  });

  it("reports the end of a cancelled subscription", async () => {
    const { ref } = await subscribe();
    await stripe.setAutoRenew(ref, false);
    clock = new Date("2026-03-01T00:00:00Z");
    await sim.advance(clock);
    expect(await eventsFor("customer.subscription.deleted")).toMatchObject([{ autoRenew: false }]);
    expect(await stripe.getSnapshot(ref)).toMatchObject({ state: "ended", autoRenew: false });
    await expect(stripe.setAutoRenew(ref, true)).rejects.toMatchObject({ code: "subscription_ended" });
    await stripe.setAutoRenew(ref, false);
  });

  it("ends a subscription at once, closes its unpaid invoice, and can be repeated", async () => {
    const { ref } = await subscribe();
    await sim.renew(ref.subscriptionId!, { outcome: "fails" });
    await stripe.endSubscription(ref);
    await stripe.endSubscription(ref);
    expect(store().subscriptions[0]!.status).toBe("canceled");
    expect(
      store()
        .invoices.map((i) => i.status)
        .sort(),
    ).toEqual(["paid", "void"]);
    expect(
      await stripe.collectRenewal({ ...ref, amountMinor: 1500, currency: "USD", idempotencyKey: "k" }),
    ).toMatchObject({ ok: false, pending: false });
    await stripe.endSubscription({ ...ref, subscriptionId: "sub_gone", customerId: null, email: null });
  });

  it("writes off an invoice whose bank payment is still on its way", async () => {
    const { ref } = await subscribe();
    await sim.renew(ref.subscriptionId!, { outcome: "processing" });
    await stripe.endSubscription(ref);
    expect(store().invoices[1]!.status).toBe("uncollectible");
  });
});

describe("refunds and disputes", () => {
  it("tells a partial refund from a full one", async () => {
    const { paid } = await buyPass();
    await sim.refund(paid.providerPaymentId, 1000);
    expect(await eventsFor("charge.refunded")).toMatchObject([
      {
        type: "payment.refunded",
        providerPaymentId: paid.providerPaymentId,
        amountRefundedMinor: 1000,
        full: false,
      },
    ]);
    await sim.refund(paid.providerPaymentId);
    expect(await eventsFor("charge.refunded")).toMatchObject([{ amountRefundedMinor: 4000, full: true }]);
  });

  it("refunds a subscription payment once, however often it is asked", async () => {
    const { ref, first } = await subscribe();
    await stripe.refund(ref, first.providerPaymentId);
    await stripe.refund(ref, first.providerPaymentId);
    await sim.flush();
    expect(inbox.messages.filter((m) => m.type === "charge.refunded")).toHaveLength(1);
    expect(await eventsFor("charge.refunded")).toMatchObject([
      { providerPaymentId: first.providerPaymentId, full: true },
    ]);
    await expect(stripe.refund(ref, "in_free")).rejects.toMatchObject({ code: "nothing_to_refund" });
  });

  it("reports the refund too when the payment message is handled late", async () => {
    const { first } = await subscribe();
    await sim.refund(first.providerPaymentId);
    expect((await eventsFor("invoice.paid")).map((e) => e.type)).toEqual([
      "payment.succeeded",
      "payment.refunded",
    ]);
  });

  it("follows a dispute that is won and one that is lost", async () => {
    const { paid, ref } = await buyPass();
    await sim.openDispute(paid.providerPaymentId);
    expect(await eventsFor("charge.dispute.created")).toMatchObject([
      { type: "dispute.changed", providerPaymentId: paid.providerPaymentId, state: "open" },
    ]);
    expect((await eventsFor("checkout.session.completed")).map((e) => e.type)).toEqual([
      "payment.succeeded",
      "dispute.changed",
    ]);
    expect((await stripe.getSnapshot(ref)).payments).toEqual([]);
    await expect(stripe.refund(ref, paid.providerPaymentId)).rejects.toMatchObject({
      code: "stripe_charge_disputed",
    });
    await sim.closeDispute(paid.providerPaymentId, "won");
    expect(await eventsFor("charge.dispute.closed")).toMatchObject([{ state: "won" }]);
    expect((await stripe.getSnapshot(ref)).payments).toHaveLength(1);
    await sim.openDispute(paid.providerPaymentId);
    await sim.closeDispute(paid.providerPaymentId, "lost");
    expect(await eventsFor("charge.dispute.closed")).toMatchObject([{ state: "lost" }]);
  });

  it("does not treat a bank's question as a dispute", async () => {
    const { paid } = await buyPass();
    await sim.openDispute(paid.providerPaymentId, { inquiry: true });
    expect(await eventsFor("charge.dispute.created")).toEqual([]);
  });
});

describe("last check before a removal", () => {
  it("finds a purchase we never heard about, from the email address alone", async () => {
    const checkout = await stripe.createCheckout(request(monthly));
    await sim.completeCheckout(checkout.reference);
    const snapshot = await stripe.getSnapshot({ membershipId: "m-1", account, email: "ada@example.com" });
    expect(snapshot).toMatchObject({
      state: "active",
      autoRenew: true,
      payments: [{ kind: "first", membershipId: "m-1" }],
    });
  });

  it("leaves out refunded payments and other people's", async () => {
    const { paid, ref } = await buyPass();
    expect((await stripe.getSnapshot({ ...ref, membershipId: "m-2" })).payments).toEqual([]);
    await sim.refund(paid.providerPaymentId);
    expect(await stripe.getSnapshot(ref)).toEqual({ state: "ended", autoRenew: false, payments: [] });
  });

  it("says unknown when there is nothing to look up", async () => {
    expect(await stripe.getSnapshot({ membershipId: "m-1", account })).toEqual({
      state: "unknown",
      autoRenew: false,
      payments: [],
    });
  });
});

describe("catching up", () => {
  it("recovers dropped messages, oldest first, across several pages", async () => {
    sim.dropWebhooks(10_000);
    for (let i = 0; i < 35; i++) {
      const checkout = await stripe.createCheckout(
        request(pass, { membershipId: `m-${i}`, customer: { email: `p${i}@example.com` } }),
      );
      await sim.completeCheckout(checkout.reference);
    }
    const checkout = await stripe.createCheckout(request(monthly, { membershipId: "m-sub" }));
    await sim.completeCheckout(checkout.reference);
    await sim.renew(store().subscriptions[0]!.id);
    const paidIds = store()
      .sessions.filter((s) => s.mode === "payment")
      .map((s) => s.payment_intent!);
    for (let i = 0; i < 70; i++) await sim.refund(paidIds[i % 35]!, 10);
    expect(inbox.messages).toEqual([]);

    const events = await collect(stripe.listRecentEvents(account, new Date(START.getTime() - DAY)));
    const payments = events.filter((e): e is Payment => e.type === "payment.succeeded");
    expect(new Set(payments.map((p) => p.membershipId)).size).toBe(36);
    expect(payments.filter((p) => p.membershipId === "m-sub").map((p) => p.kind)).toContain("renewal");
    expect(payments[0]!.membershipId).toBe("m-0");
    expect(sim.state.requests.filter((r) => r.path === "/events").length).toBeGreaterThan(1);
    expect(events.filter((e) => e.type === "subscription.changed")).toHaveLength(1);
  });

  it("leaves out what happened before", async () => {
    await buyPass();
    expect(await collect(stripe.listRecentEvents(account, new Date(START.getTime() + 1000)))).toEqual([]);
  });
});

describe("when Stripe has trouble", () => {
  it("asks to try again later, and says when", async () => {
    const { ref } = await subscribe();
    sim.setDown(true, { retryAfterSeconds: 30 });
    const m = inbox.last("invoice.paid");
    const verified = await stripe.verifyWebhook(m.body, m.headers);
    for (const call of [
      () => stripe.getSnapshot(ref),
      () => stripe.toDomainEvents(verified, account),
      () => stripe.createCheckout(request(monthly)),
      () => stripe.collectRenewal({ ...ref, amountMinor: 1500, currency: "USD", idempotencyKey: "k" }),
      () => stripe.endSubscription(ref),
      () => stripe.setAutoRenew(ref, false),
      () => stripe.refund(ref, "pi_1"),
      () => stripe.checkAccount(account),
      () => collect(stripe.listRecentEvents(account, START)),
    ]) {
      const err = await call().then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(TemporaryError);
      expect((err as TemporaryError).retryAfterSeconds).toBe(30);
    }
    sim.setDown(false);
    sim.rateLimit(1, 7);
    await expect(stripe.getSnapshot(ref)).rejects.toMatchObject({
      name: "TemporaryError",
      retryAfterSeconds: 7,
    });
    expect((await stripe.getSnapshot(ref)).state).toBe("active");
  });

  it("treats no connection and a slow answer as temporary", async () => {
    const nowhere = new StripeProvider({
      secretKey: KEY,
      connectWebhookSecret: SECRET,
      apiBase: "http://127.0.0.1:9",
    });
    await expect(nowhere.checkAccount(account)).rejects.toBeInstanceOf(TemporaryError);
    const silent = await openSilentServer();
    const slow = new StripeProvider({
      secretKey: KEY,
      connectWebhookSecret: SECRET,
      apiBase: silent.url,
      timeoutMs: 100,
    });
    await expect(slow.checkAccount(account)).rejects.toBeInstanceOf(TemporaryError);
    await silent.close();
  });

  it("never puts keys or email addresses into errors", async () => {
    const bad = "sk_test_wrongkey_9876";
    const wrong = new StripeProvider({ secretKey: bad, connectWebhookSecret: SECRET, apiBase: sim.url });
    const errors = [
      await wrong
        .getSnapshot({ membershipId: "m", account, email: "ada@example.com" })
        .catch((e: unknown) => e),
      await stripe
        .createCheckout(request(monthly, { customer: { email: "ada@@example.com" } }))
        .catch((e: unknown) => e),
    ] as PermanentError[];
    for (const err of errors) {
      expect(err).toBeInstanceOf(PermanentError);
      const text = `${err.message} ${err.stack} ${JSON.stringify(err)} ${(err.cause as Error).message}`;
      expect(text).not.toMatch(/sk_test|9876|whsec|@example/);
    }
  });
});

describe("connecting an account", () => {
  it("creates it once, sends the creator to Stripe, and reports what is missing", async () => {
    const input = { email: "creator@example.com", country: "gb", creatorId: "c-1" };
    const { accountId } = await stripe.createConnectedAccount(input);
    expect((await stripe.createConnectedAccount(input)).accountId).toBe(accountId);
    const ref = { ...account, externalId: accountId };
    const before = await stripe.checkAccount(ref);
    expect(before).toMatchObject({ ok: false, country: "GB" });
    expect(before.problems).toContain("Add the bank account Stripe should pay into.");
    const link = await stripe.createOnboardingLink(accountId, {
      returnUrl: "https://rho.test/back",
      refreshUrl: "https://rho.test/again",
    });
    const done = await fetch(link.url, {
      method: "POST",
      body: new URLSearchParams({ action: "finish" }),
      redirect: "manual",
    });
    expect(done.headers.get("location")).toBe("https://rho.test/back");
    expect(await stripe.checkAccount(ref)).toMatchObject({ ok: true, problems: [] });
  });

  it("says so when the creator has disconnected us", async () => {
    sim.disconnectAccount("acct_creator");
    expect(await stripe.checkAccount(account)).toMatchObject({
      ok: false,
      problems: [expect.stringContaining("not connected")],
    });
    await expect(stripe.createCheckout(request(monthly))).rejects.toMatchObject({
      code: "stripe_account_disconnected",
    });
  });
});
