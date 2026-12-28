import { DAY, HOUR, MINUTE, PermanentError, TemporaryError } from "@rho/core";
import { schema as s } from "@rho/db";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { syncAccess } from "../src/access.ts";
import { systemHealth } from "../src/alerts.ts";
import { World, type WorldOptions } from "../src/testing.ts";

let w: World;
const start = async (opts?: WorldOptions) => {
  w = await World.create(opts);
  return w;
};
afterEach(() => w.close());
afterAll(() => World.dispose());
const MONTH = 31 * DAY;

describe("the end of a membership", () => {
  it("removes 24 hours after a renewal was due and nothing was paid", async () => {
    await start();
    const ada = await w.member("ada");
    w.jump(MONTH);
    await w.wait(23 * HOUR, 6 * HOUR);
    expect(w.isInside(ada)).toBe(true);
    await w.wait(HOUR + MINUTE, HOUR);
    expect(w.isInside(ada)).toBe(false);
    expect(await w.row(ada)).toMatchObject({
      actual: "out",
      desired: "out",
      desiredReason: "renewal_failed",
      autoRenew: false,
    });
    expect(w.provider.ended).toEqual(["sub_ada"]);
    expect(await w.notes("removed")).toHaveLength(1);
  });

  it("removes at the end of the paid time when renewal is off", async () => {
    await start();
    const bo = await w.member("bo", { kind: "fixed" });
    await w.wait(30 * DAY - HOUR, 3 * DAY);
    expect(w.isInside(bo)).toBe(true);
    await w.wait(HOUR, HOUR);
    expect(w.isInside(bo)).toBe(false);
  });

  it("uses the creator's longer renewal window", async () => {
    await start({ renewalWindowHours: 72 });
    const ada = await w.member("ada");
    w.jump(MONTH);
    await w.wait(71 * HOUR, 6 * HOUR);
    expect(w.isInside(ada)).toBe(true);
    await w.wait(2 * HOUR);
    expect(w.isInside(ada)).toBe(false);
  });

  it("lets a late payer straight back in", async () => {
    await start();
    const ada = await w.member("ada");
    w.jump(MONTH);
    await w.wait(2 * DAY, 12 * HOUR);
    expect(w.isInside(ada)).toBe(false);
    await w.offer(ada.membershipId, w.monthly);
    await w.pay(ada, { subscriptionId: "sub_new" });
    expect(w.isInside(ada)).toBe(true);
    expect(await w.row(ada)).toMatchObject({
      autoRenew: true,
      billingEndRequestedAt: null,
      billingEndedAt: null,
      subscriptionId: "sub_new",
    });
  });

  it("removes everybody who is due after the server was off, however long", async () => {
    await start();
    const people = [];
    for (let i = 0; i < 12; i++) people.push(await w.member(`p${i}`));
    const safe = await w.member("safe", {
      periodStart: w.clock.now,
      periodEnd: new Date(w.clock.now.getTime() + 400 * DAY),
    });
    w.jump(60 * DAY);
    await w.tick();
    expect(people.map((p) => w.isInside(p))).toEqual(people.map(() => false));
    expect(w.isInside(safe)).toBe(true);
  });
});

describe("nobody who paid is removed", () => {
  it("finds a missed renewal in the last look before removing", async () => {
    await start();
    const ada = await w.member("ada");
    const renewal = w.payment(ada, {
      kind: "renewal",
      occurredAt: new Date("2026-04-10T12:01:00Z"),
      periodStart: new Date("2026-04-10T12:00:00Z"),
      periodEnd: new Date("2026-05-10T12:00:00Z"),
    });
    w.provider.snapshots.set(ada.membershipId, { state: "active", autoRenew: true, payments: [renewal] });
    w.jump(MONTH);
    await w.wait(25 * HOUR, 6 * HOUR);
    expect(w.isInside(ada)).toBe(true);
    expect(w.platform.count("remove:ada")).toBe(0);
    expect((await w.row(ada)).paidThrough).toEqual(new Date("2026-05-10T12:00:00Z"));
  });

  it("stops the removal when a payment lands during the last look", async () => {
    await start();
    const ada = await w.member("ada");
    w.jump(MONTH + 25 * HOUR);
    w.provider.onSnapshot = async () => {
      w.provider.onSnapshot = undefined;
      await w.apply(
        w.payment(ada, {
          kind: "renewal",
          periodStart: new Date("2026-04-10T12:00:00Z"),
          periodEnd: new Date("2026-05-10T12:00:00Z"),
        }),
      );
    };
    await w.tick();
    expect(w.isInside(ada)).toBe(true);
    expect(w.platform.count("remove:ada")).toBe(0);
  });

  it("puts a member back when the payment lands during the removal itself", async () => {
    await start();
    const ada = await w.member("ada");
    w.jump(MONTH + 25 * HOUR);
    w.platform.onRemove = async () => {
      w.platform.onRemove = undefined;
      await w.apply(
        w.payment(ada, {
          kind: "renewal",
          periodStart: new Date("2026-04-10T12:00:00Z"),
          periodEnd: new Date("2026-05-10T12:00:00Z"),
        }),
      );
      return undefined;
    };
    await w.tick();
    expect(w.platform.count("remove:ada")).toBe(1);
    expect(w.isInside(ada)).toBe(true);
    expect(await w.row(ada)).toMatchObject({ desired: "in", actual: "in" });
  });

  it("waits up to 6 hours when the provider is down, then asks the creator", async () => {
    await start();
    const ada = await w.member("ada");
    w.jump(MONTH);
    await w.wait(23 * HOUR, 6 * HOUR);
    w.provider.down = true;
    await w.wait(6 * HOUR, 30 * MINUTE);
    expect(w.isInside(ada)).toBe(true);
    expect((await w.row(ada)).holdUntil).not.toBeNull();
    expect((await systemHealth(w.ctx)).problems.map((p) => p.code)).toContain("provider_unreachable");
    await w.wait(2 * HOUR, 30 * MINUTE);
    expect(await w.row(ada)).toMatchObject({ needsDecision: true, actual: "in" });
    expect(await w.notes("needs_decision")).toHaveLength(1);
    // The provider answers again: no payment there, so the removal goes ahead by itself.
    w.provider.down = false;
    await w.wait(2 * HOUR, 30 * MINUTE);
    expect(w.isInside(ada)).toBe(false);
  });

  it("does not remove when the provider says the subscription is active but unpaid here", async () => {
    await start();
    const ada = await w.member("ada");
    w.provider.snapshots.set(ada.membershipId, { state: "active", autoRenew: true, payments: [] });
    w.jump(MONTH);
    await w.wait(30 * HOUR, 6 * HOUR);
    expect(w.isInside(ada)).toBe(true);
    expect((await w.row(ada)).holdUntil).not.toBeNull();
  });
});

describe("a platform that does not cooperate", () => {
  it("keeps trying through an outage and then lets the member in", async () => {
    await start();
    w.platform.down = true;
    const ada = await w.member("ada");
    expect(await w.row(ada)).toMatchObject({ actual: "out", accessAttempts: 1 });
    await w.wait(2 * MINUTE, 10_000);
    expect((await w.row(ada)).accessAttempts).toBeGreaterThan(1);
    w.platform.down = false;
    await w.wait(30 * MINUTE, MINUTE);
    expect(w.isInside(ada)).toBe(true);
    expect(await w.row(ada)).toMatchObject({ accessAttempts: 0, accessError: null });
  });

  it("gives up after 8 tries, tells the creator, and still tries again the next day", async () => {
    await start();
    w.platform.down = true;
    const ada = await w.member("ada");
    await w.wait(12 * HOUR, 10 * MINUTE);
    expect(await w.row(ada)).toMatchObject({ accessAttempts: 8, accessErrorCode: "gave_up" });
    expect(await w.notes("access_failed")).toHaveLength(1);
    w.platform.down = false;
    await w.wait(DAY, 3 * HOUR);
    expect(w.isInside(ada)).toBe(true);
  });

  it("does not use up tries when it is asked to slow down", async () => {
    await start();
    let n = 0;
    w.platform.onAdmit = async () => {
      if (++n <= 20) throw new TemporaryError("Slow down", { retryAfterSeconds: 5 });
      return undefined;
    };
    const ada = await w.member("ada");
    await w.wait(5 * MINUTE, 6_000);
    expect(w.isInside(ada)).toBe(true);
    expect(await w.notes("access_failed")).toHaveLength(0);
  });

  it("tells the member, not the creator, when only the member can fix it", async () => {
    await start();
    w.platform.onAdmit = async () => {
      throw new PermanentError("server_limit", "You are in 100 servers. Leave one to join.");
    };
    const ada = await w.member("ada");
    await w.wait(2 * HOUR);
    expect(await w.notes("join_problem")).toHaveLength(1);
    expect(await w.notes("access_failed")).toHaveLength(0);
    expect((await w.row(ada)).accessError).toContain("100 servers");
    expect(w.platform.count("admit:ada")).toBe(1);
  });

  it("does not believe a removal until the platform shows the person outside", async () => {
    await start();
    const ada = await w.member("ada", { kind: "fixed" });
    w.platform.onRemove = async () => ({ status: "removed" });
    w.jump(30 * DAY);
    await w.wait(MINUTE, MINUTE);
    expect((await w.row(ada)).actual).toBe("in");
    w.platform.onRemove = undefined;
    await w.wait(HOUR, 5 * MINUTE);
    expect(await w.row(ada)).toMatchObject({ actual: "out" });
    expect(w.isInside(ada)).toBe(false);
  });

  it("waits for the member to tap, and remembers the link", async () => {
    await start({ platform: "telegram" });
    w.platform.onAdmit = async () => ({
      status: "action_needed",
      by: "member",
      joinUrl: "https://t.me/+abc",
    });
    const ada = await w.member("ada");
    expect(await w.row(ada)).toMatchObject({
      actual: "out",
      waitingFor: "member",
      joinUrl: "https://t.me/+abc",
    });
    await w.wait(HOUR, 10 * MINUTE);
    await w.wait(4 * DAY, 4 * HOUR);
    expect(w.platform.count("admit:ada")).toBe(1);
    const kinds = (await w.notes()).map((n) => n.kind).filter((k) => k.startsWith("join"));
    expect(kinds.sort()).toEqual(["join_10m", "join_24h", "join_72h", "join_ready"]);
  });
});

describe("many things at once", () => {
  it("adds only once when many workers get the same job", async () => {
    await start();
    const ada = await w.visitor("ada");
    await w.apply(w.payment(ada));
    await Promise.all(Array.from({ length: 4 }, () => syncAccess(w.ctx, ada.membershipId)));
    expect(w.platform.count("admit:ada")).toBe(1);
  });

  it("finds work by itself when every wake-up job is lost", async () => {
    await start();
    const ada = await w.visitor("ada");
    w.queue.broken = true;
    await w.apply(w.payment(ada));
    expect(w.isInside(ada)).toBe(false);
    w.queue.broken = false;
    await w.tick();
    expect(w.isInside(ada)).toBe(true);
  });

  it("does nothing while the community is paused, and catches up afterwards", async () => {
    await start();
    const ada = await w.member("ada", { kind: "fixed" });
    await w.ctx.db
      .update(s.communities)
      .set({ status: "paused" })
      .where(eq(s.communities.id, w.community.id));
    await w.wait(32 * DAY, 2 * DAY);
    expect(w.isInside(ada)).toBe(true);
    await w.ctx.db
      .update(s.communities)
      .set({ status: "active" })
      .where(eq(s.communities.id, w.community.id));
    await w.wait(5 * MINUTE, MINUTE);
    expect(w.isInside(ada)).toBe(false);
  });
});

describe("WhatsApp", () => {
  it("opens a task for the creator to add and to remove, and lists them once a day", async () => {
    await start({ platform: "whatsapp" });
    const waiting = async () => ({ status: "action_needed" as const, by: "creator" as const });
    w.platform.onAdmit = waiting;
    w.platform.onRemove = waiting;
    const ada = await w.member("ada", { kind: "fixed" });
    const open = async () =>
      (await w.ctx.db.select().from(s.manualTasks))
        .filter((t) => !t.doneAt && !t.canceledAt)
        .map((t) => t.kind);
    expect(await open()).toEqual(["approve"]);
    await w.wait(2 * DAY, 4 * HOUR);
    expect((await w.notes("manual_tasks")).length).toBeGreaterThanOrEqual(2);
    // Never added, and the time is over: the first task disappears by itself.
    await w.wait(29 * DAY, 12 * HOUR);
    expect((await w.row(ada)).desired).toBe("out");
    expect(await open()).toEqual([]);
  });
});
