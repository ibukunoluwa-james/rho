import { DAY, HOUR } from "@rho/core";
import { schema as s } from "@rho/db";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { decideGapRun, dismissGapRun, latestGapRun, reportPresence, runGapCheck } from "../src/gap.ts";
import { unknownFromList } from "../src/imports.ts";
import { countByFilter, listMembers } from "../src/members.ts";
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
    const all = Array.from({ length: 25 }, (_, i) => `s${i}`);
    const other = "00000000-0000-4000-8000-000000000000";
    expect(await decideGapRun(w.ctx, other, run?.id ?? "", { remove: all })).toBe(false);
    // One of them pays before the creator answers.
    const s3 = await w.member("s3");
    const choice = { remove: all.filter((id) => id !== "s7"), keep: ["s7"] };
    expect(await decideGapRun(w.ctx, w.community.id, run?.id ?? "", choice)).toBe(true);
    await w.drain();
    expect([...w.platform.inside.keys()].sort()).toEqual(["s3", "s7"]);
    expect(w.isInside(s3)).toBe(true);
  });

  it("refuses to act on a list that is days old", async () => {
    await start({ mode: "report_only" });
    w.platform.put("stranger");
    const run = await check();
    w.jump(4 * DAY);
    expect(await decideGapRun(w.ctx, w.community.id, run?.id ?? "", { remove: ["stranger"] })).toBe(false);
    expect(w.platform.inside.has("stranger")).toBe(true);
  });

  it("removes only the people who were chosen, and lists the others again", async () => {
    await start({ mode: "report_only" });
    w.platform.put("spammer", "friend", "nobody_looked");
    const run = await check();
    const choice = { remove: ["spammer", "not_on_the_list"], keep: ["friend"] };
    expect(await decideGapRun(w.ctx, w.community.id, run?.id ?? "", { remove: [] })).toBe(false);
    expect(await decideGapRun(w.ctx, w.community.id, run?.id ?? "", choice)).toBe(true);
    await w.drain();
    expect([...w.platform.inside.keys()].sort()).toEqual(["friend", "nobody_looked"]);
    const newest = await latestGapRun(w.ctx, w.community.id);
    expect(newest?.toRemove.map((p) => p.externalUserId)).toEqual(["nobody_looked"]);
  });

  it("never removes people the creator left inside, also once automatic removal is on", async () => {
    await start();
    const all = Array.from({ length: 24 }, (_, i) => `s${i}`);
    w.platform.put(...all);
    const first = await check();
    expect(first?.status).toBe("needs_approval");
    // Three go. The 21 others are over the limit, and with one more gone they are not.
    for (const remove of [["s0", "s1", "s2"], ["s3"]]) {
      const run = await latestGapRun(w.ctx, w.community.id);
      expect(await decideGapRun(w.ctx, w.community.id, run?.id ?? "", { remove })).toBe(true);
      await w.drain();
    }
    w.jump(6 * HOUR);
    w.platform.put("new_face");
    const last = await check();
    expect(last).toMatchObject({ status: "dismissed", removedCount: 1 });
    expect(last?.toRemove).toHaveLength(20);
    expect([...w.platform.inside.keys()].sort()).toEqual(all.slice(4).sort());
    // They were asked once, not at every check.
    expect(await w.notes("safety_stop")).toHaveLength(1);
  });

  it("does not ask again about the same long list", async () => {
    await start();
    for (let i = 0; i < 25; i++) w.platform.put(`s${i}`);
    await check();
    w.jump(6 * HOUR);
    expect((await check())?.status).toBe("needs_approval");
    expect(await w.notes("safety_stop")).toHaveLength(1);
  });

  it("remembers whom the creator left inside, and tells them apart from new people", async () => {
    await start({ mode: "report_only" });
    w.platform.put("friend");
    const run = await check();
    expect(run?.leftInside).toEqual([]);
    await dismissGapRun(w.ctx, w.community.id, run?.id ?? "");
    w.jump(HOUR);
    w.platform.put("new_face");
    const next = await check();
    expect(next?.toRemove).toHaveLength(2);
    expect(next?.leftInside).toEqual(["friend"]);
    w.jump(HOUR);
    w.platform.inside.delete("friend");
    expect((await check())?.leftInside).toEqual([]);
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

  it("says which strangers may be people from the creator's list", async () => {
    await start();
    const later = new Date(w.clock.now.getTime() + 10 * DAY);
    const row = { communityId: w.community.id, paidUntil: later };
    await w.ctx.db.insert(s.importRows).values([
      { ...row, email: "kemi@example.test", name: "Kemi Ade" },
      { ...row, email: "tunde.b@example.test" },
      // The check knows this one by the account, and this one's time is over.
      { ...row, externalUserId: "known", name: "Known One" },
      { ...row, email: "late@example.test", name: "Late", paidUntil: new Date(w.clock.now.getTime() - DAY) },
    ]);
    const strangers = [
      { externalUserId: "1", displayName: "kemi_ade" },
      { externalUserId: "2", displayName: "Tunde B" },
      { externalUserId: "3", displayName: "late" },
      { externalUserId: "4" },
    ];
    expect(await unknownFromList(w.ctx, w.community.id, strangers)).toEqual({
      waiting: 2,
      likely: { "1": "Kemi Ade", "2": "tunde.b@example.test" },
    });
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

    // Their own choice is not a problem for the creator to solve.
    const count = await countByFilter(w.ctx, w.creator.id, w.community.id);
    expect(count).toMatchObject({ left: 1, not_in: 0, attention: 0 });
    const { items } = await listMembers(w.ctx, w.creator.id, w.community.id, { filter: "left" });
    expect(items.map((m) => [m.externalUserId, m.status])).toEqual([["ada", "left"]]);

    // Removed once, paid again, and the join button waits: that is not "left".
    await w.ctx.db.update(s.memberships).set({ accessGrantedAt: w.clock.now });
    w.jump(HOUR);
    const again = await countByFilter(w.ctx, w.creator.id, w.community.id);
    expect(again).toMatchObject({ left: 0, not_in: 1, attention: 1 });
  });
});
