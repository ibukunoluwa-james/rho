import { expect, test } from "vitest";
import { first, id, isId, pageNumber, readCheckoutForm, readEndDate, readPlanForm } from "../../lib/input.ts";

const ID = "3f0c5a52-6d0e-4a7e-9c56-0d6d1f6f9b11";
const form = (values: Record<string, string>): FormData => {
  const f = new FormData();
  for (const [k, v] of Object.entries(values)) f.set(k, v);
  return f;
};
const checkout = { plan: ID, name: "  Ada Obi ", email: " Ada@Example.com ", country: "NG", agreed: "on" };

test("tidies the checkout form", () => {
  expect(readCheckoutForm(form(checkout))).toEqual({
    planId: ID,
    name: "Ada Obi",
    email: "ada@example.com",
    country: "NG",
    agreed: true,
  });
});

test.each([
  [{ plan: "1" }],
  [{ name: " " }],
  [{ name: "x".repeat(81) }],
  [{ email: "ada" }],
  [{ country: "XX" }],
  [{ agreed: "" }],
])("refuses a checkout with %j", (change) => {
  expect(() => readCheckoutForm(form({ ...checkout, ...change }))).toThrow();
});

test("ids must be ids", () => {
  expect(id(form({ member: ID }), "member")).toBe(ID);
  expect(() => id(form({ member: "' or 1=1" }), "member")).toThrow();
  expect(isId("nope")).toBe(false);
});

test("reads prices exactly, also in currencies without cents", () => {
  const plan = { name: "Monthly", kind: "renewing", period: "1-month" };
  expect(readPlanForm(form({ ...plan, price: "19.99", currency: "USD" }), false)).toMatchObject({
    amountMinor: 1999,
    currency: "USD",
    periodUnit: "month",
    periodCount: 1,
  });
  expect(readPlanForm(form({ ...plan, price: "500", currency: "JPY" }), false)).toMatchObject({
    amountMinor: 500,
  });
  expect(() => readPlanForm(form({ ...plan, price: "-5", currency: "USD" }), false)).toThrow();
  expect(() => readPlanForm(form({ ...plan, price: "free", currency: "USD" }), false)).toThrow();
});

test("Telegram plans are in Stars and renew every 30 days", () => {
  expect(
    readPlanForm(
      form({ name: "Monthly", kind: "renewing", period: "1-year", price: "250", currency: "USD" }),
      true,
    ),
  ).toMatchObject({ amountMinor: 250, currency: "XTR", periodUnit: "day", periodCount: 30 });
});

test("an end date lasts until the end of that day", () => {
  const now = new Date("2026-03-10T12:00:00Z");
  expect(readEndDate("2026-03-10", now)?.toISOString()).toBe("2026-03-10T23:59:59.000Z");
  expect(readEndDate("", now)).toBeNull();
  expect(() => readEndDate("2026-03-09", now)).toThrow();
  expect(() => readEndDate("2026-02-31", now)).toThrow();
});

test("strange page numbers mean the first page", () => {
  expect(["3", "0", "-1", "x", undefined].map((v) => pageNumber(v))).toEqual([3, 1, 1, 1, 1]);
  expect(first(["a", "b"])).toBe("a");
});
