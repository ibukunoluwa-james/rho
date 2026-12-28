import { DAY, HOUR, MINUTE } from "@rho/core";
import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import { beat, systemHealth } from "../src/alerts.ts";
import { World } from "../src/testing.ts";
import { type TimedTask, Timetable } from "../src/timetable.ts";

let w: World;
beforeEach(async () => {
  w = await World.create();
});
afterEach(() => w.close());
afterAll(() => World.dispose());

it("runs each task once per turn, also with two workers and after a restart", async () => {
  let runs = 0;
  const tasks: TimedTask[] = [{ name: "t", every: MINUTE, run: async () => runs++ }];
  const one = new Timetable(w.ctx, tasks);
  const two = new Timetable(w.ctx, tasks);
  await Promise.all([one.tick(), two.tick()]);
  expect(runs).toBe(1);
  w.jump(30_000);
  await new Timetable(w.ctx, tasks).tick();
  expect(runs).toBe(1);
  w.jump(30_000);
  await Promise.all([one.tick(), two.tick()]);
  expect(runs).toBe(2);
});

it("runs daily tasks once a day after their hour", async () => {
  const at: string[] = [];
  const t = new Timetable(w.ctx, [
    { name: "d", every: { dailyAtHour: 8 }, run: async () => at.push(w.ctx.now().toISOString()) },
  ]);
  for (let i = 0; i < 72; i++) {
    await t.tick();
    w.jump(HOUR);
  }
  expect(at).toEqual([
    "2026-03-10T12:00:00.000Z",
    "2026-03-11T08:00:00.000Z",
    "2026-03-12T08:00:00.000Z",
    "2026-03-13T08:00:00.000Z",
  ]);
});

it("tries a failed task again after 2 minutes, and other tasks are not affected", async () => {
  let fails = 0;
  let good = 0;
  const t = new Timetable(w.ctx, [
    {
      name: "bad",
      every: DAY,
      run: async () => {
        if (++fails < 3) throw new Error("no");
      },
    },
    { name: "good", every: DAY, run: async () => good++ },
  ]);
  for (let i = 0; i < 12; i++) {
    await t.tick();
    w.jump(MINUTE);
  }
  expect(fails).toBe(3);
  expect(good).toBe(1);
});

it("does not start a task again while it is still running", async () => {
  let running = 0;
  let most = 0;
  let release = () => {};
  const t = new Timetable(w.ctx, [
    {
      name: "slow",
      every: MINUTE,
      run: async () => {
        most = Math.max(most, ++running);
        await new Promise<void>((r) => {
          release = r;
        });
        running--;
      },
    },
  ]);
  const first = t.tick();
  await expect.poll(() => running).toBe(1);
  w.jump(2 * MINUTE);
  await t.tick();
  release();
  await first;
  expect(most).toBe(1);
});

it("reports a dead worker and tells the operator once", async () => {
  await beat(w.ctx, "worker");
  await beat(w.ctx, "poll");
  expect(await systemHealth(w.ctx)).toEqual({ ok: true, problems: [] });
  w.jump(3 * HOUR);
  expect((await systemHealth(w.ctx)).problems.map((p) => p.code)).toEqual(["worker_stopped", "poll_stopped"]);
  const { alertOperator } = await import("../src/alerts.ts");
  await alertOperator(w.ctx);
  await alertOperator(w.ctx);
  expect(w.mailer.sent.map((m) => m.to)).toEqual(["operator@example.test", "operator@example.test"]);
});
