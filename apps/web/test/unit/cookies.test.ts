import { expect, test } from "vitest";
import { cookieName, cookieOptions, isSecureSite } from "../../lib/cookies.ts";

test("cookies on a public site can only be set by that site over https", () => {
  expect(isSecureSite("https://rho.example")).toBe(true);
  expect(cookieName("member", true)).toMatch(/^__Host-/);
  // __Host- needs exactly these: secure, path "/" and no domain.
  expect(cookieOptions(true, 30)).toEqual({
    httpOnly: true,
    sameSite: "lax",
    secure: true,
    path: "/",
    maxAge: 30 * 86_400,
  });
});

test("on this computer the same cookies work without https", () => {
  expect(isSecureSite("http://localhost:3000")).toBe(false);
  expect(cookieName("member", false)).not.toContain("__Host-");
  expect(cookieOptions(false, 1).secure).toBe(false);
});

test("creators, members and browsers never share a cookie", () => {
  expect(new Set((["creator", "member", "browser"] as const).map((k) => cookieName(k, true))).size).toBe(3);
});
