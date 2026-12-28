import { expect, test } from "vitest";
import { safePath } from "../../lib/safe-path.ts";

test("keeps paths on our own site", () => {
  expect(safePath("/dashboard/c/1?tab=x", "/me")).toBe("/dashboard/c/1?tab=x");
  expect(safePath("/join/my-club", "/me")).toBe("/join/my-club");
});

test.each([
  "https://evil.example",
  "//evil.example",
  "/\\evil.example",
  "\\\\evil.example",
  "/\t/evil.example",
  "/..//evil.example",
  "javascript:alert(1)",
  "/api/auth/discord/start?flow=me",
  "/x/../api/health",
  "",
  undefined,
  null,
])("refuses %j", (value) => {
  expect(safePath(value, "/me")).toBe("/me");
});
