import { DAY, HOUR, MINUTE } from "@rho/core";
import { createDb, schema as s } from "@rho/db";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import * as engine from "../src/index.ts";
import { type Person, World, type WorldOptions } from "../src/testing.ts";

/** Bugs an independent review found. Each test failed before its fix. */
let w: World;
const start = async (opts: WorldOptions = {}) => {
  w = await World.create({ now: new Date("2026-01-01T00:00:00Z"), ...opts });
  return w;
};
afterEach(() => w.close());
afterAll(() => World.dispose());

const day = (text: string) => new Date(`${text}T00:00:00Z`);
const check = async () => {
  const run = await engine.runGapCheck(w.ctx, w.community.id, { pace: 10_000 });
  await w.drain();
  return run;
};
const monthPaid = (p: Person, from: string, to: string) =>
  w.pay(p, { kind: "renewal", periodStart: day(from), periodEnd: day(to), occurredAt: w.ctx.now() });

describe("moving a community in", () => {
  it("removes nobody in report-only mode, even people who only opened a checkout", async () => {
    await start({ mode: "report_only" });
    const people = await Promise.all(["a", "b", "c"].map((n) => w.visitor(n)));
    w.platform.put("a", "b", "c");
    expect((await check())?.status).toBe("report_only");
    await engine.reportPresence(w.ctx, w.community.id, { externalUserId: "a", presence: "in" });
    await w.wait(10 * MINUTE, MINUTE);
    expect(people.every((p) => w.isInside(p))).toBe(true);
  });

  it("waits for approval when the safety stop triggers", async () => {
    await start();
    for (let i = 0; i < 25; i++) {
      await w.visitor(`v${i}`);
      w.platform.put(`v${i}`);
    }
    expect((await check())?.status).toBe("needs_approval");
    await w.wait(5 * MINUTE, MINUTE);
    expect(w.platform.inside.size).toBe(25);
  });

  it("gives an imported account its paid time as soon as it signs in", async () => {
    await start({ platform: "telegram" });
    const csv = "account_id,name,paid_until\n555001,Efe Musa,2026-12-31";
    await engine.startImport(w.ctx, w.creator.id, w.community.id, csv);
    // A corrected file replaces the date instead of being ignored.
    await engine.startImport(w.ctx, w.creator.id, w.community.id, csv.replace("12-31", "11-30"));
    w.platform.put("555001");
    const { identity } = await engine.saveIdentity(w.ctx, {
      platform: "telegram",
      externalUserId: "555001",
      username: "efe",
    });
    await w.drain();
    const [m] = await w.ctx.db.select().from(s.memberships).where(eq(s.memberships.identityId, identity.id));
    expect(m?.desired).toBe("in");
    expect(m?.paidThrough?.toISOString()).toContain("2026-11-30");
    const [member] = await w.ctx.db.select().from(s.members).where(eq(s.members.id, identity.memberId));
    expect(member?.name).toBe("Efe Musa");
  });

  it("sends claim emails even when an older import never finished", async () => {
    await start();
    const csv = "email,paid_until\na@example.test,2027-01-01\nb@example.test,2027-01-01";
    await engine.startImport(w.ctx, w.creator.id, w.community.id, csv);
    const [other] = await w.ctx.db
      .insert(s.communities)
      .values({ creatorId: w.creator.id, platform: "discord", name: "Old", slug: "old", status: "active" })
      .returning();
    await w.ctx.db.insert(s.importRows).values(
      [1, 2, 3].map((n) => ({
        communityId: other?.id ?? "",
        email: `old${n}@example.test`,
        paidUntil: day("2027-01-01"),
        createdAt: day("2025-01-01"),
      })),
    );
    expect(await engine.sendClaimEmails(w.ctx, 2)).toBe(2);
  });
});

describe("two payment pages open at once", () => {
  it("gives the plan that was paid, not the newest one opened", async () => {
    await start();
    const [year] = await w.ctx.db
      .insert(s.plans)
      .values({ ...w.pass, id: undefined, name: "Year", periodCount: 365, amountMinor: 9000 })
      .returning();
    if (!year) throw new Error("No plan");
    const ada = await w.visitor("ada", year);
    w.jump(MINUTE);
    await w.offer(ada.membershipId, w.pass);
    await w.pay(ada, { kind: "fixed", amountMinor: 9000 });
    expect((await w.row(ada)).paidThrough?.getTime()).toBe(w.ctx.now().getTime() + 365 * DAY);
  });

  for (const order of ["in order", "in the wrong order"])
    it(`ends the subscription when a pass was bought after it, reported ${order}`, async () => {
      await start();
      const ada = await w.visitor("ada");
      await w.offer(ada.membershipId, w.pass);
      const first = w.payment(ada);
      w.jump(MINUTE);
      const pass = w.payment(ada, { kind: "fixed" });
      for (const e of order === "in order" ? [first, pass] : [pass, first]) await w.apply(e);
      await w.drain();
      expect(w.provider.ended).toEqual(["sub_ada"]);
      expect(await w.row(ada)).toMatchObject({
        planKind: "fixed",
        autoRenew: false,
        extraSubscriptionIds: [],
      });
      // Both plans were paid, so both periods count.
      await w.wait(65 * DAY, 12 * HOUR);
      expect(w.isInside(ada)).toBe(false);
    });

  it("does not let a blocked person's payment renew, and tells the creator", async () => {
    await start();
    const ada = await w.visitor("ada");
    await w.ctx.db.update(s.memberships).set({ banned: true });
    await w.pay(ada);
    expect(w.isInside(ada)).toBe(false);
    expect(await w.row(ada)).toMatchObject({ autoRenew: false });
    expect(w.provider.ended).toEqual(["sub_ada"]);
    expect(await w.notes("paid_while_blocked")).toHaveLength(1);
  });
});

describe("refunds", () => {
  const refund = (paymentId: string, amount: number) =>
    w
      .apply({
        type: "payment.refunded",
        provider: w.provider.id,
        providerPaymentId: paymentId,
        amountRefundedMinor: amount,
        full: true,
        occurredAt: w.ctx.now(),
      })
      .then(() => w.drain());

  it("ends access and billing when a fresh renewal is refunded", async () => {
    await start();
    const ada = await w.member("ada");
    w.jump(31 * DAY);
    const e = await monthPaid(ada, "2026-02-01", "2026-03-01");
    w.jump(10 * HOUR);
    await refund(e.providerPaymentId, 1000);
    expect(w.isInside(ada)).toBe(false);
    expect(await w.row(ada)).toMatchObject({ desiredReason: "refunded", autoRenew: false });
    expect(w.provider.ended).toEqual(["sub_ada"]);
  });

  it("never charges a saved card after the plan was refunded", async () => {
    await start({ provider: "paystack" });
    const ada = await w.member("ada", { kind: "fixed" });
    await w.offer(ada.membershipId, w.monthly);
    w.jump(29 * DAY);
    const e = await w.pay(ada);
    w.jump(6 * HOUR);
    await refund(e.providerPaymentId, 1000);
    await w.wait(5 * DAY, 6 * HOUR);
    expect(w.provider.charges).toHaveLength(0);
    expect(w.isInside(ada)).toBe(false);
  });

  it("moves the second pass up when the first one is refunded", async () => {
    await start();
    const ada = await w.visitor("ada", w.pass);
    const e = await w.pay(ada, { kind: "fixed" });
    await w.offer(ada.membershipId, w.pass);
    await w.pay(ada, { kind: "fixed" });
    expect((await w.row(ada)).paidThrough).toEqual(day("2026-03-02"));
    await refund(e.providerPaymentId, 1200);
    expect((await w.row(ada)).paidThrough).toEqual(day("2026-01-31"));
  });
});

describe("renewals", () => {
  const cardWorks = (p: Person) => {
    w.provider.onCharge = (req) => ({
      ok: true,
      event: w.payment(p, { kind: "renewal", providerPaymentId: req.idempotencyKey }),
    });
  };

  it("counts the same unpaid bill once, so our own tries are kept", async () => {
    await start();
    const ada = await w.member("ada");
    w.jump(31 * DAY + HOUR);
    for (let i = 0; i < 4; i++) {
      await w.apply({
        type: "renewal.failed",
        provider: w.provider.id,
        membershipId: ada.membershipId,
        reason: "Card declined",
        occurredAt: w.ctx.now(),
      });
      w.jump(10 * MINUTE);
    }
    expect((await w.row(ada)).chargeAttempts).toBe(1);
    expect(await w.notes("renewal_failed")).toHaveLength(1);
  });

  it("gives a whole period when a card is charged very late", async () => {
    await start({ provider: "paystack" });
    const ada = await w.member("ada");
    cardWorks(ada);
    w.provider.down = true;
    await w.wait(63 * DAY, 12 * HOUR);
    w.provider.down = false;
    await w.wait(DAY, HOUR);
    expect(w.isInside(ada)).toBe(true);
    expect(w.provider.charges.length).toBeGreaterThan(0);
    expect((await w.row(ada)).paidThrough?.getTime()).toBeGreaterThan(w.ctx.now().getTime() + 25 * DAY);
  });

  it("moves the next charge when the creator gives extra days", async () => {
    await start({ provider: "paystack" });
    const ada = await w.member("ada");
    cardWorks(ada);
    await engine.extendMember(w.ctx, w.creator.id, w.community.id, ada.membershipId, 27);
    await w.wait(75 * DAY, 12 * HOUR);
    // 28 February, and then a month later. Not 28 February and 1 March.
    expect(w.provider.charges).toHaveLength(1);
    expect((await w.row(ada)).paidThrough).toEqual(day("2026-03-28"));
  });

  it("keeps the members when the creator replaces their Paystack key", async () => {
    await start({ provider: "paystack" });
    const ada = await w.member("ada");
    await w.ctx.db
      .update(s.paymentAccounts)
      .set({ secretEnc: w.ctx.vault.encrypt("sk_old", engine.SECRET.paymentKey) });
    const answers = [
      { ok: true, problems: [] },
      { ok: false, problems: ["This key is no longer valid."] },
    ];
    w.provider.checkAccount = async () => answers.shift() ?? { ok: true, problems: [] };
    await engine.connectPaystack(w.ctx, w.creator.id, "sk_test_new123");
    const accounts = await w.ctx.db.select().from(s.paymentAccounts);
    expect(accounts.map((a) => a.id)).toEqual([(await w.row(ada)).paymentAccountId]);
    expect(w.ctx.vault.decrypt(accounts[0]?.secretEnc ?? "", engine.SECRET.paymentKey)).toBe(
      "sk_test_new123",
    );
  });

  it("stops charging somebody who had already left when their time ended", async () => {
    await start();
    const ada = await w.member("ada");
    w.platform.inside.delete("ada");
    await engine.reportPresence(w.ctx, w.community.id, { externalUserId: "ada", presence: "out" });
    await w.wait(34 * DAY, 12 * HOUR);
    expect(await w.row(ada)).toMatchObject({ desired: "out", autoRenew: false });
    expect(w.provider.ended).toEqual(["sub_ada"]);
  });
});

it("gives a paid role back that somebody took away by hand", async () => {
  await start();
  await w.member("ada");
  w.platform.inside.set("ada", { externalUserId: "ada", hasPaidRole: false });
  const before = w.platform.count("admit:ada");
  w.jump(HOUR);
  await check();
  expect(w.platform.count("admit:ada")).toBe(before + 1);
});

it("leaves no trace of a person who asked to be deleted", async () => {
  await start();
  const ada = await w.member("ada-lovelace", { kind: "fixed" });
  const { db } = w.ctx;
  const mail = "ada-lovelace@example.test";
  await db.insert(s.providerEvents).values({
    source: "stripe",
    accountKey: "x",
    eventId: "evt_1",
    eventType: "invoice.paid",
    payload: { customer_email: mail },
    processedAt: w.ctx.now(),
  });
  await db
    .insert(s.importRows)
    .values({ communityId: w.community.id, email: mail, name: "Ada", paidUntil: day("2025-12-01") });
  await db.insert(s.auditLog).values({
    actor: "system",
    action: "exempted",
    at: w.ctx.now(),
    detail: { externalUserId: "ada-lovelace" },
  });
  await db.insert(s.gapRuns).values({
    communityId: w.community.id,
    startedAt: w.ctx.now(),
    toRemove: [
      { externalUserId: "ada-lovelace", membershipId: null },
      { externalUserId: "bo", membershipId: null },
    ],
  });
  expect((await engine.eraseMember(w.ctx, ada.identity.memberId)).ok).toBe(false);
  await w.wait(32 * DAY, 12 * HOUR);
  expect((await engine.eraseMember(w.ctx, ada.identity.memberId)).ok).toBe(true);
  for (const table of [
    s.members,
    s.identities,
    s.memberships,
    s.checkouts,
    s.importRows,
    s.providerEvents,
    s.auditLog,
    s.gapRuns,
    s.observedMembers,
    s.notifications,
    s.exemptions,
  ])
    expect(JSON.stringify(await db.select().from(table))).not.toContain("ada-lovelace");
  expect(JSON.stringify(await db.select().from(s.gapRuns))).toContain("bo");
});

it("stops saying that a payment is being confirmed once it is, or once the payment page is too old", async () => {
  await start();
  const ada = await w.visitor("ada");
  expect(await engine.paymentPendingSince(w.ctx, ada.membershipId)).not.toBeNull();
  await w.pay(ada);
  expect(await engine.paymentPendingSince(w.ctx, ada.membershipId)).toBeNull();
  w.jump(MINUTE);
  await w.offer(ada.membershipId, w.pass);
  expect(await engine.paymentPendingSince(w.ctx, ada.membershipId)).not.toBeNull();
  w.jump(8 * DAY);
  expect(await engine.paymentPendingSince(w.ctx, ada.membershipId)).toBeNull();
});

it("tells a creator once before the free trial ends, and once when new people can no longer join", async () => {
  await start();
  w.ctx.platformBilling = {} as NonNullable<typeof w.ctx.platformBilling>;
  await w.ctx.db.update(s.creators).set({ trialEndsAt: new Date(w.ctx.now().getTime() + 5 * DAY) });
  await engine.sendReminders(w.ctx);
  expect(await w.notes("trial_ending")).toHaveLength(0);
  w.jump(3 * DAY);
  await engine.sendReminders(w.ctx);
  await engine.sendReminders(w.ctx);
  expect(await w.notes("trial_ending")).toHaveLength(1);
  expect((await engine.getOpenState(w.ctx, w.community)).open).toBe(true);
  expect(await w.notes("joining_closed")).toHaveLength(0);
  w.jump(3 * DAY);
  await engine.sendReminders(w.ctx);
  await engine.sendReminders(w.ctx);
  expect(await w.notes("joining_closed")).toHaveLength(1);
  expect((await engine.getOpenState(w.ctx, w.community)).open).toBe(false);
  await w.drain();
  const texts = w.mailer.sent.map((m) => m.subject);
  expect(texts).toContain("New people cannot join your communities now");
});

it("gives a connection back when the database goes away just as a transaction starts", async () => {
  await start();
  const { db, pool } = createDb(w.ctx.config.DATABASE_URL, { max: 1 });
  pool.once("acquire", (client) => {
    (client as unknown as { connection: { stream: { destroy(): void } } }).connection.stream.destroy();
  });
  await expect(db.transaction(async () => "never")).rejects.toThrow();
  // With one connection in all, a lost one would make this wait for ever.
  expect(await db.transaction(async (tx) => (await tx.select().from(s.creators)).length)).toBe(1);
  await expect(
    db.transaction(async (tx) => {
      await tx.update(s.creators).set({ name: "Undone" });
      throw new Error("no");
    }),
  ).rejects.toThrow("no");
  expect((await db.select().from(s.creators))[0]?.name).not.toBe("Undone");
  await pool.end();
});

it("does not make, open or sell a WhatsApp community where members cannot prove their number", async () => {
  await start({ platform: "whatsapp" });
  expect(engine.canCheckPhones(w.ctx)).toBe(false);
  await expect(
    engine.createCommunity(w.ctx, w.creator.id, { name: "Kitchen table", platform: "whatsapp" }),
  ).rejects.toThrow(/not available here yet/);
  expect((await engine.getOpenState(w.ctx, w.community)).open).toBe(false);
  const setup = await engine.getSetup(w.ctx, w.creator.id, w.community.id);
  expect(setup.steps.find((x) => x.key === "health")).toMatchObject({ done: false });
});

it("offers a reminder that really works: renewal for a renewing plan, a plan for everybody else", async () => {
  await start();
  const facts: engine.MemberFacts = {
    community: "Night Owls",
    name: "Ada",
    platform: "discord",
    paidThrough: null,
    renews: false,
    removeAt: null,
    desiredReason: "paid",
    joinUrl: null,
    statusUrl: "https://rho.test/status",
    rejoinUrl: "https://rho.test/join",
    updateUrl: null,
    support: null,
    accessError: null,
  };
  const resume = engine.memberMessage("ending_7d", { ...facts, canResume: true });
  expect(resume.buttons).toEqual([{ label: "Turn renewal on again", url: facts.statusUrl }]);
  expect(engine.memberMessage("ending_7d", facts).text).not.toContain("You can choose a plan now");
  expect(engine.memberMessage("ending_1d", facts).text).toContain("You can choose a plan now");
});
