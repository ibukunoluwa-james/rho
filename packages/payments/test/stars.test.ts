import { InvalidSignatureError, PermanentError, type PlanRef, TemporaryError } from "@rho/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startTelegramSimulator, type TelegramSimulator } from "../../simulators/src/telegram.ts";
import type { SimBot, SimUser } from "../../simulators/src/telegram-types.ts";
import { decodeInvoicePayload, encodeInvoicePayload, StarsProvider } from "../src/stars.ts";

const DAY = 86_400_000;
const MEMBERSHIP = "11111111-2222-4333-8444-555555555555";
const monthly: PlanRef = {
  id: "7d8f9a10-1111-4222-8333-444455556666",
  name: "Monthly",
  kind: "renewing",
  period: { unit: "day", count: 30 },
  amountMinor: 500,
  currency: "XTR",
  providerRefs: {},
};

let sim: TelegramSimulator;
let stars: StarsProvider;
let bot: SimBot;
let user: SimUser;
let time: number;
const now = () => new Date(time);

beforeEach(async () => {
  time = Date.parse("2027-01-01T00:00:00Z");
  sim = await startTelegramSimulator({ managerToken: "42:MANAGER_token_1234567890", now, retryDelayMs: 1 });
  stars = new StarsProvider({ apiRoot: sim.url, now, timeoutMs: 2000 });
  bot = sim.state.addBot({ id: 777, token: "777:SECRETSECRETSECRET", name: "Bot", username: "test_bot" });
  user = sim.controls.createUser({ firstName: "Bola" });
});
afterEach(() => sim.close());

const account = () => ({ id: "acc", provider: "stars" as const, externalId: "777", secret: bot.token });
const ref = (extra: Record<string, unknown> = {}) => ({
  membershipId: MEMBERSHIP,
  account: account(),
  externalUserId: String(user.id),
  ...extra,
});
const checkout = (plan: PlanRef = monthly, membershipId = MEMBERSHIP) =>
  stars.createCheckout({
    account: account(),
    membershipId,
    communityName: "Ada Club",
    plan,
    customer: {},
    successUrl: "",
    cancelUrl: "",
  });

/** There is no webhook in these tests, so the updates stay in the bot's queue until read. */
async function buy(plan?: PlanRef, membershipId?: string): Promise<string> {
  const { url } = await checkout(plan, membershipId);
  const paying = sim.controls.payInvoice({ userId: user.id, link: url });
  const query = bot.queue.at(-1)?.pre_checkout_query as { id: string };
  sim.state.checkouts.get(query.id)?.({ ok: true });
  const { chargeId } = await paying;
  if (!chargeId) throw new Error("not paid");
  return chargeId;
}
async function eventsOf(update: unknown) {
  const webhook = await stars.verifyWebhook(
    JSON.stringify(update),
    new Headers({ "x-telegram-bot-api-secret-token": "s3cret" }),
    account(),
    { secretToken: "s3cret" },
  );
  return stars.toDomainEvents(webhook, account());
}
async function recent(since = 0) {
  const events = [];
  for await (const e of stars.listRecentEvents(account(), new Date(since))) events.push(e);
  return events;
}
const failure = async (work: Promise<unknown>) => {
  try {
    await work;
  } catch (err) {
    return err as PermanentError & TemporaryError;
  }
  throw new Error("expected this to fail");
};

describe("invoices", () => {
  it("fits the ids in Telegram's 128 bytes and reads them back", () => {
    const issuedAt = new Date("2027-01-01T00:00:00Z");
    const payload = encodeInvoicePayload({ membershipId: MEMBERSHIP, planId: monthly.id, issuedAt });
    expect(payload.length).toBeLessThan(64);
    expect(decodeInvoicePayload(payload)).toEqual({ membershipId: MEMBERSHIP, planId: monthly.id, issuedAt });
    const other = encodeInvoicePayload({ membershipId: "m.1 é", planId: "p", issuedAt });
    expect(decodeInvoicePayload(other)?.membershipId).toBe("m.1 é");
    for (const bad of ["", "x", "rho1.a.b", "rho1.a.b.c", "rho2.~YQ.~YQ.1", `${payload}.x`])
      expect(decodeInvoicePayload(bad)).toBeNull();
    expect(() => encodeInvoicePayload({ membershipId: "x".repeat(90), planId: "p", issuedAt })).toThrow(
      PermanentError,
    );
  });

  it("makes subscriptions of 30 days and one-time invoices", async () => {
    await checkout();
    await checkout({
      ...monthly,
      kind: "fixed",
      period: { unit: "month", count: 3 },
      amountMinor: 25_000,
      name: "A plan name that is longer than Telegram allows",
    });
    const [first, second] = [...sim.state.invoices.values()];
    expect(first).toMatchObject({ amount: 500, subscriptionPeriod: 2_592_000 });
    expect(second?.subscriptionPeriod).toBeUndefined();
    expect(second?.title).toHaveLength(32);
  });

  it("refuses plans Telegram cannot sell", async () => {
    const cases: [Partial<PlanRef>, string][] = [
      [{ period: { unit: "month", count: 1 } }, "bad_period"],
      [{ period: { unit: "day", count: 60 } }, "bad_period"],
      [{ amountMinor: 10_001 }, "price_too_high"],
      [{ amountMinor: 0 }, "bad_price"],
      [{ amountMinor: 1.5 }, "bad_price"],
      [{ currency: "USD" }, "wrong_currency"],
    ];
    for (const [change, code] of cases)
      expect((await failure(checkout({ ...monthly, ...change }))).code).toBe(code);
  });
});

describe("messages from Telegram", () => {
  it("only accepts the right secret", async () => {
    const body = JSON.stringify({ update_id: 5, message: {} });
    const headers = new Headers({ "x-telegram-bot-api-secret-token": "right" });
    expect(await stars.verifyWebhook(body, headers, account(), { secretToken: "right" })).toMatchObject({
      eventId: "5",
      eventType: "message",
      accountExternalId: "777",
    });
    for (const work of [
      stars.verifyWebhook(body, headers, account(), { secretToken: "wrong" }),
      stars.verifyWebhook(body, new Headers(), account(), { secretToken: "right" }),
      stars.verifyWebhook(body, headers, account()),
    ])
      expect(await failure(work)).toBeInstanceOf(InvalidSignatureError);
    const configured = new StarsProvider({ webhookSecretFor: async () => "right" });
    expect((await configured.verifyWebhook(body, headers, account())).eventId).toBe("5");
    expect((await failure(configured.verifyWebhook("{", headers, account()))).code).toBe("not_an_update");
  });

  it("reads first payments, renewals, one-time payments and refunds", async () => {
    const charge = await buy();
    expect(await eventsOf(bot.queue.at(-1))).toEqual([
      {
        type: "payment.succeeded",
        provider: "stars",
        providerPaymentId: charge,
        membershipId: MEMBERSHIP,
        planId: monthly.id,
        amountMinor: 500,
        currency: "XTR",
        kind: "first",
        periodStart: now(),
        periodEnd: new Date(time + 30 * DAY),
        subscriptionId: charge,
        customerId: String(user.id),
        occurredAt: now(),
      },
    ]);
    sim.controls.advance({ days: 30 });
    const [renewal] = await eventsOf(bot.queue.at(-1));
    expect(renewal).toMatchObject({ kind: "renewal", periodEnd: new Date(time + 60 * DAY) });
    expect(renewal).not.toHaveProperty("subscriptionId");

    const once = await buy({ ...monthly, kind: "fixed" });
    const [fixed] = await eventsOf(bot.queue.at(-1));
    expect(fixed).toMatchObject({ kind: "fixed", providerPaymentId: once });
    expect(fixed).not.toHaveProperty("periodEnd");

    await stars.refund(ref(), once);
    expect(await eventsOf(bot.queue.at(-1))).toMatchObject([
      { type: "payment.refunded", providerPaymentId: once, amountRefundedMinor: 500, full: true },
    ]);
  });

  it("reads subscription changes and ignores everything else", async () => {
    await buy();
    sim.controls.cancelSubscription({ userId: user.id });
    expect(await eventsOf(bot.queue.at(-1))).toMatchObject([
      { type: "subscription.changed", autoRenew: false, membershipId: MEMBERSHIP },
    ]);
    sim.controls.resumeSubscription({ userId: user.id });
    expect(await eventsOf(bot.queue.at(-1))).toMatchObject([{ autoRenew: true }]);
    sim.controls.setFailRenewals({ userId: user.id, fail: true });
    sim.controls.advance({ days: 31 });
    expect(await eventsOf(bot.queue.at(-1))).toMatchObject([{ type: "renewal.failed" }]);
    expect(await eventsOf({ update_id: 1, message: { date: 1, chat: { id: 1 }, text: "hi" } })).toEqual([]);
    const foreign = { user: { id: 1 }, invoice_payload: "somebody-elses", state: "canceled" };
    expect(await eventsOf({ update_id: 1, subscription: foreign })).toEqual([]);
  });
});

describe("finding out what happened without messages", () => {
  it("recovers payments, renewals and refunds that never arrived", async () => {
    const charge = await buy();
    time += 31 * DAY;
    sim.controls.advance({ to: now() });
    await stars.refund(ref(), charge);
    bot.queue.length = 0;
    expect(await recent()).toMatchObject([
      { type: "payment.succeeded", kind: "first", providerPaymentId: charge, subscriptionId: charge },
      { type: "payment.succeeded", kind: "renewal" },
      { type: "payment.refunded", providerPaymentId: charge, amountRefundedMinor: 500 },
    ]);
    expect(await recent(time - DAY / 2)).toHaveLength(1);
  });

  it("describes a membership from its transactions", async () => {
    expect(await stars.getSnapshot(ref())).toEqual({ state: "unknown", autoRenew: false, payments: [] });
    const charge = await buy();
    await buy(monthly, "99999999-2222-4333-8444-555555555555");
    const active = await stars.getSnapshot(ref());
    expect(active.state).toBe("active");
    expect(active.payments.map((p) => p.providerPaymentId)).toEqual([charge]);
    time += 31 * DAY;
    expect(await stars.getSnapshot(ref())).toMatchObject({ state: "ended", autoRenew: false });
  });

  it("does not count a refunded payment", async () => {
    const charge = await buy();
    await stars.refund(ref(), charge);
    expect(await stars.getSnapshot(ref())).toEqual({ state: "unknown", autoRenew: false, payments: [] });
  });

  it("finds the newest of thousands of transactions, then needs one call per check", async () => {
    const source = { type: "user", transaction_type: "gift_purchase" };
    for (let i = 0; i < 2345; i++)
      bot.transactions.push({ id: `old${i}`, amount: 1, date: time / 1000 - (2345 - i) * 3600, source });
    const charge = await buy();
    const before = countCalls();
    expect((await stars.getSnapshot(ref())).payments[0]?.providerPaymentId).toBe(charge);
    expect(before.count()).toBeLessThan(25);
    const second = countCalls();
    time += 1000;
    const again = await buy();
    const snapshot = await stars.getSnapshot(ref());
    expect(snapshot.payments.map((p) => p.providerPaymentId)).toEqual([charge, again]);
    expect(second.count()).toBe(1);
    const many = countCalls();
    await Promise.all([stars.getSnapshot(ref()), stars.getSnapshot(ref())]);
    expect(many.count()).toBe(2);
    // Going further back than what was read before.
    expect((await recent()).length).toBe(2);
  });

  it.each([1, 99, 100, 101, 200, 400, 401, 799])("misses nothing with %i older rows", async (older) => {
    for (let i = 0; i < older; i++)
      bot.transactions.push({
        id: `o${i}`,
        amount: 1,
        date: time / 1000 - 90 * 86_400 + i,
        source: { type: "other" },
      });
    const charge = await buy();
    expect((await stars.getSnapshot(ref())).payments.map((p) => p.providerPaymentId)).toEqual([charge]);
  });

  function countCalls() {
    const start = calls;
    return { count: () => calls - start };
  }
  let calls = 0;
  beforeEach(() => {
    calls = 0;
    const list = bot.transactions;
    const slice = list.slice.bind(list);
    list.slice = (...args) => {
      calls += 1;
      return slice(...args);
    };
  });
});

describe("changing a subscription", () => {
  it("turns renewal off, allows it again, and stops for good", async () => {
    const charge = await buy();
    const [sub] = sim.state.subscriptions;
    await stars.setAutoRenew(ref({ subscriptionId: charge }), false);
    expect(sub).toMatchObject({ canceled: true, botCanceled: true });
    expect(() => sim.controls.resumeSubscription({ userId: user.id })).toThrow();
    await stars.setAutoRenew(ref({ subscriptionId: charge }), true);
    sim.controls.resumeSubscription({ userId: user.id });
    expect(sub?.canceled).toBe(false);
    await stars.endSubscription(ref({ subscriptionId: charge }));
    await stars.endSubscription(ref({ subscriptionId: charge }));
    time += 31 * DAY;
    expect(sim.controls.advance({ to: now() })).toMatchObject({ renewed: 0, ended: 1 });
    await stars.endSubscription(ref({ subscriptionId: charge }));
    expect((await failure(stars.setAutoRenew(ref({ subscriptionId: charge }), true))).code).toBe(
      "subscription_ended",
    );
  });

  it("finds the right id when the saved one is missing or belongs to a renewal", async () => {
    await buy();
    time += 31 * DAY;
    sim.controls.advance({ to: now() });
    const renewalId = bot.transactions.at(-1)?.id;
    await stars.endSubscription(ref({ subscriptionId: renewalId }));
    expect(sim.state.subscriptions[0]?.canceled).toBe(true);
  });

  it("succeeds when there is nothing to stop", async () => {
    await stars.endSubscription(ref());
    expect((await failure(stars.endSubscription(ref({ externalUserId: null })))).code).toBe(
      "telegram_user_missing",
    );
  });

  it("refunds once, and treats a second try as done", async () => {
    const charge = await buy();
    await stars.refund(ref(), charge);
    await stars.refund(ref(), charge);
    expect(bot.starBalance).toBe(0);
    expect(await failure(stars.refund(ref(), "nope"))).toBeInstanceOf(PermanentError);
  });

  it("cannot force a renewal, but notices one that already happened", async () => {
    const request = { ...ref(), amountMinor: 500, currency: "XTR", idempotencyKey: "k" };
    expect(await stars.collectRenewal(request)).toMatchObject({ ok: false, pending: false });
    const charge = await buy();
    expect(await stars.collectRenewal(request)).toMatchObject({
      ok: true,
      event: { providerPaymentId: charge },
    });
  });
});

describe("failures", () => {
  it("checks the account", async () => {
    expect(await stars.checkAccount(account())).toEqual({ ok: true, defaultCurrency: "XTR", problems: [] });
    expect((await stars.checkAccount({ ...account(), externalId: "5" })).ok).toBe(false);
    expect((await stars.checkAccount({ ...account(), secret: "777:wrongwrongwrong" })).problems[0]).toContain(
      "no longer accepts",
    );
  });

  it("maps outages and never shows the token", async () => {
    const secret = "SECRETSECRETSECRET";
    const errors: Error[] = [];
    sim.controls.setRateLimit({ retryAfter: 9 });
    const slow = await failure(stars.getSnapshot(ref()));
    expect(slow).toBeInstanceOf(TemporaryError);
    expect(slow.retryAfterSeconds).toBe(9);
    sim.controls.setDown({ down: true });
    errors.push(slow, await failure(stars.getSnapshot(ref())));
    sim.controls.setDown({ down: false });
    const nowhere = new StarsProvider({ apiRoot: "http://127.0.0.1:9", timeoutMs: 300 });
    errors.push(await failure(nowhere.getSnapshot(ref())));
    expect(errors.every((e) => e instanceof TemporaryError)).toBe(true);
    bot.token = "777:rotated_rotated";
    errors.push(
      await failure(stars.getSnapshot({ ...ref(), account: { ...account(), secret: `777:${secret}` } })),
    );
    for (const err of errors)
      expect([err.message, err.stack, String(err.cause)].join("\n")).not.toContain(secret);
  });
});
