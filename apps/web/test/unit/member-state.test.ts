import { expect, test } from "vitest";
import { fixFor, isMoving, type MembershipFacts, memberState } from "../../lib/member-state.ts";

const base: MembershipFacts = {
  desired: "in",
  desiredReason: "paid",
  actual: "out",
  banned: false,
  waitingFor: null,
  accessErrorCode: null,
  accessError: null,
  accessAttempts: 0,
  joinedAt: null,
  removedAt: null,
  accessGrantedAt: null,
};
const open = { communityStatus: "active", justPaid: false } as const;
const state = (change: Partial<MembershipFacts>, o: Parameters<typeof memberState>[1] = open) =>
  memberState({ ...base, ...change }, o);

test("from paying to being inside", () => {
  expect(memberState(null, open)).toBe("none");
  expect(memberState(null, { ...open, justPaid: true })).toBe("checking");
  expect(state({})).toBe("adding");
  expect(state({ waitingFor: "member" })).toBe("tap_to_join");
  expect(state({ waitingFor: "creator" })).toBe("waiting_for_organiser");
  expect(state({ actual: "in", joinedAt: new Date() })).toBe("inside");
});

test("somebody who was inside and went away has left", () => {
  expect(state({ waitingFor: "member", joinedAt: new Date() })).toBe("left");
  // Removed, paid again, and now the join button waits for them.
  const [first, then] = [new Date(1_000), new Date(2_000)];
  const again = { waitingFor: "member", joinedAt: first, removedAt: first } as const;
  expect(state({ ...again, accessGrantedAt: then })).toBe("tap_to_join");
  expect(state({ ...again, removedAt: then, accessGrantedAt: first })).toBe("left");
  expect(isMoving("left")).toBe(false);
});

test("the end of access", () => {
  expect(state({ desired: "out", desiredReason: "ended" })).toBe("ended");
  // Buying again: the old membership is still "ended" until the payment is confirmed.
  expect(state({ desired: "out", desiredReason: "ended" }, { ...open, justPaid: true })).toBe("checking");
  expect(state({ desired: "out", desiredReason: "never_paid" })).toBe("none");
  expect(state({ banned: true })).toBe("blocked");
});

test("a paused community lets nobody in, but the people inside stay inside", () => {
  expect(state({}, { communityStatus: "paused", justPaid: false })).toBe("paused");
  expect(state({ actual: "in" }, { communityStatus: "paused", justPaid: false })).toBe("inside");
});

test("each problem has the fix that solves it", () => {
  const error = { accessError: "Discord says you are in too many servers." };
  expect(state({ ...error, accessErrorCode: "server_limit", accessAttempts: 1 })).toBe("problem");
  expect(state({ ...error, accessAttempts: 2 })).toBe("problem");
  // They pressed "try again", and the answer is not there yet.
  expect(state(error)).toBe("adding");
  expect(fixFor("needs_sign_in", "discord")).toBe("sign_in");
  expect(fixFor("server_limit", "discord")).toBe("leave_server");
  expect(fixFor("missing_permission", "discord")).toBe("contact");
  expect(fixFor(null, "discord")).toBe("contact");
  expect(fixFor("needs_sign_in", "whatsapp")).toBe("contact");
});
