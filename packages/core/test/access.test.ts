import { describe, expect, it } from "vitest";
import { type AccessFlags, DAY, decideAccess, HOUR, type LedgerEntry } from "../src/index.ts";

const T0 = new Date("2027-01-01T00:00:00Z");
const at = (days: number, hours = 0) => new Date(T0.getTime() + days * DAY + hours * HOUR);
const paid = (start: number, end: number, over: Partial<LedgerEntry> = {}): LedgerEntry => ({
  status: "succeeded",
  occurredAt: at(start),
  periodStart: at(start),
  periodEnd: at(end),
  ...over,
});
const renewing: AccessFlags = { autoRenew: true, renewalWindowHours: 24 };
const ending: AccessFlags = { autoRenew: false, renewalWindowHours: 24 };

describe("access rules (plan.md section 4)", () => {
  it("first payment lets the member in until the end of the period plus the window", () => {
    const d = decideAccess([paid(0, 30)], renewing, at(1));
    expect(d).toMatchObject({ desired: "in", reason: "paid", paidThrough: at(30), removeAt: at(31) });
  });
  it("a renewal moves the end date forward", () => {
    const d = decideAccess([paid(0, 30), paid(30, 60)], renewing, at(31));
    expect(d).toMatchObject({ desired: "in", paidThrough: at(60), removeAt: at(61) });
  });
  it("a cancelled member stays until the paid date, with no extra window", () => {
    expect(decideAccess([paid(0, 30)], ending, at(29))).toMatchObject({ desired: "in", removeAt: at(30) });
    expect(decideAccess([paid(0, 30)], ending, at(30))).toMatchObject({ desired: "out", reason: "ended" });
  });
  it("a failed renewal keeps access until the window closes", () => {
    expect(decideAccess([paid(0, 30)], renewing, at(30, 12))).toMatchObject({
      desired: "in",
      reason: "renewal_pending",
    });
    expect(decideAccess([paid(0, 30)], renewing, at(31))).toMatchObject({
      desired: "out",
      reason: "renewal_failed",
    });
  });
  it("respects a longer window", () => {
    const flags = { ...renewing, renewalWindowHours: 72 };
    expect(decideAccess([paid(0, 30)], flags, at(32))).toMatchObject({ desired: "in" });
    expect(decideAccess([paid(0, 30)], flags, at(33))).toMatchObject({ desired: "out" });
  });
  it("a full refund ends access at once", () => {
    const refunded = paid(0, 30, { status: "refunded", statusChangedAt: at(5) });
    expect(decideAccess([refunded], renewing, at(5))).toMatchObject({
      desired: "out",
      reason: "refunded",
      removeAt: at(5),
    });
  });
  it("refunding the current period ends access even when older periods were paid", () => {
    const d = decideAccess(
      [paid(0, 30), paid(30, 60, { status: "refunded", statusChangedAt: at(40) })],
      ending,
      at(40),
    );
    expect(d).toMatchObject({ desired: "out", reason: "refunded", removeAt: at(40) });
  });
  it("refunding an old period does not remove someone whose current period is paid", () => {
    const d = decideAccess(
      [paid(0, 30, { status: "refunded", statusChangedAt: at(40) }), paid(30, 60)],
      renewing,
      at(40),
    );
    expect(d.desired).toBe("in");
  });
  it("an open dispute stops access at once, and winning restores it", () => {
    const open = paid(0, 30, { status: "disputed", statusChangedAt: at(3) });
    expect(decideAccess([open], renewing, at(3))).toMatchObject({
      desired: "out",
      reason: "disputed",
      removeAt: at(3),
    });
    expect(decideAccess([paid(0, 30)], renewing, at(10)).desired).toBe("in");
  });
  it("a lost dispute blocks access until a newer payment", () => {
    const lost = paid(0, 30, { status: "dispute_lost", statusChangedAt: at(35) });
    expect(decideAccess([lost, paid(30, 60)], renewing, at(36)).desired).toBe("out");
    expect(decideAccess([lost, paid(40, 70)], renewing, at(41)).desired).toBe("in");
  });
  it("a late payment lets the member back in", () => {
    const d = decideAccess([paid(0, 30), paid(30, 60, { occurredAt: at(33) })], renewing, at(33));
    expect(d.desired).toBe("in");
  });
  it("an exemption never ends, or ends on its date", () => {
    expect(decideAccess([], { ...ending, exemptUntil: true }, at(999))).toMatchObject({
      desired: "in",
      removeAt: null,
    });
    expect(decideAccess([], { ...ending, exemptUntil: at(10) }, at(9))).toMatchObject({
      desired: "in",
      removeAt: at(10),
    });
    expect(decideAccess([], { ...ending, exemptUntil: at(10) }, at(10)).desired).toBe("out");
  });
  it("removal by the creator cancels what was paid, but a new payment counts", () => {
    const flags = { ...renewing, revokedAt: at(5) };
    expect(decideAccess([paid(0, 30)], flags, at(6))).toMatchObject({ desired: "out", reason: "revoked" });
    expect(decideAccess([paid(0, 30), paid(7, 37)], flags, at(8)).desired).toBe("in");
  });
  it("a ban beats payment and exemption", () => {
    expect(decideAccess([paid(0, 30)], { ...renewing, banned: true, exemptUntil: true }, at(1)).desired).toBe(
      "out",
    );
  });
  it("someone who never paid is out, with nothing to remove", () => {
    expect(decideAccess([], renewing, at(0))).toMatchObject({
      desired: "out",
      reason: "never_paid",
      removeAt: null,
    });
  });
});

describe("order and repetition do not matter", () => {
  it("gives the same answer for every order of the same ledger", () => {
    const ledger = [
      paid(0, 30),
      paid(30, 60, { status: "refunded", statusChangedAt: at(45) }),
      paid(60, 90),
      paid(50, 80, { status: "dispute_lost", statusChangedAt: at(55) }),
    ];
    for (const day of [1, 31, 46, 56, 61, 89, 91, 120]) {
      const expected = decideAccess(ledger, renewing, at(day));
      for (const p of permutations(ledger)) expect(decideAccess(p, renewing, at(day))).toEqual(expected);
      expect(decideAccess([...ledger, ...ledger], renewing, at(day))).toEqual(expected);
    }
  });
  it("desired is 'in' exactly while now is before removeAt", () => {
    for (let day = 0; day < 100; day++) {
      for (const flags of [renewing, ending]) {
        const d = decideAccess([paid(0, 30), paid(30, 60)], flags, at(day));
        expect(d.desired === "in").toBe(d.removeAt !== null && at(day) < d.removeAt);
      }
    }
  });
});

function permutations<T>(xs: T[]): T[][] {
  if (xs.length <= 1) return [xs];
  return xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p]));
}
