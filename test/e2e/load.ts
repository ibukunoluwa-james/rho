import { DAY } from "@rho/core";
import { schema as s } from "@rho/db";
import { eq, ne } from "drizzle-orm";
import { type DiscordCommunity, type Stack, until } from "./stack.ts";

/** Many memberships that end in the same minute, against a Discord that limits how fast we may call. */
export async function removeManyAtOnce(
  st: Stack,
  c: DiscordCommunity,
  size: number,
  log: (line: string) => void = () => {},
): Promise<{ seconds: number; failed: number }> {
  const { db } = st.ctx;
  const { controls } = st.discord;
  const [community] = await db.select().from(s.communities).where(eq(s.communities.id, c.communityId));
  const now = st.now();
  const end = new Date(now.getTime() + DAY);
  const staying = 200;
  const people = Array.from({ length: size + staying }, (_, i) => ({
    i,
    user: controls.createUser({ username: `m${i}` }),
  }));
  for (const p of people) controls.addMember(c.guildId, p.user.id);
  for (let from = 0; from < people.length; from += 500) {
    const part = people.slice(from, from + 500);
    const members = await db
      .insert(s.members)
      .values(part.map((p) => ({ name: `m${p.i}` })))
      .returning({ id: s.members.id });
    const identities = await db
      .insert(s.identities)
      .values(
        part.map((p, k) => ({
          memberId: members[k]?.id ?? "",
          platform: "discord" as const,
          externalUserId: p.user.id,
        })),
      )
      .returning({ id: s.identities.id });
    const rows = await db
      .insert(s.memberships)
      .values(
        part.map((p, k) => {
          const until = p.i < size ? end : new Date(end.getTime() + 30 * DAY);
          return {
            communityId: c.communityId,
            memberId: members[k]?.id ?? "",
            identityId: identities[k]?.id ?? "",
            planId: c.passId,
            paymentAccountId: community?.paymentAccountId,
            planKind: "fixed" as const,
            paidThrough: until,
            removeAt: until,
            desired: "in" as const,
            desiredReason: "paid",
            actual: "in" as const,
            joinedAt: now,
            accessGrantedAt: now,
          };
        }),
      )
      .returning({ id: s.memberships.id, end: s.memberships.removeAt });
    await db.insert(s.payments).values(
      rows.map((r) => ({
        membershipId: r.id,
        communityId: c.communityId,
        planId: c.passId,
        provider: "stripe" as const,
        accountKey: community?.paymentAccountId ?? "",
        providerPaymentId: `pi_${r.id}`,
        kind: "fixed" as const,
        amountMinor: 1,
        currency: "USD",
        periodStart: now,
        periodEnd: r.end ?? end,
        occurredAt: now,
      })),
    );
  }

  // Discord allows a whole bot 50 calls a second and publishes no lower limits. This is stricter on purpose.
  controls.setRateLimit({ limit: 20, windowSeconds: 1 });
  await st.advance(DAY);
  const started = Date.now();
  await st.startWorker();
  const left = () => controls.listMembers(c.guildId).length - staying - 2;
  const progress = setInterval(
    () => log(`${Math.round((Date.now() - started) / 1000)}s: ${left()} left`),
    5_000,
  );
  await until("everybody whose time ended is out", () => left() <= 0, 540).finally(() =>
    clearInterval(progress),
  );
  const seconds = (Date.now() - started) / 1000;
  // The slowest part is the end: people Discord told us to wait for are asked about once more.
  let rest: { id: string; desired: string; actual: string; tries: number }[] = [];
  await until(
    () => `the records agree. Still wrong: ${rest.length}, such as ${JSON.stringify(rest.slice(0, 3))}`,
    async () => {
      rest = await db
        .select({
          id: s.memberships.id,
          desired: s.memberships.desired,
          actual: s.memberships.actual,
          tries: s.memberships.accessAttempts,
        })
        .from(s.memberships)
        .where(ne(s.memberships.actual, s.memberships.desired));
      return rest.length === 0;
    },
    60,
  );
  log(
    `The records agreed ${Math.round((Date.now() - started) / 1000 - seconds)}s after the last person was out`,
  );
  const inside = new Set(controls.listMembers(c.guildId).map((m) => m.userId));
  const wronglyOut = people.filter((p) => p.i >= size && !inside.has(p.user.id)).length;
  if (wronglyOut > 0) throw new Error(`${wronglyOut} people with paid time were removed.`);
  const failed = await db.select().from(s.notifications).where(eq(s.notifications.kind, "access_failed"));
  return { seconds, failed: failed.length };
}
