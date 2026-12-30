import { DAY, HOUR } from "@rho/core";
import { schema as s } from "@rho/db";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import * as engine from "../src/index.ts";
import { type Person, World } from "../src/testing.ts";

let w: World;
beforeEach(async () => {
  w = await World.create();
});
afterEach(() => w.close());
afterAll(() => World.dispose());

const change = (p: Person, values: Partial<typeof s.memberships.$inferInsert>) =>
  w.ctx.db.update(s.memberships).set(values).where(eq(s.memberships.id, p.membershipId));
const windows = () => engine.listWindows(w.ctx, w.community.creatorId, w.community.id);
const coming = () => engine.listComingDays(w.ctx, w.community.creatorId, w.community.id);

it("gives everybody a window in the order they came, and forgets people long gone", async () => {
  const ada = await w.member("ada");
  const bo = await w.member("bo");
  const cy = await w.member("cy");
  await w.visitor("just_looking");
  const past = (days: number) => new Date(w.ctx.now().getTime() - days * DAY);
  // Set by hand, because only the picture is tested here.
  for (const [p, days] of [
    [ada, 3],
    [bo, 2],
    [cy, 1],
  ] as const)
    await change(p, { createdAt: past(days) });
  await change(bo, { desired: "out", actual: "out", desiredReason: "ended", removedAt: past(5) });
  expect((await windows()).map((x) => [x.name, x.status])).toEqual([
    ["ada", "active"],
    ["bo", "removed"],
    ["cy", "active"],
  ]);
  await change(bo, { removedAt: past(31) });
  expect((await windows()).map((x) => x.name)).toEqual(["ada", "cy"]);
});

it("counts who renews and who ends on each day", async () => {
  await w.member("ada");
  await w.member("bo");
  const cy = await w.member("cy");
  const dee = await w.member("dee");
  const now = w.ctx.now();
  // Will not renew.
  await change(cy, { autoRenew: false, removeAt: new Date(now.getTime() + 2 * DAY) });
  // The renewal failed. Out in a few hours, unless they pay.
  await change(dee, {
    paidThrough: new Date(now.getTime() - HOUR),
    removeAt: new Date(now.getTime() + HOUR),
  });
  // 10 March plus one month is 10 April, 31 days later, so it lies outside a 31-day view.
  expect(await coming()).toEqual([
    { day: 0, renewing: 0, ending: 1 },
    { day: 2, renewing: 0, ending: 1 },
  ]);
  w.jump(5 * DAY);
  expect(await coming()).toEqual([{ day: 26, renewing: 2, ending: 0 }]);
});

it("never shows another creator's community", async () => {
  await w.member("ada");
  const stranger = "00000000-0000-4000-8000-000000000000";
  await expect(engine.listWindows(w.ctx, stranger, w.community.id)).rejects.toThrow();
  await expect(engine.listComingDays(w.ctx, stranger, w.community.id)).rejects.toThrow();
});

it("compares income with the time before", async () => {
  await w.member("ada");
  const now = w.ctx.now();
  const back = (days: number) => new Date(now.getTime() - days * DAY);
  const { creatorId, id } = w.community;
  expect(await engine.income(w.ctx, creatorId, id, back(30))).toMatchObject([{ amountMinor: 1000 }]);
  expect(await engine.income(w.ctx, creatorId, id, back(60), back(30))).toEqual([]);
});
