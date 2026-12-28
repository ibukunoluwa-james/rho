import { DAY, HOUR, MINUTE } from "@rho/core";
import { admin } from "@rho/db/testing";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type DiscordCommunity,
  type DiscordMember,
  discordCommunity,
  discordVisitor,
  isInGuild,
  membership,
  type Stack,
  startStack,
  until,
} from "./stack.ts";

let st: Stack;
let c: DiscordCommunity;
beforeAll(async () => {
  st = await startStack();
  c = await discordCommunity(st);
});
afterAll(() => st.close());

const pay = async (names: string[], plan: string): Promise<DiscordMember[]> => {
  const out: DiscordMember[] = [];
  for (const n of names) {
    const v = await discordVisitor(st, c, n, plan);
    await st.stripe.completeCheckout(v.url);
    out.push(v);
  }
  return out;
};

it("loses nobody when the worker, the database, Discord and Stripe fail in turn", async () => {
  // Payments arrive while no worker is running.
  const passes = await pay(["a1", "a2", "a3", "a4", "a5", "a6"], c.passId);
  const renewing = await pay(["r1", "r2", "r3"], c.monthlyId);
  const everybody = [...passes, ...renewing];
  expect(everybody.some((p) => isInGuild(st, c, p.userId))).toBe(false);

  // Discord is down when the worker starts.
  st.discord.controls.setDown(true);
  await st.startWorker();
  await until(
    "the worker has tried",
    async () => (await membership(st, passes[0]?.membershipId ?? "")).accessAttempts > 0,
  );
  st.discord.controls.setDown(false);
  await st.advance(3 * MINUTE);
  await until("everybody is in", () => everybody.every((p) => isInGuild(st, c, p.userId)), 40);

  // Every database connection is cut, again and again, exactly when the passes end.
  const cut = () =>
    admin(
      `select pg_terminate_backend(pid) from pg_stat_activity where datname = '${new URL(st.ctx.config.DATABASE_URL).pathname.slice(1)}'`,
    );
  await st.advance(30 * DAY + MINUTE);
  for (let i = 0; i < 6; i++) {
    await cut().catch(() => {});
    await new Promise((r) => setTimeout(r, 400));
  }
  await st.advance(3 * MINUTE);
  await until("the passes are out", () => passes.every((p) => !isInGuild(st, c, p.userId)), 40);
  expect(renewing.every((p) => isInGuild(st, c, p.userId))).toBe(true);

  // Stripe goes down over the renewal date, and its messages are lost. Nobody is removed for it.
  await st.stopWorker();
  st.stripe.dropWebhooks(1000);
  await st.advance(DAY);
  st.stripe.setDown(true);
  await st.startWorker();
  await st.advance(26 * HOUR);
  await until(
    "the removals wait",
    async () => (await membership(st, renewing[0]?.membershipId ?? "")).holdUntil !== null,
    30,
  );
  expect(renewing.every((p) => isInGuild(st, c, p.userId))).toBe(true);
  st.stripe.setDown(false);
  await st.advance(10 * MINUTE);
  await until(
    "the renewals are found",
    async () => {
      const rows = await Promise.all(renewing.map((p) => membership(st, p.membershipId)));
      return rows.every((m) => m.desired === "in" && (m.paidThrough ?? new Date(0)) > st.now());
    },
    40,
  );
  expect(renewing.every((p) => isInGuild(st, c, p.userId))).toBe(true);
}, 150_000);
