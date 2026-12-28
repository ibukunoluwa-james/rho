import { expect, test } from "vitest";
import { isSameSitePost } from "../../lib/same-site.ts";

const APP = "https://rho.example";

test("accepts forms from our own pages", () => {
  // Pages with "no-referrer" send "null" as origin, so the newer header decides.
  expect(isSameSitePost(new Headers({ "sec-fetch-site": "same-origin", origin: "null" }), APP)).toBe(true);
  expect(isSameSitePost(new Headers({ origin: APP }), APP)).toBe(true);
});

test("refuses everything else", () => {
  expect(isSameSitePost(new Headers({ "sec-fetch-site": "cross-site", origin: APP }), APP)).toBe(false);
  expect(isSameSitePost(new Headers({ "sec-fetch-site": "same-site" }), APP)).toBe(false);
  expect(isSameSitePost(new Headers({ origin: "https://evil.example" }), APP)).toBe(false);
  expect(isSameSitePost(new Headers(), APP)).toBe(false);
});
