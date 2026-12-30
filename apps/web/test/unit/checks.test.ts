import type { GapRunRow } from "@rho/engine";
import { expect, test } from "vitest";
import { leftUntil } from "../../lib/activity.ts";
import { newStrangers, openCheck, strangersInside } from "../../lib/checks.ts";

const run = (status: GapRunRow["status"], found: string[], leftInside: string[] = []) =>
  ({
    status,
    toRemove: found.map((externalUserId) => ({ externalUserId, membershipId: null })),
    leftInside,
  }) as unknown as GapRunRow;

test("people left inside stay counted, but only new ones ask for attention", () => {
  const left = [run("running", []), run("dismissed", ["a", "b"], ["a", "b"])];
  expect(strangersInside(left)).toBe(2);
  expect(openCheck(left)?.toRemove).toHaveLength(2);
  expect(newStrangers(left)).toHaveLength(0);
  const next = [run("report_only", ["a", "b", "c"], ["a", "b"]), ...left];
  expect(strangersInside(next)).toBe(3);
  expect(newStrangers(next).map((p) => p.externalUserId)).toEqual(["c"]);
});

test("after a decision only those nobody decided about are still inside", () => {
  expect(strangersInside([run("applied", ["a"], ["b"])])).toBe(1);
  expect(strangersInside([run("applied", ["a"])])).toBe(0);
  expect(strangersInside([run("clean", []), run("report_only", ["a"])])).toBe(0);
  expect(openCheck([run("applied", ["a"], ["b"])])).toBeNull();
});

test("time left is never rounded up", () => {
  const now = new Date("2026-12-30T10:00:00Z");
  const after = (hours: number) => leftUntil(new Date(now.getTime() + hours * 3_600_000), now);
  expect(after(0.5)).toBe("in less than an hour");
  expect(after(1.9)).toBe("in 1 hour");
  expect(after(47.9)).toBe("in 47 hours");
  expect(after(71)).toBe("in 2 days");
});
