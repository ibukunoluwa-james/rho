import { DAY, HOUR } from "@rho/core";
import { schema as s } from "@rho/db";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { approveGapRun, reportPresence, runGapCheck } from "../src/gap.ts";
import { World, type WorldOptions } from "../src/testing.ts";

let w: World;
const start = async (opts?: WorldOptions) => {
  w = await World.create(opts);
  return w;
};
afterEach(() => w.close());
afterAll(() => World.dispose());
const check = () => runGapCheck(w.ctx, w.community.id, { pace: Number.POSITIVE_INFINITY });
const update = (v: Partial<typeof s.communities.$inferInsert>) =>
  w.ctx.db.update(s.communities).set(v).where(eq(s.communities.id, w.community.id));

describe("the member check", () => {
  it("removes strangers and puts back paying members who are missing", async () => {
    await start();
    const ada = await w.member("ada");
    w.platform.put("stranger");
    w.platform.inside.set("helper-bot", { externalUserId: "helper-bot", isBot: true });
    w.platform.inside.set("owner", { externalUserId: "owner", isProtected: true });
    await w.ctx.db
      .insert(s.exemptions)
      .values({ communityId: w.community.id, externalUserId: "guest", kind: "guest" });
    w.platform.put("guest");
    w.platform.inside.delete("ada");
    w.jump(HOUR);
    const run = await check();
    expect(run).toMatchObject({ status: "applied", removedCount: 1 });
    expect([...w.platform.inside.keys()].sort()).toEqual(["ada", "guest", "helper-bot", "owner"]);
    expect(await w.row(ada)).toMatchObject({ actual: "in" });
    expect(await w.notes("removed")).toHaveLength(0);
  });

  it("does not pull back somebody who keeps leaving", async () => {
    await start();
    const ada = await w.member("ada");
    for (let i = 0; i < 3; i++) {
      w.jump(HOUR);
      w.platform.inside.delete("ada");
      w.platform.put("other");
      await w.ctx.db
        .insert(s.exemptions)
        .values({ communityId: w.community.id, externalUserId: "other", kind: "guest" })
        .onConflictDoNothing();
      await check();
    }
    expect(w.platform.count("admit:ada")).toBe(2);
    expect(await w.row(ada)).toMatchObject({ desired: "in", actual: "out", waitingFor: "member" });
  });

  it("only reports in a new community", async () => {
    await start({ mode: "report_only" });
    w.platform.put("stranger", "another");
    const run = await check();
    expect(run?.status).toBe("report_only");
    expect(run?.toRemove).toHaveLength(2);
    expect(w.platform.inside.size).toBe(2);
    expect(await w.notes("first_report")).toHaveLength(1);
  });

  it("leaves people whose time just ended to the normal removals", async () => {
    await start();
    for (let i = 0; i < 25; i++) await w.member(`m${i}`);
    await w.ctx.db
      .update(s.memberships)
      .set({ desired: "out", desiredReason: "ended", removeAt: w.ctx.now() });
    const run = await check();
    expect(run).toMatchObject({ status: "clean", toRemove: [] });
    expect(await w.notes("safety_stop")).toHaveLength(0);
  });

  it("stops when it would remove too many, and waits for the creator, who can keep people", async () => {
    await start();
    for (let i = 0; i < 25; i++) w.platform.put(`s${i}`);
    const run = await check();
    expect(run?.status).toBe("needs_approval");
    expect(w.platform.inside.size).toBe(25);
    expect(await w.notes("safety_stop")).toHaveLength(1);
    // Another creator's community cannot approve it.
    expect(await approveGapRun(w.ctx, "00000000-0000-4000-8000-000000000000", run?.id ?? "")).toBe(false);
    // One of them pays before the creator answers.
    const s3 = await w.member("s3");
    expect(await approveGapRun(w.ctx, w.community.id, run?.id ?? "", ["s7"])).toBe(true);
    await w.drain();
    expect([...w.platform.inside.keys()].sort()).toEqual(["s3", "s7"]);
    expect(w.isInside(s3)).toBe(true);
  });

  it("refuses to act on a list that is days old", async () => {
    await start({ mode: "report_only" });
    w.platform.put("stranger");
    const run = await check();
    w.jump(4 * DAY);
    expect(await approveGapRun(w.ctx, w.community.id, run?.id ?? "")).toBe(false);
  });

  it("does not take an empty answer for an empty community", async () => {
    await start();
    const ada = await w.member("ada");
    w.platform.inside.clear();
    const run = await check();
    expect(run?.status).toBe("failed");
    expect((await w.row(ada)).actual).toBe("in");
  });

  it("removes a former member who came back in through an old link", async () => {
    await start();
    const ada = await w.member("ada", { kind: "fixed" });
    w.jump(31 * DAY);
    await w.tick();
    expect(w.isInside(ada)).toBe(false);
    w.platform.put("ada");
    w.jump(6 * HOUR);
    await w.tick();
    expect(w.isInside(ada)).toBe(false);
  });

  it("protects imported members who have not claimed their place yet", async () => {
    await start();
    w.platform.put("old-1", "old-2");
    await w.ctx.db.insert(s.importRows).values([
      {
        communityId: w.community.id,
        externalUserId: "old-1",
        paidUntil: new Date(w.clock.now.getTime() + 10 * DAY),
      },
      {
        communityId: w.community.id,
        externalUserId: "old-2",
        paidUntil: new Date(w.clock.now.getTime() - DAY),
      },
    ]);
    await check();
    expect([...w.platform.inside.keys()]).toEqual(["old-1"]);
  });
});

describe("Telegram, where nobody can list the members", () => {
  it("looks people up one by one and reports the ones it does not know", async () => {
    await start({ platform: "telegram" });
    const ada = await w.member("ada");
    w.platform.put("silent-1", "silent-2", "seen");
    await reportPresence(w.ctx, w.community.id, { externalUserId: "silent-1", presence: "out" });
    await update({ mode: "report_only" });
    await reportPresence(w.ctx, w.community.id, {
      externalUserId: "seen",
      presence: "in",
      displayName: "Seen",
    });
    await update({ mode: "enforcing" });
    w.jump(HOUR);
    const run = await check();
    expect(run).toMatchObject({ status: "applied", removedCount: 1, unknownCount: 2 });
    expect(w.platform.inside.has("seen")).toBe(false);
    expect(w.isInside(ada)).toBe(true);
    expect(await w.notes("unknown_members")).toHaveLength(1);
  });
});

describe("live events from the platform", () => {
  it("removes a stranger at once, but never a bot, an admin or a paying member", async () => {
    await start();
    const ada = await w.member("ada");
    w.platform.put("stranger", "admin", "robot");
    await reportPresence(w.ctx, w.community.id, {
      externalUserId: "admin",
      presence: "in",
      isProtected: true,
    });
    await reportPresence(w.ctx, w.community.id, { externalUserId: "robot", presence: "in", isBot: true });
    await reportPresence(w.ctx, w.community.id, { externalUserId: "ada", presence: "in" });
    await reportPresence(w.ctx, w.community.id, { externalUserId: "stranger", presence: "in" });
    expect([...w.platform.inside.keys()].sort()).toEqual(["ada", "admin", "robot"]);
    expect(w.isInside(ada)).toBe(true);
  });

  it("notices that a member came in through the link", async () => {
    await start({ platform: "telegram" });
    w.platform.onAdmit = async () => ({ status: "action_needed", by: "member", joinUrl: "https://t.me/+x" });
    const ada = await w.member("ada");
    await reportPresence(w.ctx, w.community.id, { externalUserId: "ada", presence: "in" });
    await w.drain();
    expect(await w.row(ada)).toMatchObject({ actual: "in", waitingFor: null });
    expect(await w.notes("joined")).toHaveLength(1);
  });

  it("does not drag back a member who leaves, but tells them they have paid time", async () => {
    await start();
    const ada = await w.member("ada");
    w.platform.inside.delete("ada");
    await reportPresence(w.ctx, w.community.id, { externalUserId: "ada", presence: "out" });
    await w.wait(2 * HOUR, HOUR);
    expect(w.platform.count("admit:ada")).toBe(1);
    expect((await w.row(ada)).actual).toBe("out");
    expect(await w.notes("left_early")).toHaveLength(1);
  });
});
