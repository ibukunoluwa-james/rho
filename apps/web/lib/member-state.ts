import type { Platform } from "@rho/core";
import { leftByThemselves } from "@rho/engine";

export type MemberState =
  | "none"
  | "checking"
  | "adding"
  | "tap_to_join"
  | "waiting_for_organiser"
  | "left"
  | "problem"
  | "inside"
  | "ended"
  | "blocked"
  | "paused";
/** What the member can do about a problem themselves. */
export type MemberFix = "sign_in" | "leave_server" | "contact";

export interface MembershipFacts {
  desired: "in" | "out";
  desiredReason: string;
  actual: "in" | "out" | "unknown";
  banned: boolean;
  waitingFor: "member" | "creator" | null;
  accessErrorCode: string | null;
  accessError: string | null;
  accessAttempts: number;
  joinedAt: Date | null;
  removedAt: Date | null;
  accessGrantedAt: Date | null;
}

export interface StateOptions {
  communityStatus: "setup" | "active" | "paused" | "archived";
  /** The visitor just came back from the payment page. */
  justPaid: boolean;
}

export function memberState(m: MembershipFacts | null, o: StateOptions): MemberState {
  if (m?.banned) return "blocked";
  if (!m || m.desired === "out") {
    // The payment provider's message usually arrives a few seconds after the person does.
    if (o.justPaid) return "checking";
    return !m || m.desiredReason === "never_paid" ? "none" : "ended";
  }
  if (m.actual === "in") return "inside";
  if (o.communityStatus === "paused") return "paused";
  // No code and no attempts yet: somebody just asked for another try, and it is running.
  if (m.accessError && (m.accessErrorCode || m.accessAttempts > 0)) return "problem";
  if (m.waitingFor === "creator") return "waiting_for_organiser";
  // Somebody who was inside and is waited for went away on their own. Nobody pulls them back.
  if (m.waitingFor === "member") return leftByThemselves(m) ? "left" : "tap_to_join";
  return "adding";
}

/** States that change on their own, so the page keeps looking. */
export const isMoving = (state: MemberState): boolean =>
  state === "checking" ||
  state === "adding" ||
  state === "tap_to_join" ||
  state === "waiting_for_organiser" ||
  state === "problem";

export function fixFor(code: string | null, platform: Platform): MemberFix {
  if (platform !== "discord") return "contact";
  if (code === "needs_sign_in") return "sign_in";
  return code === "server_limit" ? "leave_server" : "contact";
}
