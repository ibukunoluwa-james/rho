import { expect, test } from "vitest";
import { contentSecurityPolicy } from "../../lib/csp.ts";

test("the public site runs only its own scripts and is never framed", () => {
  const policy = contentSecurityPolicy("abc", { NODE_ENV: "production", APP_URL: "https://rho.example" });
  expect(policy).toContain("script-src 'self' 'nonce-abc' 'strict-dynamic';");
  expect(policy).toContain("frame-ancestors 'none'");
  expect(policy).toContain("upgrade-insecure-requests");
  expect(policy).not.toMatch(/unsafe|localhost/);
});

test("the demo may also send forms to the local stand-ins", () => {
  const policy = contentSecurityPolicy("abc", {
    NODE_ENV: "production",
    DEMO_MODE: "true",
    APP_URL: "http://localhost:3000",
  });
  expect(policy).toContain("http://localhost:*");
  expect(policy).not.toContain("unsafe");
});
