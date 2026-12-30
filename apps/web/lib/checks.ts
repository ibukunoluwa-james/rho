import type { CommunityRow, GapRunRow } from "@rho/engine";

type Stranger = GapRunRow["toRemove"][number];

/** Only the newest finished check counts, because older ones describe a community of the past. */
function newest(runs: readonly GapRunRow[]): GapRunRow | undefined {
  return runs.find((r) => r.status !== "running" && r.status !== "failed");
}

/** How many people are inside without paid time, whatever the creator decided about them. */
export function strangersInside(runs: readonly GapRunRow[]): number {
  const run = newest(runs);
  if (!run) return 0;
  // After a decision the list holds only those who go. The ones nobody decided about are still in.
  return run.status === "approved" || run.status === "applied" ? run.leftInside.length : run.toRemove.length;
}

/** Telegram counts people the bot has never seen. Nobody can say who they are, or whether they paid. */
export function unknownInside(runs: readonly GapRunRow[]): number {
  return newest(runs)?.unknownCount ?? 0;
}

/** The list the creator can still act on, also after they left everybody inside for now. */
export function openCheck(runs: readonly GapRunRow[]): GapRunRow | null {
  const run = newest(runs);
  const open =
    run?.status === "needs_approval" || run?.status === "report_only" || run?.status === "dismissed";
  return open && run.toRemove.length > 0 ? run : null;
}

/** The people on that list who are new to the creator. These ask for attention, the others do not. */
export function newStrangers(runs: readonly GapRunRow[]): Stranger[] {
  const run = openCheck(runs);
  const seen = new Set(run?.leftInside);
  return run?.toRemove.filter((p) => !seen.has(p.externalUserId)) ?? [];
}

/** While people on the creator's list claim their places, no check removes anybody. */
export function claimingUntil(
  c: Pick<CommunityRow, "claimStartedAt" | "claimEndsAt">,
  now: Date,
): Date | null {
  return c.claimStartedAt && c.claimEndsAt && c.claimEndsAt > now ? c.claimEndsAt : null;
}

export const people = (n: number): string => (n === 1 ? "1 person" : `${n} people`);
