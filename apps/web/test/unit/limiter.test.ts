import { expect, test } from "vitest";
import { clientIp, Limiter } from "../../lib/limiter.ts";

test("allows a number of tries, then waits for the window to pass", () => {
  const limiter = new Limiter();
  expect([1, 2, 3].map(() => limiter.take("a", 2, 1000, 0))).toEqual([true, true, false]);
  expect(limiter.take("b", 2, 1000, 0)).toBe(true);
  expect(limiter.take("a", 2, 1000, 999)).toBe(false);
  expect(limiter.take("a", 2, 1000, 1001)).toBe(true);
});

test("does not grow without end", () => {
  const limiter = new Limiter(3);
  for (let i = 0; i < 10; i++) limiter.take(`k${i}`, 1, 1000, 0);
  // The newest is still remembered.
  expect(limiter.take("k9", 1, 1000, 1)).toBe(false);
});

test("only believes the address our own proxy added", () => {
  // The first entry is whatever the visitor sent.
  expect(clientIp(new Headers({ "x-forwarded-for": "1.1.1.1, 9.9.9.9" }))).toBe("9.9.9.9");
  expect(
    clientIp(
      new Headers({ "cf-connecting-ip": "2.2.2.2", "x-forwarded-for": "9.9.9.9" }),
      "cf-connecting-ip",
    ),
  ).toBe("2.2.2.2");
  expect(clientIp(new Headers())).toBe("unknown");
  expect(clientIp(new Headers({ "x-forwarded-for": "x".repeat(500) })).length).toBeLessThanOrEqual(64);
});
