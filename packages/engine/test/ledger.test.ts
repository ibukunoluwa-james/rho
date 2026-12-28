import { DAY, HOUR } from "@rho/core";
import { schema as s } from "@rho/db";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { World, type WorldOptions } from "../src/testing.ts";

let w: World;
const start = async (opts?: WorldOptions) => {
  w = await World.create(opts);
  return w;
};
afterEach(() => w.close());
afterAll(() => World.dispose());

describe("paying", () => {
  it("lets a member in after the first payment, once, even when the message comes twice", async () => {
    await start();
    const ada = await w.visitor("ada");
    expect(w.isInside(ada)).toBe(false);
    const event = w.payment(ada);
    await Promise.all([w.apply(event), w.apply(event)]);
    await w.apply(event);
    await w.drain();
    const m = await w.row(ada);
    expect(m).toMatchObject({
      desired: "in",
      actual: "in",
      desiredReason: "paid",
      autoRenew: true,
      planKind: "renewing",
      priceMinor: 1000,
    });
    expect(m.paidThrough).toEqual(new Date("2026-04-10T12:00:00Z"));
    expect(m.removeAt).toEqual(new Date("2026-04-11T12:00:00Z"));
    expect(await w.ctx.db.select().from(s.payments)).toHaveLength(1);
    expect(w.platform.count("admit:ada")).toBe(1);
    expect(await w.notes("joined")).toHaveLength(1);
  });

  it("extends on renewal and keeps the billing day", async () => {
    await start({ now: new Date("2026-01-31T10:00:00Z") });
    const ada = await w.member("ada");
    expect((await w.row(ada)).paidThrough).toEqual(new Date("2026-02-28T10:00:00Z"));
    w.clock.now = new Date("2026-02-28T10:05:00Z");
    await w.pay(ada, {
      kind: "renewal",
      periodStart: new Date("2026-02-28T10:00:00Z"),
      periodEnd: new Date("2026-03-31T10:00:00Z"),
    });
    expect((await w.row(ada)).paidThrough).toEqual(new Date("2026-03-31T10:00:00Z"));
    expect(w.platform.count("admit:ada")).toBe(1);
  });

  it("gives the same result when the renewal arrives before the first payment", async () => {
    await start();
    const ada = await w.visitor("ada");
    const first = w.payment(ada);
    const t = w.clock.now.getTime();
    const renewal = w.payment(ada, {
      kind: "renewal",
      occurredAt: new Date(t + 31 * DAY),
      periodStart: new Date("2026-04-10T12:00:00Z"),
      periodEnd: new Date("2026-05-10T12:00:00Z"),
    });
    w.jump(31 * DAY);
    await w.apply(renewal);
    await w.apply(first);
    await w.drain();
    expect(await w.row(ada)).toMatchObject({
      desired: "in",
      autoRenew: true,
      paidThrough: new Date("2026-05-10T12:00:00Z"),
    });
  });

  it("adds a second pass to the time that is left", async () => {
    await start();
    const ada = await w.member("ada", { kind: "fixed" });
    expect((await w.row(ada)).removeAt).toEqual(new Date(w.clock.now.getTime() + 30 * DAY));
    const firstEnd = (await w.row(ada)).paidThrough?.getTime() ?? 0;
    w.jump(10 * DAY);
    await w.offer(ada.membershipId, w.pass);
    await w.pay(ada, { kind: "fixed" });
    expect((await w.row(ada)).paidThrough?.getTime()).toBe(firstEnd + 30 * DAY);
  });

  it("starts a late pass from the day it is paid", async () => {
    await start();
    const ada = await w.member("ada", { kind: "fixed" });
    w.jump(31 * DAY);
    await w.tick();
    expect(w.isInside(ada)).toBe(false);
    await w.offer(ada.membershipId, w.pass);
    await w.pay(ada, { kind: "fixed" });
    expect((await w.row(ada)).paidThrough?.getTime()).toBe(w.clock.now.getTime() + 30 * DAY);
    expect(w.isInside(ada)).toBe(true);
  });
});

describe("payments that must not count", () => {
  it("ignores too little money and the wrong currency, and tells the creator", async () => {
    await start();
    const ada = await w.visitor("ada");
    await w.pay(ada, { amountMinor: 999 });
    await w.pay(ada, { currency: "NGN" });
    expect(await w.row(ada)).toMatchObject({ desired: "out", desiredReason: "never_paid" });
    expect(await w.ctx.db.select().from(s.payments)).toHaveLength(0);
    expect(await w.notes("payment_not_matched")).toHaveLength(2);
  });

  it("ignores a payment without an offer from us", async () => {
    await start();
    const ada = await w.visitor("ada");
    await w.ctx.db.delete(s.checkouts);
    await w.pay(ada);
    expect((await w.row(ada)).desired).toBe("out");
  });

  it("stops one creator from writing access into another creator's community", async () => {
    await start();
    const ada = await w.visitor("ada");
    const [thief] = await w.ctx.db.insert(s.creators).values({ email: "thief@example.test" }).returning();
    const [account] = await w.ctx.db
      .insert(s.paymentAccounts)
      .values({ creatorId: thief?.id ?? "", provider: "stripe", externalId: "acct_thief", status: "active" })
      .returning();
    if (!account) throw new Error("No account");
    const { applyEvent } = await import("../src/ledger.ts");
    await applyEvent(w.ctx, account, w.payment(ada));
    expect((await w.row(ada)).desired).toBe("out");
    // Nor may they refund or cancel members of somebody else.
    const real = await w.pay(ada);
    await applyEvent(w.ctx, account, {
      type: "payment.refunded",
      provider: "stripe",
      providerPaymentId: real.providerPaymentId,
      amountRefundedMinor: 1000,
      full: true,
      occurredAt: w.ctx.now(),
    });
    await applyEvent(w.ctx, account, {
      type: "subscription.changed",
      provider: "stripe",
      membershipId: ada.membershipId,
      autoRenew: false,
      occurredAt: w.ctx.now(),
    });
    expect(await w.row(ada)).toMatchObject({ desired: "in", autoRenew: true });
  });

  it("survives ids that are not ours at all", async () => {
    await start();
    await w.apply(w.payment({ name: "x", membershipId: "not-a-uuid", identity: {} as never }));
    await w.apply(
      w.payment({ name: "x", membershipId: "00000000-0000-4000-8000-000000000000", identity: {} as never }),
    );
    expect(await w.ctx.db.select().from(s.payments)).toHaveLength(0);
  });
});

describe("cancelling", () => {
  it("keeps access until the end of the paid time, without the renewal window", async () => {
    await start();
    const ada = await w.member("ada");
    w.jump(HOUR);
    await w.apply({
      type: "subscription.changed",
      provider: "stripe",
      membershipId: ada.membershipId,
      subscriptionId: "sub_ada",
      autoRenew: false,
      occurredAt: w.ctx.now(),
    });
    await w.drain();
    const m = await w.row(ada);
    expect(m).toMatchObject({ desired: "in", autoRenew: false });
    expect(m.removeAt).toEqual(m.paidThrough);
    expect(await w.notes("renewal_off")).toHaveLength(1);
  });

  it("ignores an older message that arrives later, and news about an old subscription", async () => {
    await start();
    const ada = await w.member("ada");
    const base = {
      type: "subscription.changed" as const,
      provider: "stripe" as const,
      membershipId: ada.membershipId,
    };
    const t = w.clock.now.getTime();
    w.jump(3 * HOUR);
    await w.apply({ ...base, autoRenew: false, occurredAt: new Date(t + 2 * HOUR) });
    await w.apply({ ...base, autoRenew: true, occurredAt: new Date(t + HOUR) });
    expect((await w.row(ada)).autoRenew).toBe(false);
    await w.apply({ ...base, autoRenew: true, occurredAt: new Date(t + 2.5 * HOUR) });
    expect((await w.row(ada)).autoRenew).toBe(true);
    await w.apply({ ...base, subscriptionId: "sub_old", autoRenew: false, occurredAt: w.ctx.now() });
    expect((await w.row(ada)).autoRenew).toBe(true);
  });
});

describe("refunds and disputes", () => {
  const refund = (id: string, amount: number, full = false) => ({
    type: "payment.refunded" as const,
    provider: "stripe" as const,
    providerPaymentId: id,
    amountRefundedMinor: amount,
    full,
    occurredAt: w.ctx.now(),
  });

  it("removes the member after a full refund and stops the subscription", async () => {
    await start();
    const ada = await w.member("ada");
    const [p] = await w.ctx.db.select().from(s.payments);
    w.jump(DAY);
    await w.apply(refund(p?.providerPaymentId ?? "", 400));
    await w.drain();
    expect(w.isInside(ada)).toBe(true);
    await w.apply(refund(p?.providerPaymentId ?? "", 1000, true));
    await w.drain();
    expect(await w.row(ada)).toMatchObject({
      desired: "out",
      desiredReason: "refunded",
      actual: "out",
      autoRenew: false,
    });
    expect(w.provider.ended).toEqual(["sub_ada"]);
    expect(w.isInside(ada)).toBe(false);
  });

  it("applies a refund that arrives before its payment", async () => {
    await start();
    const ada = await w.visitor("ada");
    const event = w.payment(ada);
    await w.apply(refund(event.providerPaymentId, 1000, true));
    await w.apply(event);
    await w.drain();
    expect(await w.row(ada)).toMatchObject({ desired: "out", desiredReason: "refunded" });
    expect(w.platform.count("admit:ada")).toBe(0);
  });

  it("keeps earlier paid time when only the newest payment is refunded", async () => {
    await start();
    const ada = await w.member("ada", { kind: "fixed" });
    await w.offer(ada.membershipId, w.pass);
    const second = await w.pay(ada, { kind: "fixed" });
    await w.apply(refund(second.providerPaymentId, 1200, true));
    await w.drain();
    const m = await w.row(ada);
    expect(m.desired).toBe("in");
    expect(m.paidThrough?.getTime()).toBe(w.clock.now.getTime() + 30 * DAY);
  });

  it("removes on a dispute, tells the creator, and restores when the creator wins", async () => {
    await start();
    const ada = await w.member("ada");
    const [p] = await w.ctx.db.select().from(s.payments);
    const dispute = (state: "open" | "won" | "lost") => ({
      type: "dispute.changed" as const,
      provider: "stripe" as const,
      providerPaymentId: p?.providerPaymentId ?? "",
      state,
      occurredAt: w.ctx.now(),
    });
    w.jump(DAY);
    await w.apply(dispute("open"));
    await w.drain();
    expect(w.isInside(ada)).toBe(false);
    expect(await w.notes("dispute_opened")).toHaveLength(1);
    expect(w.provider.ended).toEqual(["sub_ada"]);
    w.jump(5 * DAY);
    await w.apply(dispute("won"));
    await w.drain();
    expect(w.isInside(ada)).toBe(true);
    // Renewal stays off, so the access ends with the paid time.
    expect(await w.row(ada)).toMatchObject({ autoRenew: false, desired: "in" });
  });

  it("handles 'won' arriving before 'opened'", async () => {
    await start();
    const ada = await w.member("ada");
    const [p] = await w.ctx.db.select().from(s.payments);
    const t = w.clock.now.getTime();
    const base = {
      type: "dispute.changed" as const,
      provider: "stripe" as const,
      providerPaymentId: p?.providerPaymentId ?? "",
    };
    w.jump(3 * DAY);
    await w.apply({ ...base, state: "won", occurredAt: new Date(t + 2 * DAY) });
    await w.apply({ ...base, state: "open", occurredAt: new Date(t + DAY) });
    await w.drain();
    expect(w.isInside(ada)).toBe(true);
  });
});

describe("paying twice", () => {
  it("keeps the newest subscription and ends the other one", async () => {
    await start();
    const ada = await w.member("ada", { subscriptionId: "sub_1" });
    await w.offer(ada.membershipId, w.monthly);
    await w.pay(ada, { subscriptionId: "sub_2" });
    expect(await w.row(ada)).toMatchObject({
      subscriptionId: "sub_2",
      extraSubscriptionIds: [],
      desired: "in",
      autoRenew: true,
    });
    expect(w.provider.ended).toEqual(["sub_1"]);
    expect(await w.notes("paid_twice")).toHaveLength(1);
  });
});
