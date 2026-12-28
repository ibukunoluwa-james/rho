import { expect, it } from "vitest";
import { hashSecret, newSecret, safeEqual, Vault } from "../src/crypto.ts";

const key = (n: number) => Buffer.alloc(32, n).toString("base64");

it("encrypts, and refuses changed text, another context and an unknown key", () => {
  const v = new Vault(key(1));
  const a = v.encrypt("secret", "one");
  expect(a).not.toContain("secret");
  expect(v.encrypt("secret", "one")).not.toBe(a);
  expect(v.decrypt(a, "one")).toBe("secret");
  expect(() => v.decrypt(a, "two")).toThrow();
  expect(() => v.decrypt(`${a.slice(0, -2)}xx`, "one")).toThrow();
  expect(() => new Vault(key(2)).decrypt(a, "one")).toThrow();
});

it("still reads old values after a new key was added in front", () => {
  const old = new Vault(key(1)).encrypt("secret", "x");
  const both = new Vault(`${key(2)},${key(1)}`);
  expect(both.decrypt(old, "x")).toBe("secret");
  expect(new Vault(key(2)).decrypt(both.encrypt("new", "x"), "x")).toBe("new");
});

it("rejects keys of the wrong size", () => {
  expect(() => new Vault("c2hvcnQ=")).toThrow(/32 bytes/);
});

it("makes unguessable secrets and compares them safely", () => {
  expect(newSecret()).not.toBe(newSecret());
  expect(newSecret().length).toBeGreaterThanOrEqual(32);
  expect(hashSecret("a")).toHaveLength(64);
  expect(safeEqual("abc", "abc")).toBe(true);
  expect(safeEqual("abc", "abcd")).toBe(false);
});
