import { describe, expect, it } from "vitest";
import {
  accessRetryDelaySeconds,
  addPeriods,
  clampRenewalWindow,
  DAY,
  dueEndingReminder,
  dueJoinReminder,
  exceedsSafetyLimit,
  formatMoney,
  HOUR,
  MINUTE,
  nextRenewalAttempt,
  parseMoney,
  planGap,
  safetyLimit,
} from "../src/index.ts";

describe("periods", () => {
  it("counts months from the anchor, so the day does not drift", () => {
    const jan31 = new Date("2027-01-31T10:00:00Z");
    const month = { unit: "month", count: 1 } as const;
    expect(addPeriods(jan31, month, 1).toISOString()).toBe("2027-02-28T10:00:00.000Z");
    expect(addPeriods(jan31, month, 2).toISOString()).toBe("2027-03-31T10:00:00.000Z");
    expect(addPeriods(jan31, month, 13).toISOString()).toBe("2028-02-29T10:00:00.000Z");
  });
  it("handles days, weeks and years", () => {
    const d = new Date("2027-01-01T00:00:00Z");
    expect(addPeriods(d, { unit: "day", count: 30 }).toISOString()).toBe("2027-01-31T00:00:00.000Z");
    expect(addPeriods(d, { unit: "week", count: 2 }).toISOString()).toBe("2027-01-15T00:00:00.000Z");
    expect(addPeriods(d, { unit: "year", count: 1 }).toISOString()).toBe("2028-01-01T00:00:00.000Z");
  });
});

describe("money", () => {
  it("formats and reads amounts in the right unit", () => {
    expect(formatMoney(1250, "usd")).toBe("$12.50");
    expect(formatMoney(500, "XTR")).toBe("500 Stars");
    expect(formatMoney(500, "JPY")).toContain("500");
    expect(parseMoney("12.5", "USD")).toBe(1250);
    expect(parseMoney("1,200", "NGN")).toBe(120000);
    expect(parseMoney("0.29", "USD")).toBe(29);
    // Written the way most of Europe, Latin America and Africa write it.
    expect(parseMoney("12,50", "EUR")).toBe(1250);
    expect(parseMoney("12,5", "EUR")).toBe(1250);
    expect(parseMoney("0,99", "EUR")).toBe(99);
    expect(parseMoney("1.200,50", "EUR")).toBe(120050);
    expect(parseMoney("1,200.50", "USD")).toBe(120050);
    expect(parseMoney("1 200", "EUR")).toBe(120000);
    expect(parseMoney("1.200.000", "IDR")).toBe(120000000);
    expect(parseMoney("1,200", "JPY")).toBe(1200);
    // These could mean two amounts, or none.
    expect(parseMoney("1.200", "EUR")).toBeNull();
    expect(parseMoney("1,200", "KWD")).toBeNull();
    expect(parseMoney("12 50", "EUR")).toBeNull();
    expect(parseMoney("12,50,00", "EUR")).toBeNull();
    expect(parseMoney("0,990", "EUR")).toBeNull();
    expect(parseMoney("12.555", "USD")).toBeNull();
    expect(parseMoney("5.5", "XTR")).toBeNull();
    expect(parseMoney("-5", "USD")).toBeNull();
  });
});

describe("gap check", () => {
  const base = { exempt: new Set(["staff"]), removalStyle: "kick" as const };
  it("finds unpaid people inside and paid people outside", () => {
    const plan = planGap({
      ...base,
      actual: [
        { externalUserId: "paid" },
        { externalUserId: "expired" },
        { externalUserId: "stranger" },
        { externalUserId: "staff" },
        { externalUserId: "bot", isBot: true },
        { externalUserId: "owner", isProtected: true },
      ],
      expected: [
        { externalUserId: "paid", membershipId: "m1", shouldBeIn: true },
        { externalUserId: "expired", membershipId: "m2", shouldBeIn: false },
        { externalUserId: "missing", membershipId: "m3", shouldBeIn: true },
      ],
    });
    expect(plan.toRemove.map((r) => r.externalUserId)).toEqual(["expired", "stranger"]);
    expect(plan.toAdd).toEqual([{ externalUserId: "missing", membershipId: "m3" }]);
  });
  it("in role mode only looks at the paid role", () => {
    const plan = planGap({
      ...base,
      removalStyle: "role",
      actual: [
        { externalUserId: "free", hasPaidRole: false },
        { externalUserId: "expired", hasPaidRole: true },
        { externalUserId: "paid", hasPaidRole: false },
      ],
      expected: [
        { externalUserId: "paid", membershipId: "m1", shouldBeIn: true },
        { externalUserId: "expired", membershipId: "m2", shouldBeIn: false },
      ],
    });
    expect(plan.toRemove.map((r) => r.externalUserId)).toEqual(["expired"]);
    expect(plan.toAdd.map((r) => r.externalUserId)).toEqual(["paid"]);
  });
  it("stops above 20 people or 5%, whichever is larger", () => {
    expect(safetyLimit(50)).toBe(20);
    expect(safetyLimit(2000)).toBe(100);
    expect(exceedsSafetyLimit(20, 50)).toBe(false);
    expect(exceedsSafetyLimit(21, 50)).toBe(true);
    expect(exceedsSafetyLimit(101, 2000)).toBe(true);
  });
});

describe("timing", () => {
  const t = new Date("2027-01-30T00:00:00Z");
  it("retries renewals at 0, 4 and 20 hours, then stops", () => {
    expect(nextRenewalAttempt(t, 0)).toEqual(t);
    expect(nextRenewalAttempt(t, 1)).toEqual(new Date(t.getTime() + 4 * HOUR));
    expect(nextRenewalAttempt(t, 2)).toEqual(new Date(t.getTime() + 20 * HOUR));
    expect(nextRenewalAttempt(t, 3)).toBeNull();
    expect(nextRenewalAttempt(t, 3, 72)).toEqual(new Date(t.getTime() + 44 * HOUR));
    expect(nextRenewalAttempt(t, 5, 72)).toBeNull();
  });
  it("sends ending reminders at the right moments", () => {
    const start = new Date(t.getTime() - 30 * DAY);
    const before = (d: number) => new Date(t.getTime() - d * DAY);
    expect(dueEndingReminder(t, true, start, before(8))).toBeNull();
    expect(dueEndingReminder(t, true, start, before(7))).toBe("ending_7d");
    expect(dueEndingReminder(t, false, start, before(7))).toBeNull();
    expect(dueEndingReminder(t, false, start, before(3))).toBe("ending_3d");
    expect(dueEndingReminder(t, false, start, before(0.5))).toBe("ending_1d");
    expect(dueEndingReminder(t, false, start, t)).toBeNull();
    expect(dueEndingReminder(t, true, before(7), before(7))).toBeNull();
  });
  it("nudges paid members who have not joined", () => {
    const after = (ms: number) => new Date(t.getTime() + ms);
    expect(dueJoinReminder(t, after(9 * MINUTE))).toBeNull();
    expect(dueJoinReminder(t, after(10 * MINUTE))).toBe("join_10m");
    expect(dueJoinReminder(t, after(25 * HOUR))).toBe("join_24h");
    expect(dueJoinReminder(t, after(80 * HOUR))).toBe("join_72h");
  });
  it("backs off, and obeys the platform's wait time", () => {
    expect(accessRetryDelaySeconds(1)).toBe(5);
    expect(accessRetryDelaySeconds(4)).toBe(40);
    expect(accessRetryDelaySeconds(1, 90)).toBe(90);
    expect(accessRetryDelaySeconds(50)).toBe(3600);
  });
  it("keeps the renewal window between 1 and 7 days", () => {
    expect(clampRenewalWindow(0)).toBe(24);
    expect(clampRenewalWindow(72)).toBe(72);
    expect(clampRenewalWindow(9999)).toBe(168);
    expect(clampRenewalWindow(Number.NaN)).toBe(24);
  });
});
