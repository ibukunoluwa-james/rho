import { DAY, HOUR, MINUTE } from "@rho/core";
import { schema as s } from "@rho/db";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { collectDueRenewals } from "../src/renewals.ts";
import { type Person, World, type WorldOptions } from "../src/testing.ts";

let w: World;
const start = async (opts?: WorldOptions) => {
  w = await World.create(opts);
  return w;
};
afterEach(() => w.close());
afterAll(() => World.dispose());
const MONTH = 31 * DAY;
const pays = (p: Person) => {
  w.provider.onCharge = (req) => ({
    ok: true,
    event: w.payment(p, {
      kind: "renewal",
      providerPaymentId: req.idempotencyKey,
      amountMinor: req.amountMinor,
      currency: req.currency,
    }),
  });
};

describe("renewals our worker collects (Paystack)", () => {
  it("charges the saved card when the paid time ends, once, and extends from the billing day", async () => {
    await start({ provider: "paystack" });
    const ada = await w.member("ada");
    expect((await w.row(ada)).authorizationEnc).not.toContain("auth_ada");
    pays(ada);
    w.jump(MONTH - MINUTE);
    await w.tick();
    expect(w.provider.charges).toHaveLength(0);
    w.jump(20 * MINUTE);
    await Promise.all([collectDueRenewals(w.ctx), collectDueRenewals(w.ctx)]);
    await w.tick();
    expect(w.provider.charges).toHaveLength(1);
    expect(w.provider.charges[0]).toMatchObject({ authorization: "auth_ada", amountMinor: 1000 });
    const m = await w.row(ada);
    expect(m.paidThrough).toEqual(new Date("2026-05-10T12:00:00Z"));
    expect(m.nextChargeAt).toEqual(m.paidThrough);
  });

  it("tries again after about 4 and 20 hours, tells the member once, then removes", async () => {
    await start({ provider: "paystack" });
    const ada = await w.member("ada");
    w.jump(MONTH);
    const at: number[] = [];
    const due = w.clock.now.getTime();
    w.provider.onCharge = () => {
      at.push(Math.round((w.clock.now.getTime() - due) / HOUR));
      return {
        ok: false,
        pending: false,
        reason: "Insufficient funds",
        updateUrl: "https://pay.test/update",
      };
    };
    await w.wait(24 * HOUR - MINUTE, HOUR);
    expect(at).toHaveLength(3);
    expect(at[0]).toBeLessThanOrEqual(1);
    expect(at[1]).toBeGreaterThanOrEqual(4);
    expect(at[2]).toBeGreaterThanOrEqual(20);
    expect(new Set(w.provider.charges.map((c) => c.idempotencyKey)).size).toBe(3);
    expect(w.isInside(ada)).toBe(true);
    expect(await w.notes("renewal_failed")).toHaveLength(1);
    expect((await w.row(ada)).paymentUpdateUrl).toBe("https://pay.test/update");
    await w.wait(HOUR, 30 * MINUTE);
    expect(w.isInside(ada)).toBe(false);
  });

  it("keeps the member when the second try works", async () => {
    await start({ provider: "paystack" });
    const ada = await w.member("ada");
    w.jump(MONTH);
    await w.wait(2 * HOUR, HOUR);
    expect((await w.row(ada)).lastRenewalError).toBe("Card declined");
    pays(ada);
    await w.wait(30 * HOUR, 2 * HOUR);
    expect(w.isInside(ada)).toBe(true);
    expect(await w.row(ada)).toMatchObject({
      lastRenewalError: null,
      chargeAttempts: 0,
      paidThrough: new Date("2026-05-10T12:00:00Z"),
    });
  });

  it("does not charge somebody who cancelled, was removed, or whose card cannot be reused", async () => {
    await start({ provider: "paystack" });
    const ada = await w.member("ada");
    const bo = await w.visitor("bo");
    await w.pay(bo, { authorization: undefined });
    expect((await w.row(bo)).autoRenew).toBe(false);
    await w.apply({
      type: "subscription.changed",
      provider: "paystack",
      membershipId: ada.membershipId,
      autoRenew: false,
      occurredAt: new Date(w.clock.now.getTime() + 1),
    });
    w.jump(MONTH);
    await w.wait(2 * HOUR, HOUR);
    expect(w.provider.charges).toHaveLength(0);
    expect(w.isInside(ada)).toBe(false);
    expect(w.isInside(bo)).toBe(false);
  });

  it("survives an outage at the moment of the charge", async () => {
    await start({ provider: "paystack" });
    const ada = await w.member("ada");
    pays(ada);
    w.jump(MONTH);
    w.provider.down = true;
    await w.wait(3 * HOUR, HOUR);
    expect((await w.row(ada)).chargeAttempts).toBe(0);
    w.provider.down = false;
    await w.wait(HOUR, 20 * MINUTE);
    expect((await w.row(ada)).paidThrough).toEqual(new Date("2026-05-10T12:00:00Z"));
  });

  it("charges first and removes later when our own server was off for days", async () => {
    await start({ provider: "paystack" });
    const ada = await w.member("ada");
    const bo = await w.member("bo");
    w.provider.onCharge = (req) =>
      req.membershipId === ada.membershipId
        ? { ok: true, event: w.payment(ada, { kind: "renewal", providerPaymentId: req.idempotencyKey }) }
        : { ok: false, pending: false, reason: "Card declined" };
    w.jump(MONTH + 3 * DAY);
    await w.wait(10 * MINUTE, 5 * MINUTE);
    expect(w.isInside(ada)).toBe(true);
    expect(w.platform.count("remove:ada")).toBe(0);
    expect(w.isInside(bo)).toBe(false);
    expect(new Set(w.provider.charges.map((c) => c.idempotencyKey)).size).toBe(2);
  });

  it("charges the price the member agreed to, not the plan's new price", async () => {
    await start({ provider: "paystack" });
    const ada = await w.member("ada");
    await w.ctx.db.update(s.plans).set({ amountMinor: 5000 }).where(eq(s.plans.id, w.monthly.id));
    pays(ada);
    w.jump(MONTH);
    await w.tick();
    expect(w.provider.charges[0]?.amountMinor).toBe(1000);
  });
});

describe("renewals the provider collects (Stripe)", () => {
  it("retries the open invoice after a failure and extends when it is paid", async () => {
    await start();
    const ada = await w.member("ada");
    w.jump(MONTH);
    await w.apply({
      type: "renewal.failed",
      provider: "stripe",
      membershipId: ada.membershipId,
      reason: "Your card has expired.",
      occurredAt: w.ctx.now(),
    });
    w.provider.onCharge = () => ({
      ok: true,
      event: w.payment(ada, {
        kind: "renewal",
        periodStart: new Date("2026-04-10T12:00:00Z"),
        periodEnd: new Date("2026-05-10T12:00:00Z"),
      }),
    });
    await w.wait(3 * HOUR, HOUR);
    expect(w.provider.charges).toHaveLength(0);
    await w.wait(3 * HOUR, HOUR);
    expect(w.provider.charges).toHaveLength(1);
    expect((await w.row(ada)).lastRenewalError).toBeNull();
  });

  it("keeps asking the provider to stop charging until it answers", async () => {
    await start();
    const ada = await w.member("ada");
    const [p] = await w.ctx.db.select().from(s.payments);
    w.jump(DAY);
    w.provider.down = true;
    await w.apply({
      type: "payment.refunded",
      provider: "stripe",
      providerPaymentId: p?.providerPaymentId ?? "",
      amountRefundedMinor: 1000,
      full: true,
      occurredAt: w.ctx.now(),
    });
    await w.drain();
    expect(w.isInside(ada)).toBe(false);
    expect((await w.row(ada)).billingEndedAt).toBeNull();
    await w.wait(HOUR, 20 * MINUTE);
    w.provider.down = false;
    await w.wait(HOUR, 20 * MINUTE);
    expect(w.provider.ended).toEqual(["sub_ada"]);
    expect((await w.row(ada)).billingEndedAt).not.toBeNull();
  });

  it("finds a payment whose message never came, within the hour", async () => {
    await start();
    const ada = await w.visitor("ada");
    await w.tick();
    w.provider.history.push(w.payment(ada));
    await w.wait(65 * MINUTE, 5 * MINUTE);
    expect(w.isInside(ada)).toBe(true);
  });

  it("processes a saved message again until it works", async () => {
    await start();
    const { saveEvent } = await import("../src/events.ts");
    const ada = await w.visitor("ada");
    const webhook = { eventId: "evt_1", eventType: "invoice.paid", payload: { events: [w.payment(ada)] } };
    w.provider.down = true;
    expect(await saveEvent(w.ctx, "stripe", w.account.id, webhook)).not.toBeNull();
    expect(await saveEvent(w.ctx, "stripe", w.account.id, webhook)).toBeNull();
    await w.drain();
    expect(w.isInside(ada)).toBe(false);
    w.provider.down = false;
    await w.wait(5 * MINUTE, MINUTE);
    expect(w.isInside(ada)).toBe(true);
  });
});
