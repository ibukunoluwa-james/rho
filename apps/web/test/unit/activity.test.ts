import type { ActivityItem } from "@rho/engine";
import { expect, test } from "vitest";
import { away, byDay, dayName, groupActivity } from "../../lib/activity.ts";

const at = (iso: string) => new Date(iso);
let id = 0;
const item = (action: string, when: string, membershipId: string | null = "m1", more = {}): ActivityItem => ({
  id: ++id,
  at: at(when),
  actor: "system",
  action,
  reason: null,
  detail: {},
  membershipId,
  memberName: membershipId,
  ...more,
});

test("paying, getting time and getting in are one line", () => {
  const lines = groupActivity(
    [
      item("member_added", "2026-12-30T10:00:05Z"),
      item("member_added", "2026-12-30T10:00:04Z", "m2"),
      item("access_granted", "2026-12-30T10:00:01Z"),
      item("payment_received", "2026-12-30T10:00:01Z"),
    ],
    10,
  );
  expect(lines.map((l) => [l.membershipId, l.text])).toEqual([
    ["m1", "Paid. Is in."],
    ["m2", "Is in."],
  ]);
});

test("a removal says once why it happened, and a free place keeps its own line", () => {
  const [gone] = groupActivity(
    [
      item("member_removed", "2026-12-30T10:00:05Z", "m1", { reason: "ended" }),
      item("access_ended", "2026-12-30T10:00:01Z", "m1", { reason: "ended" }),
    ],
    10,
  );
  expect(gone?.text).toBe("Was removed, because the paid time was over.");
  const [free] = groupActivity(
    [item("access_granted", "2026-12-30T10:00:01Z", "m1", { reason: "exempt" })],
    10,
  );
  expect(free?.text).toBe("Was given a free place.");
});

test("paying twice by mistake can be seen", () => {
  const pay = (when: string) =>
    item("payment_received", when, "m1", { detail: { amount: 3000, currency: "USD" } });
  const [line] = groupActivity(
    [pay("2026-12-30T10:08:00Z"), pay("2026-12-30T10:04:00Z"), pay("2026-12-30T10:00:00Z")],
    10,
  );
  expect(line?.text).toBe("Paid 3 times ($90 together).");
});

test("things far apart, or about the community itself, stay separate", () => {
  const lines = groupActivity(
    [
      item("renewal_paid", "2026-12-30T10:00:00Z"),
      item("payment_received", "2026-11-30T10:00:00Z"),
      item("settings_changed", "2026-11-30T09:00:00Z", null),
      item("settings_changed", "2026-11-30T09:00:00Z", null),
    ],
    3,
  );
  expect(lines).toHaveLength(3);
});

test("days are named from today, across midnight and months", () => {
  const now = at("2027-01-01T00:30:00Z");
  expect(dayName(at("2027-01-01T00:00:00Z"), now)).toBe("Today");
  expect(dayName(at("2026-12-31T23:59:00Z"), now)).toBe("Yesterday");
  expect(dayName(at("2026-12-30T23:59:00Z"), now)).toBe("30 December");
  const moments = groupActivity(
    [item("paused", "2027-01-01T00:10:00Z", null), item("resumed", "2026-12-31T23:50:00Z", null)],
    5,
  );
  expect(byDay(moments, now).map((d) => d.day)).toEqual(["Today", "Yesterday"]);
});

test("distances count calendar days", () => {
  const now = at("2026-12-30T23:30:00Z");
  expect(away(at("2026-12-31T00:10:00Z"), now)).toBe("tomorrow");
  expect(away(at("2027-01-30T00:00:00Z"), now)).toBe("in 31 days");
  expect(away(at("2026-12-30T01:00:00Z"), now)).toBe("today");
  expect(away(at("2026-12-25T01:00:00Z"), now)).toBe("5 days ago");
});
