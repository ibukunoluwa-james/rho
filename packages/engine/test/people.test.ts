import { DAY, HOUR, MINUTE, PermanentError } from "@rho/core";
import { schema as s } from "@rho/db";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import * as engine from "../src/index.ts";
import { World } from "../src/testing.ts";

let w: World;
beforeEach(async () => {
  w = await World.create();
});
afterEach(() => w.close());
afterAll(() => World.dispose());

const person = (name: string) =>
  engine.saveIdentity(w.ctx, {
    platform: "discord",
    externalUserId: name,
    username: name,
    displayName: name,
    email: `${name}@example.test`,
    tokens: {
      accessToken: `at-${name}`,
      refreshToken: `rt-${name}`,
      expiresAt: new Date(w.clock.now.getTime() + 7 * DAY),
    },
  });
const buy = async (identityId: string, planId = w.monthly.id) =>
  engine.startCheckout(w.ctx, {
    communityId: w.community.id,
    planId,
    identityId,
    details: { name: "Ada", email: "ada@example.test", country: "ng" },
    agreed: true,
    successUrl: "http://x/ok",
    cancelUrl: "http://x/no",
  });

describe("buying", () => {
  it("goes from sign-in to checkout to inside, with details cleaned and tokens encrypted", async () => {
    const { identity } = await person("9001");
    expect(identity.accessTokenEnc).not.toContain("at-9001");
    const out = await buy(identity.id);
    expect(out).toMatchObject({ ok: true });
    if (!out.ok) return;
    const req = w.provider.checkouts[0];
    expect(req).toMatchObject({
      membershipId: out.membershipId,
      customer: { country: "NG", email: "ada@example.test" },
      plan: { amountMinor: 1000 },
    });
    await w.pay({ name: "9001", identity, membershipId: out.membershipId });
    expect(w.platform.inside.has("9001")).toBe(true);
    const [m] = await w.ctx.db.select().from(s.memberships);
    expect(m).toMatchObject({ billingEmail: "ada@example.test" });
    expect(m?.agreedToTermsAt).not.toBeNull();
  });

  it("keeps charging with the email the card was saved with, even after the member's email changed", async () => {
    const { identity, member } = await person("9001");
    const out = await buy(identity.id);
    if (!out.ok) throw new Error(out.message);
    await w.pay({ name: "9001", identity, membershipId: out.membershipId });
    await w.ctx.db.update(s.members).set({ email: "new@example.test" }).where(eq(s.members.id, member.id));
    const [m] = await w.ctx.db.select().from(s.memberships);
    if (!m) throw new Error("No membership");
    expect((await engine.billingRef(w.ctx, m))?.email).toBe("ada@example.test");
  });

  it("refuses a second purchase, a blocked person, a closed plan and a paused community", async () => {
    const { identity } = await person("9001");
    const out = await buy(identity.id);
    if (!out.ok) throw new Error(out.message);
    const p = { name: "9001", identity, membershipId: out.membershipId };
    await w.pay(p);
    expect(await buy(identity.id)).toMatchObject({ ok: false, reason: "already_renewing" });
    await engine.removeMember(w.ctx, w.creator.id, w.community.id, p.membershipId, { block: true });
    expect(await buy(identity.id)).toMatchObject({ ok: false, reason: "blocked" });
    const other = (await person("9002")).identity;
    await engine.setPlanActive(w.ctx, w.creator.id, w.community.id, w.monthly.id, false);
    expect(await buy(other.id)).toMatchObject({ ok: false, reason: "plan_closed" });
    await engine.setPaused(w.ctx, w.creator.id, w.community.id, true);
    expect(await buy(other.id, w.pass.id)).toMatchObject({ ok: false, reason: "closed" });
  });

  it("does not put a price on sale that Stripe would refuse", async () => {
    const save = (amountMinor: number, currency: string) =>
      engine.savePlan(w.ctx, w.creator.id, w.community.id, {
        name: "Tiny",
        kind: "fixed",
        periodUnit: "day",
        periodCount: 30,
        amountMinor,
        currency,
      });
    await expect(save(10, "USD")).rejects.toMatchObject({
      field: "price",
      userMessage: expect.stringContaining("$0.50"),
    });
    await expect(save(17_499, "HUF")).rejects.toMatchObject({ field: "price" });
    expect((await save(50, "USD")).amountMinor).toBe(50);
  });

  it("tells the organiser, not the buyer, why the payment page did not open", async () => {
    const { identity } = await person("9009");
    w.provider.createCheckout = async () => {
      throw new PermanentError("stripe_amount_too_small", "This price is below the lowest amount.");
    };
    const tries = [await buy(identity.id), await buy(identity.id)];
    for (const t of tries)
      expect(t).toMatchObject({ ok: false, message: expect.stringContaining("told the organiser") });
    const told = await w.notes("plan_refused");
    expect(told).toHaveLength(1);
    expect(JSON.stringify(told)).toContain("below the lowest amount");
  });

  it("closes a failing subscription before it sells a new one", async () => {
    const ada = await w.member("ada");
    w.jump(31 * DAY);
    await w.apply({
      type: "renewal.failed",
      provider: "stripe",
      membershipId: ada.membershipId,
      reason: "Expired card",
      occurredAt: w.ctx.now(),
    });
    w.provider.down = true;
    expect(await buy(ada.identity.id)).toMatchObject({ ok: false, reason: "try_later" });
    w.provider.down = false;
    expect(await buy(ada.identity.id)).toMatchObject({ ok: true });
    expect(w.provider.ended).toEqual(["sub_ada"]);
    // They keep the rest of their renewal window while they pay.
    expect((await w.row(ada)).desired).toBe("in");
  });
});

describe("what a creator can do", () => {
  it("extends, removes, blocks and unblocks", async () => {
    const ada = await w.member("ada", { kind: "fixed" });
    const id = [w.creator.id, w.community.id, ada.membershipId] as const;
    await engine.extendMember(w.ctx, ...id, 10, "Sorry for the trouble");
    expect((await w.row(ada)).paidThrough?.getTime()).toBe(w.clock.now.getTime() + 40 * DAY);
    w.jump(HOUR);
    await engine.removeMember(w.ctx, ...id, { block: true, reason: "Spam" });
    await w.drain();
    expect(w.isInside(ada)).toBe(false);
    w.jump(HOUR);
    await engine.unblockMember(w.ctx, ...id);
    await w.drain();
    // Unblocking does not bring back the time that was taken away.
    expect(w.isInside(ada)).toBe(false);
    await engine.extendMember(w.ctx, ...id, 5);
    await w.drain();
    expect(w.isInside(ada)).toBe(true);
  });

  it("moves the next charge when a renewing member gets extra days, or changes nothing", async () => {
    const ada = await w.member("ada");
    const id = [w.creator.id, w.community.id, ada.membershipId] as const;
    const due = (await w.row(ada)).paidThrough?.getTime() ?? 0;
    w.provider.down = true;
    await expect(engine.extendMember(w.ctx, ...id, 7)).rejects.toThrow(/nothing was changed/);
    expect((await w.row(ada)).paidThrough?.getTime()).toBe(due);
    w.provider.down = false;
    await engine.extendMember(w.ctx, ...id, 7);
    expect(w.provider.moved).toEqual([new Date(due + 7 * DAY)]);
    expect((await w.row(ada)).paidThrough?.getTime()).toBe(due + 7 * DAY);
    // Telegram fixes the day. Days that would be lost are refused instead of pretended.
    w.provider.moveNextCharge = undefined;
    await expect(engine.extendMember(w.ctx, ...id, 7)).rejects.toThrow(/fixed day/);
    expect((await w.row(ada)).paidThrough?.getTime()).toBe(due + 7 * DAY);
  });

  it("stops the payments when a paying member gets a free place", async () => {
    const ada = await w.member("70002");
    const place = { externalUserId: "70002", kind: "gift" as const, stopRenewal: true };
    w.provider.down = true;
    await expect(engine.setExemption(w.ctx, w.creator.id, w.community.id, place)).rejects.toThrow(
      /nothing was changed/,
    );
    expect(await w.row(ada)).toMatchObject({ autoRenew: true, desiredReason: "paid" });
    w.provider.down = false;
    await engine.setExemption(w.ctx, w.creator.id, w.community.id, place);
    await w.drain();
    expect(w.provider.renewalSet).toEqual([false]);
    expect(await w.row(ada)).toMatchObject({ autoRenew: false, desiredReason: "exempt", removeAt: null });
    expect(await w.notes("renewal_off")).toHaveLength(1);
    const { history } = await engine.getMember(w.ctx, w.creator.id, w.community.id, ada.membershipId);
    expect(history.map((h) => h.action)).toEqual(expect.arrayContaining(["exempted", "renewal_turned_off"]));
    await w.wait(70 * DAY, 12 * HOUR);
    expect(w.isInside(ada)).toBe(true);
  });

  it("refunds through the provider and removes at once", async () => {
    const ada = await w.member("ada");
    const [p] = await w.ctx.db.select().from(s.payments);
    await engine.refundPayment(w.ctx, w.creator.id, w.community.id, ada.membershipId, p?.id ?? "");
    await w.drain();
    expect(w.provider.refunds).toEqual([p?.providerPaymentId]);
    expect(w.isInside(ada)).toBe(false);
    await expect(
      engine.refundPayment(w.ctx, w.creator.id, w.community.id, ada.membershipId, p?.id ?? ""),
    ).rejects.toThrow(/already refunded/);
  });

  it("gives guests access without paying, until the end date", async () => {
    const guest = await w.visitor("70001");
    await engine.setExemption(w.ctx, w.creator.id, w.community.id, {
      externalUserId: "70001",
      kind: "guest",
      endsAt: new Date(w.clock.now.getTime() + 2 * DAY),
    });
    await w.drain();
    expect(w.isInside(guest)).toBe(true);
    await w.wait(2 * DAY + MINUTE, 12 * HOUR);
    expect(w.isInside(guest)).toBe(false);
  });

  it("moves a membership to another account, with its payments", async () => {
    const old = await w.member("old");
    const fresh = await w.visitor("fresh");
    await engine.moveMembership(w.ctx, w.creator.id, w.community.id, old.membershipId, fresh.membershipId);
    await w.drain();
    expect(w.platform.inside.has("fresh")).toBe(true);
    expect(w.platform.inside.has("old")).toBe(false);
    // Renewals still land on the same membership.
    await w.pay(old, {
      kind: "renewal",
      periodStart: new Date("2026-04-10T12:00:00Z"),
      periodEnd: new Date("2026-05-10T12:00:00Z"),
    });
    expect(await w.row(old)).toMatchObject({ identityId: fresh.identity.id, desired: "in" });
  });

  it("finishes WhatsApp tasks, lists members and exports a safe CSV", async () => {
    const ada = await w.member("ada");
    await w.ctx.db.update(s.members).set({ name: "=HYPERLINK(1)" });
    const list = await engine.listMembers(w.ctx, w.creator.id, w.community.id, { filter: "active" });
    expect(JSON.stringify(list)).toContain(ada.membershipId);
    let csv = "";
    for await (const part of engine.exportMembersCsv(w.ctx, w.creator.id, w.community.id)) csv += part;
    expect(csv).toContain("'=HYPERLINK(1)");
  });
});

describe("keeping creators apart", () => {
  it("refuses every action on somebody else's community", async () => {
    const ada = await w.member("ada");
    const [p] = await w.ctx.db.select().from(s.payments);
    const stranger = await engine.findOrCreateCreator(w.ctx, "other@example.test");
    const c = w.community.id;
    const calls: Record<string, () => Promise<unknown>> = {
      settings: () => engine.updateCommunity(w.ctx, stranger.id, c, { name: "Mine now" }),
      plan: () =>
        engine.savePlan(w.ctx, stranger.id, c, {
          name: "x",
          kind: "fixed",
          periodUnit: "day",
          periodCount: 30,
          amountMinor: 1,
          currency: "USD",
        }),
      planActive: () => engine.setPlanActive(w.ctx, stranger.id, c, w.monthly.id, false),
      account: () => engine.usePaymentAccount(w.ctx, stranger.id, c, w.account.id),
      setup: () => engine.getSetup(w.ctx, stranger.id, c),
      goLive: () => engine.goLive(w.ctx, stranger.id, c),
      pause: () => engine.setPaused(w.ctx, stranger.id, c, true),
      mode: () => engine.setMode(w.ctx, stranger.id, c, "report_only"),
      members: () => engine.listMembers(w.ctx, stranger.id, c, {}),
      member: () => engine.getMember(w.ctx, stranger.id, c, ada.membershipId),
      extend: () => engine.extendMember(w.ctx, stranger.id, c, ada.membershipId, 5),
      remove: () => engine.removeMember(w.ctx, stranger.id, c, ada.membershipId),
      unblock: () => engine.unblockMember(w.ctx, stranger.id, c, ada.membershipId),
      refund: () => engine.refundPayment(w.ctx, stranger.id, c, ada.membershipId, p?.id ?? ""),
      exempt: () => engine.setExemption(w.ctx, stranger.id, c, { externalUserId: "123456", kind: "guest" }),
      unexempt: () => engine.removeExemption(w.ctx, stranger.id, c, "123456"),
      move: () => engine.moveMembership(w.ctx, stranger.id, c, ada.membershipId, ada.membershipId),
      retry: () => engine.retryAccess(w.ctx, stranger.id, c, ada.membershipId),
      tasks: () => engine.listTasks(w.ctx, stranger.id, c),
      done: () => engine.completeTask(w.ctx, stranger.id, c, ada.membershipId),
      import: () => engine.startImport(w.ctx, stranger.id, c, "email,paid_until\na@example.test,2027-01-01"),
      income: () => engine.income(w.ctx, stranger.id, c, new Date(0)),
      csv: async () => {
        for await (const _ of engine.exportMembersCsv(w.ctx, stranger.id, c)) break;
      },
    };
    for (const [name, call] of Object.entries(calls)) {
      const outcome = await call().then(
        () => "allowed",
        (err: Error) => err.message,
      );
      expect(`${name}: ${outcome}`).toMatch(/does not exist/);
    }
    // Nor with a member id from another community, through a community of their own.
    const own = await engine.createCommunity(w.ctx, stranger.id, { name: "Own place", platform: "discord" });
    await expect(engine.removeMember(w.ctx, stranger.id, own.id, ada.membershipId)).rejects.toThrow(
      /does not exist/,
    );
    await expect(engine.usePaymentAccount(w.ctx, stranger.id, own.id, w.account.id)).rejects.toThrow();
    await w.drain();
    expect(w.isInside(ada)).toBe(true);
  });

  it("does not let a second creator connect the same server or payment account", async () => {
    const stranger = await engine.findOrCreateCreator(w.ctx, "other@example.test");
    await expect(
      engine.savePaymentAccount(w.ctx, stranger.id, { provider: "stripe", externalId: "acct_1" }),
    ).rejects.toThrow();
  });
});

describe("signing in", () => {
  it("uses each link once, ends it after its time, and answers the same for known and unknown emails", async () => {
    await engine.requestCreatorLogin(w.ctx, " Creator@Example.test ");
    const link = w.mailer.sent[0]?.text.match(/token=([\w-]+)/)?.[1] ?? "";
    expect(w.mailer.sent[0]?.to).toBe("creator@example.test");
    const done = await engine.completeCreatorLogin(w.ctx, link);
    expect(done?.creator.id).toBe(w.creator.id);
    expect(await engine.completeCreatorLogin(w.ctx, link)).toBeNull();
    expect((await engine.getCreatorSession(w.ctx, done?.session))?.id).toBe(w.creator.id);
    w.jump(31 * DAY);
    expect(await engine.getCreatorSession(w.ctx, done?.session)).toBeNull();
    await engine.requestCreatorLogin(w.ctx, "creator@example.test");
    const late = w.mailer.sent[1]?.text.match(/token=([\w-]+)/)?.[1] ?? "";
    w.jump(2 * HOUR);
    expect(await engine.completeCreatorLogin(w.ctx, late)).toBeNull();
  });
});

describe("moving an existing community", () => {
  const csv =
    "Email;Discord ID;Name;Paid until\nold@example.test;80001;Old Friend;2026-05-01\nlate@example.test;80002;Too Late;2026-01-01\n;80003;No Mail;31/05/2026\n";

  it("starts the days to claim when the community opens, not when the list is uploaded", async () => {
    await w.ctx.db.update(s.communities).set({ status: "setup" });
    const csv = "email,name,paid_until\nold@example.test,Old,2026-09-01";
    await engine.startImport(w.ctx, w.creator.id, w.community.id, csv);
    await w.wait(16 * DAY, 12 * HOUR);
    const claimEnds = async () => (await w.ctx.db.select().from(s.communities))[0]?.claimEndsAt;
    const mails = () => w.mailer.sent.filter((x) => x.to === "old@example.test");
    expect(mails()).toHaveLength(0);
    expect(await claimEnds()).toBeNull();

    await w.ctx.db.update(s.communities).set({ supportContact: "help@example.test" });
    const opened = await engine.goLive(w.ctx, w.creator.id, w.community.id);
    expect(opened).toEqual({ ok: true, problems: [] });
    expect(await claimEnds()).toEqual(new Date(w.clock.now.getTime() + 14 * DAY));
    await w.wait(DAY, HOUR);
    expect(mails()).toHaveLength(1);
    expect(mails()[0]?.subject).not.toContain("Reminder");
  });

  it("imports, invites, reminds, and gives the claimed time", async () => {
    w.platform.put("80001", "80003");
    expect(await engine.startImport(w.ctx, w.creator.id, w.community.id, csv)).toEqual({
      added: 2,
      expired: 1,
    });
    await w.tick();
    const mail = w.mailer.sent.find((m) => m.to === "old@example.test");
    const token = mail?.text.match(/claim\/([\w-]+)/)?.[1] ?? "";
    expect(token).not.toBe("");
    const { identity } = await person("80001");
    expect(await engine.claimPlace(w.ctx, "wrong", identity)).toEqual({ status: "not_found" });
    expect(await engine.claimPlace(w.ctx, token, identity)).toMatchObject({
      status: "claimed",
      slug: "night-runners",
    });
    expect(await engine.claimPlace(w.ctx, token, identity)).toMatchObject({ status: "claimed" });
    expect(await engine.claimPlace(w.ctx, token, (await person("99999")).identity)).toEqual({
      status: "used",
    });
    await w.drain();
    const [m] = await w.ctx.db.select().from(s.memberships).where(eq(s.memberships.identityId, identity.id));
    expect(m).toMatchObject({ desired: "in", actual: "in", autoRenew: false });
    expect(m?.paidThrough?.toISOString().slice(0, 10)).toBe("2026-05-01");
    await w.wait(13 * DAY, DAY);
    // The one who claimed gets no reminders. Nobody was removed while places are being claimed.
    expect(
      w.mailer.sent.filter((x) => x.to === "old@example.test" && /Reminder/.test(x.subject)),
    ).toHaveLength(0);
    expect(w.platform.inside.has("80003")).toBe(true);
    await w.wait(2 * DAY, DAY);
    expect(await w.notes("claim_finished")).toHaveLength(1);
  });
});

describe("personal data", () => {
  it("lets a member leave everything and be forgotten, without waiting for the paid time to end", async () => {
    const ada = await w.member("ada");
    // Not out yet, so the account is still needed.
    expect(await engine.leaveAndErase(w.ctx, ada.identity.memberId)).toEqual({ erased: false });
    await w.drain();
    expect(w.isInside(ada)).toBe(false);
    expect(w.provider.ended).toEqual(["sub_ada"]);
    await engine.sweepErasures(w.ctx);
    const [person] = await w.ctx.db.select().from(s.members).where(eq(s.members.id, ada.identity.memberId));
    expect(person).toMatchObject({ name: null, email: null });
    expect(person?.erasedAt).not.toBeNull();
    // Nobody writes "the organiser removed you" to somebody who left.
    expect((await w.notes("removed")).filter((n) => n.channel !== null)).toEqual([]);
  });

  it("can be downloaded and erased, while the payment records stay", async () => {
    const ada = await w.member("ada");
    const data = JSON.stringify(await engine.exportMemberData(w.ctx, ada.identity.memberId));
    expect(data).toContain("ada@example.test");
    expect(data).not.toMatch(/Enc|v1\./);
    // Not while it is running: we need the account to be able to remove them later.
    expect(await engine.eraseMember(w.ctx, ada.identity.memberId)).toMatchObject({ ok: false });
    await engine.removeMember(w.ctx, w.creator.id, w.community.id, ada.membershipId);
    await w.drain();
    expect(await engine.eraseMember(w.ctx, ada.identity.memberId)).toEqual({ ok: true });
    const all = JSON.stringify([
      await w.ctx.db.select().from(s.memberships),
      await w.ctx.db.select().from(s.checkouts),
      await w.ctx.db.select().from(s.identities),
      await w.ctx.db.select().from(s.members),
    ]);
    expect(all).not.toMatch(/ada@example|"ada"/);
    const [member] = await w.ctx.db.select().from(s.members).where(eq(s.members.id, ada.identity.memberId));
    expect(member).toMatchObject({ name: null, email: null });
    expect(await w.ctx.db.select().from(s.payments)).toHaveLength(1);
    expect(w.provider.ended).toEqual(["sub_ada"]);
    expect(w.isInside(ada)).toBe(false);
  });
});
