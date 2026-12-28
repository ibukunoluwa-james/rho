import { createHmac } from "node:crypto";
import type {
  CheckoutRequest,
  DomainEvent,
  MembershipBillingRef,
  PaymentAccountRef,
  PlanRef,
} from "@rho/core";
import { InvalidSignatureError, PermanentError, TemporaryError } from "@rho/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type PaystackSimulator, startPaystackSimulator } from "../../simulators/src/paystack.ts";
import { PaystackProvider, paystackAccountId } from "../src/paystack.ts";
import { collect, openInbox, openSilentServer } from "./stripe-inbox.ts";

const KEY = "sk_test_creatorsecret42";
const START = new Date("2026-02-01T08:00:00Z");
const DAY = 86_400_000;

let clock: Date;
let sim: PaystackSimulator;
let inbox: Awaited<ReturnType<typeof openInbox>>;
let paystack: PaystackProvider;
const account: PaymentAccountRef = {
  id: "row-1",
  provider: "paystack",
  externalId: paystackAccountId(KEY),
  secret: KEY,
};

const monthly: PlanRef = {
  id: "plan_m",
  name: "Monthly",
  kind: "renewing",
  period: { unit: "month", count: 1 },
  amountMinor: 500_000,
  currency: "NGN",
  providerRefs: {},
};
const pass: PlanRef = { ...monthly, id: "plan_p", kind: "fixed", period: { unit: "day", count: 30 } };

beforeEach(async () => {
  clock = START;
  inbox = await openInbox();
  sim = await startPaystackSimulator({ now: () => clock, webhookUrl: inbox.url });
  paystack = new PaystackProvider({ apiBase: sim.url, now: () => clock });
});
afterEach(async () => {
  await sim.close();
  await inbox.close();
});

const request = (plan: PlanRef, over: Partial<CheckoutRequest> = {}): CheckoutRequest => ({
  account,
  membershipId: "m-1",
  communityName: "Lagos Makers",
  plan,
  customer: { email: "tolu@example.com" },
  successUrl: "https://rho.test/ok?x=1",
  cancelUrl: "https://rho.test/no",
  ...over,
});
type Payment = Extract<DomainEvent, { type: "payment.succeeded" }>;
async function eventsFor(type: string): Promise<DomainEvent[]> {
  const m = inbox.last(type);
  return paystack.toDomainEvents(await paystack.verifyWebhook(m.body, m.headers, account), account);
}
async function buy(
  plan: PlanRef,
  over: Partial<CheckoutRequest> = {},
): Promise<{ paid: Payment; ref: MembershipBillingRef }> {
  const checkout = await paystack.createCheckout(request(plan, over));
  await sim.completeCheckout(checkout.reference);
  const [paid] = (await eventsFor("charge.success")) as [Payment];
  return {
    paid,
    ref: {
      membershipId: paid.membershipId,
      account,
      customerId: paid.customerId,
      authorization: paid.authorization,
      email: "tolu@example.com",
    },
  };
}
const renewal = (ref: MembershipBillingRef, idempotencyKey: string) => ({
  ...ref,
  amountMinor: 500_000,
  currency: "NGN",
  idempotencyKey,
});
const transactions = () => sim.state.accounts[0]!.transactions;

describe("account", () => {
  it("names the account without revealing the key", () => {
    expect(paystackAccountId(KEY)).toMatch(/^ps_[0-9a-f]{32}$/);
    expect(paystackAccountId(` ${KEY}\n`)).toBe(paystackAccountId(KEY));
    expect(paystackAccountId("sk_test_other")).not.toBe(paystackAccountId(KEY));
  });

  it("checks the key before it is saved", async () => {
    expect(await paystack.checkAccount(account)).toMatchObject({
      ok: true,
      defaultCurrency: "NGN",
      country: "NG",
      problems: [expect.stringContaining("test key")],
    });
    expect(await paystack.checkAccount({ ...account, secret: "pk_test_abc" })).toMatchObject({
      ok: false,
      problems: [expect.stringContaining("public key")],
    });
    expect((await paystack.checkAccount({ ...account, secret: "hello" })).ok).toBe(false);
    await sim.close();
    sim = await startPaystackSimulator({ secretKeys: ["sk_test_only"] });
    const strict = new PaystackProvider({ apiBase: sim.url });
    expect(await strict.checkAccount(account)).toMatchObject({
      ok: false,
      problems: [expect.stringContaining("did not accept")],
    });
  });
});

describe("checkout and payment messages", () => {
  it("saves a reusable card for renewing plans, and only offers cards there", async () => {
    const checkout = await paystack.createCheckout(request(monthly));
    expect(await (await fetch(checkout.url)).text()).not.toContain("pay-transfer");
    await sim.completeCheckout(checkout.reference);
    expect(await eventsFor("charge.success")).toEqual([
      {
        type: "payment.succeeded",
        provider: "paystack",
        providerPaymentId: checkout.reference,
        membershipId: "m-1",
        planId: monthly.id,
        amountMinor: 500_000,
        currency: "NGN",
        kind: "first",
        customerId: expect.stringMatching(/^CUS_/),
        authorization: expect.stringMatching(/^AUTH_/),
        occurredAt: START,
      },
    ]);
  });

  it("keeps no card for one-off passes or cards that cannot be reused", async () => {
    const { paid } = await buy(pass);
    expect(paid).toMatchObject({ kind: "fixed" });
    expect(paid.authorization).toBeUndefined();
    const checkout = await paystack.createCheckout(request(monthly));
    await sim.completeCheckout(checkout.reference, { reusable: false });
    expect(((await eventsFor("charge.success")) as Payment[])[0]!.authorization).toBeUndefined();
  });

  it("uses a new reference each time and needs an email address", async () => {
    const [a, b] = [
      await paystack.createCheckout(request(pass)),
      await paystack.createCheckout(request(pass)),
    ];
    expect(a.reference).not.toBe(b.reference);
    await expect(paystack.createCheckout(request(pass, { customer: {} }))).rejects.toMatchObject({
      code: "email_required",
    });
    await expect(paystack.createCheckout(request({ ...pass, currency: "EUR" }))).rejects.toMatchObject({
      userMessage: expect.stringContaining("currency"),
    });
  });

  it("counts CFA francs the way Paystack does and reads them back", async () => {
    const { paid } = await buy({ ...pass, amountMinor: 5000, currency: "XOF" });
    expect(transactions()[0]!.amount).toBe(500_000);
    expect(paid).toMatchObject({ amountMinor: 5000, currency: "XOF" });
  });

  it("checks the signature against the creator's own key", async () => {
    await buy(pass);
    const m = inbox.last("charge.success");
    const verified = await paystack.verifyWebhook(m.body, m.headers, account);
    expect(verified).toMatchObject({ eventType: "charge.success", accountExternalId: account.externalId });
    expect((await paystack.verifyWebhook(m.body, m.headers, account)).eventId).toBe(verified.eventId);
    const refuse = async (body: string, headers: Headers, who?: PaymentAccountRef) =>
      expect(paystack.verifyWebhook(body, headers, who)).rejects.toBeInstanceOf(InvalidSignatureError);
    await refuse(m.body.replace("500000", "900000"), m.headers, account);
    await refuse(m.body, m.headers, { ...account, secret: "sk_test_someoneelse" });
    await refuse(m.body, m.headers);
    await refuse(m.body, new Headers(), account);
    await refuse(m.body, new Headers({ "x-paystack-signature": "abc" }), account);
  });

  it("believes the verify address, not the message", async () => {
    const checkout = await paystack.createCheckout(request(pass));
    const body = JSON.stringify({
      event: "charge.success",
      data: { id: 1, status: "success", reference: checkout.reference, amount: 500_000 },
    });
    const headers = new Headers({
      "x-paystack-signature": createHmac("sha512", KEY).update(body).digest("hex"),
    });
    const verified = await paystack.verifyWebhook(body, headers, account);
    expect(await paystack.toDomainEvents(verified, account)).toEqual([]);
    const unknown = { ...verified, payload: { event: "charge.success", data: { reference: "nope" } } };
    expect(await paystack.toDomainEvents(unknown, account)).toEqual([]);
    expect(await paystack.toDomainEvents({ ...verified, eventType: "transfer.success" }, account)).toEqual(
      [],
    );
  });
});

describe("renewals", () => {
  it("charges the saved card once per attempt", async () => {
    const { ref } = await buy(monthly);
    clock = new Date(START.getTime() + 28 * DAY);
    const first = await paystack.collectRenewal(renewal(ref, "m-1:p1:0"));
    expect(first).toMatchObject({
      ok: true,
      event: {
        kind: "renewal",
        membershipId: "m-1",
        amountMinor: 500_000,
        occurredAt: clock,
        authorization: ref.authorization,
      },
    });
    expect(await paystack.collectRenewal(renewal(ref, "m-1:p1:0"))).toEqual(first);
    expect(transactions()).toHaveLength(2);
    await sim.flush();
    expect(await eventsFor("charge.success")).toEqual([first.ok && first.event]);
  });

  it("reports a declined card, and recovers on the next attempt", async () => {
    const { ref } = await buy(monthly);
    sim.setCard("tolu@example.com", "fails");
    expect(await paystack.collectRenewal(renewal(ref, "a0"))).toEqual({
      ok: false,
      pending: false,
      reason: "There was not enough money on the card.",
    });
    sim.setCard("tolu@example.com", "succeeds");
    expect(await paystack.collectRenewal(renewal(ref, "a0"))).toMatchObject({ ok: false });
    expect(await paystack.collectRenewal(renewal(ref, "a1"))).toMatchObject({ ok: true });
  });

  it("sends the member to their bank when the charge is paused", async () => {
    const { ref } = await buy(monthly);
    sim.setCard(ref.authorization!, "paused");
    const result = await paystack.collectRenewal(renewal(ref, "a0"));
    expect(result).toMatchObject({ ok: false, pending: false, updateUrl: expect.stringContaining("/pay/") });
    if (result.ok) throw new Error("not paused");
    await fetch(result.updateUrl!, { method: "POST", body: new URLSearchParams({ action: "pay" }) });
    await sim.flush();
    expect(await eventsFor("charge.success")).toMatchObject([{ kind: "renewal", membershipId: "m-1" }]);
  });

  it.each(["pending", "send_otp"] as const)(
    "waits for a %s charge, then learns the answer",
    async (behaviour) => {
      const { ref } = await buy(monthly);
      sim.setCard(ref.authorization!, behaviour);
      expect(await paystack.collectRenewal(renewal(ref, "a0"))).toMatchObject({ ok: false, pending: true });
      await sim.settle(transactions()[1]!.reference, behaviour === "pending");
      expect(await paystack.collectRenewal(renewal(ref, "a0"))).toMatchObject(
        behaviour === "pending" ? { ok: true } : { ok: false, pending: false },
      );
      expect(transactions()).toHaveLength(2);
    },
  );

  it("does not try without a usable card", async () => {
    const { ref } = await buy(monthly);
    expect(await paystack.collectRenewal(renewal({ ...ref, authorization: null }, "k"))).toMatchObject({
      ok: false,
      pending: false,
    });
    expect(await paystack.collectRenewal(renewal({ ...ref, authorization: "AUTH_gone" }, "k"))).toMatchObject(
      { ok: false, pending: false },
    );
  });

  it("has nothing to switch off at Paystack", async () => {
    const { ref } = await buy(monthly);
    const before = sim.state.requests.length;
    await paystack.setAutoRenew();
    await paystack.endSubscription();
    expect(sim.state.requests).toHaveLength(before);
    expect(paystack.selfManagedRenewals).toBe(true);
    expect(ref.authorization).toBeDefined();
  });
});

describe("refunds and disputes", () => {
  it("tells a partial refund from a full one, adding them up", async () => {
    const { paid } = await buy(pass);
    await sim.refund(paid.providerPaymentId, 200_000);
    expect(await eventsFor("refund.processed")).toMatchObject([
      {
        type: "payment.refunded",
        providerPaymentId: paid.providerPaymentId,
        amountRefundedMinor: 200_000,
        full: false,
      },
    ]);
    await sim.refund(paid.providerPaymentId, 100_000);
    expect(await eventsFor("refund.processed")).toMatchObject([
      { amountRefundedMinor: 300_000, full: false },
    ]);
    await sim.refund(paid.providerPaymentId);
    expect(await eventsFor("refund.processed")).toMatchObject([{ amountRefundedMinor: 500_000, full: true }]);
    // The original payment message, handled only now.
    expect(await eventsFor("charge.success")).toMatchObject([{ type: "payment.refunded", full: true }]);
  });

  it("refunds once, however often it is asked", async () => {
    const { paid, ref } = await buy(pass);
    await paystack.refund(ref, paid.providerPaymentId);
    await paystack.refund(ref, paid.providerPaymentId);
    expect(sim.state.accounts[0]!.refunds).toHaveLength(1);
    await sim.processRefunds();
    expect(await eventsFor("refund.processed")).toMatchObject([{ full: true }]);
    await paystack.refund(ref, paid.providerPaymentId);
    await expect(paystack.refund(ref, "nope")).rejects.toMatchObject({ code: "payment_not_found" });
  });

  it("says so when Paystack could not carry out our refund", async () => {
    const { paid, ref } = await buy(pass);
    await paystack.refund(ref, paid.providerPaymentId);
    await sim.processRefunds("failed");
    await expect(paystack.refund(ref, paid.providerPaymentId)).rejects.toMatchObject({
      code: "refund_failed",
    });
  });

  it("follows a dispute that is won and one that is lost", async () => {
    const { paid } = await buy(pass);
    await sim.openDispute(paid.providerPaymentId);
    expect(await eventsFor("charge.dispute.create")).toEqual([
      {
        type: "dispute.changed",
        provider: "paystack",
        providerPaymentId: paid.providerPaymentId,
        state: "open",
        occurredAt: START,
      },
    ]);
    clock = new Date(START.getTime() + DAY);
    await sim.closeDispute(paid.providerPaymentId, "won");
    expect(await eventsFor("charge.dispute.resolve")).toMatchObject([{ state: "won", occurredAt: clock }]);
    await sim.openDispute(paid.providerPaymentId);
    await sim.closeDispute(paid.providerPaymentId, "lost");
    expect(await eventsFor("charge.dispute.resolve")).toMatchObject([{ state: "lost" }]);
  });
});

describe("catching up", () => {
  it("finds a missed purchase before a removal", async () => {
    sim.dropWebhooks(1);
    const checkout = await paystack.createCheckout(request(monthly));
    await sim.completeCheckout(checkout.reference);
    const found = await paystack.getSnapshot({ membershipId: "m-1", account, email: "tolu@example.com" });
    expect(found).toMatchObject({
      state: "unknown",
      autoRenew: false,
      payments: [{ providerPaymentId: checkout.reference, membershipId: "m-1" }],
    });
    expect(
      (await paystack.getSnapshot({ membershipId: "m-2", account, email: "tolu@example.com" })).payments,
    ).toEqual([]);
    expect(
      (await paystack.getSnapshot({ membershipId: "m-1", account, email: "new@example.com" })).payments,
    ).toEqual([]);
    await sim.refund(checkout.reference);
    expect(
      (await paystack.getSnapshot({ membershipId: "m-1", account, email: "tolu@example.com" })).payments,
    ).toEqual([]);
  });

  it("recovers dropped payments, refunds and disputes across pages, oldest first", async () => {
    sim.dropWebhooks(10_000);
    const references: string[] = [];
    for (let i = 0; i < 130; i++) {
      clock = new Date(START.getTime() + i * 60_000);
      const { reference } = await paystack.createCheckout(
        request(pass, { membershipId: `m-${i}`, customer: { email: `p${i}@example.com` } }),
      );
      await sim.completeCheckout(reference);
      references.push(reference);
    }
    clock = new Date(START.getTime() + DAY);
    await sim.refund(references[0]!);
    await sim.refund(references[1]!, 1000);
    await sim.openDispute(references[2]!);
    expect(inbox.messages).toEqual([]);

    const events = await collect(paystack.listRecentEvents(account, START));
    const payments = events.filter((e): e is Payment => e.type === "payment.succeeded");
    // The fully refunded payment is no longer listed as successful. Its refund is.
    expect(payments).toHaveLength(129);
    expect(payments[0]!.membershipId).toBe("m-1");
    expect(
      events
        .slice(-3)
        .map((e) => e.type)
        .sort(),
    ).toEqual(["dispute.changed", "payment.refunded", "payment.refunded"]);
    expect(events).toContainEqual(
      expect.objectContaining({ type: "payment.refunded", providerPaymentId: references[0], full: true }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "payment.refunded",
        providerPaymentId: references[1],
        full: false,
        amountRefundedMinor: 1000,
      }),
    );
    expect(await collect(paystack.listRecentEvents(account, new Date(clock.getTime() + 1000)))).toEqual([]);
  });
});

describe("when Paystack has trouble", () => {
  it("asks to try again later, and says when", async () => {
    const { paid, ref } = await buy(monthly);
    const m = inbox.last("charge.success");
    const verified = await paystack.verifyWebhook(m.body, m.headers, account);
    sim.setDown(true, { retryAfterSeconds: 45 });
    for (const call of [
      () => paystack.checkAccount(account),
      () => paystack.createCheckout(request(pass)),
      () => paystack.toDomainEvents(verified, account),
      () => paystack.getSnapshot(ref),
      () => paystack.collectRenewal(renewal(ref, "k")),
      () => paystack.refund(ref, paid.providerPaymentId),
      () => collect(paystack.listRecentEvents(account, START)),
    ]) {
      const err = await call().then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(TemporaryError);
      expect((err as TemporaryError).retryAfterSeconds).toBe(45);
    }
    sim.setDown(false);
    sim.rateLimit(1, 3);
    await expect(paystack.getSnapshot(ref)).rejects.toMatchObject({
      name: "TemporaryError",
      retryAfterSeconds: 3,
    });
    const nowhere = new PaystackProvider({ apiBase: "http://127.0.0.1:9" });
    await expect(nowhere.getSnapshot(ref)).rejects.toBeInstanceOf(TemporaryError);
    const silent = await openSilentServer();
    const slow = new PaystackProvider({ apiBase: silent.url, timeoutMs: 100 });
    await expect(slow.getSnapshot(ref)).rejects.toThrow(/took too long/);
    await silent.close();
  });

  it("never puts keys, cards or email addresses into errors", async () => {
    await sim.close();
    sim = await startPaystackSimulator({ secretKeys: ["sk_test_only"] });
    const strict = new PaystackProvider({ apiBase: sim.url });
    const errors = [
      await strict.getSnapshot({ membershipId: "m", account, customerId: "CUS_1" }).catch((e: unknown) => e),
      await strict
        .createCheckout(
          request(pass, {
            account: { ...account, secret: "sk_test_only" },
            customer: { email: "tolu@@example" },
          }),
        )
        .catch((e: unknown) => e),
      await strict
        .getSnapshot({ membershipId: "m", account: { ...account, secret: undefined } })
        .catch((e: unknown) => e),
    ] as PermanentError[];
    for (const err of errors) {
      expect(err).toBeInstanceOf(PermanentError);
      expect(`${err.message} ${err.stack} ${JSON.stringify(err)}`).not.toMatch(
        /sk_test|creatorsecret|@example|AUTH_/,
      );
    }
  });
});
