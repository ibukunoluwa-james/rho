import { DAY, HOUR } from "@rho/core";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type DiscordCommunity,
  discordCommunity,
  discordVisitor,
  isInGuild,
  membership,
  type Stack,
  startStack,
  until,
} from "./stack.ts";

let st: Stack;
let c: DiscordCommunity;
beforeAll(async () => {
  st = await startStack();
  c = await discordCommunity(st);
  await st.startWorker();
});
afterAll(() => st.close());

it("takes a member from payment to the server in seconds, renews them, and removes them when a renewal fails", async () => {
  const ada = await discordVisitor(st, c, "ada");
  expect(isInGuild(st, c, ada.userId)).toBe(false);
  const paidAt = Date.now();
  await st.stripe.completeCheckout(ada.url);
  await until("Ada is in the server", () => isInGuild(st, c, ada.userId));
  expect(Date.now() - paidAt).toBeLessThan(10_000);

  // Two months of renewals, charged by Stripe itself.
  for (let i = 0; i < 2; i++) {
    await st.advance(31 * DAY);
    await until(
      `renewal ${i + 1}`,
      async () => ((await membership(st, ada.membershipId)).paidThrough ?? new Date(0)) > st.now(),
    );
  }
  expect(isInGuild(st, c, ada.userId)).toBe(true);

  const m = await membership(st, ada.membershipId);
  st.stripe.setCard(m.customerId ?? "", "fails");
  const end = m.paidThrough?.getTime() ?? 0;
  await st.advance(end - st.now().getTime() + 2 * HOUR);
  await until(
    "the failed renewal is known",
    async () => (await membership(st, ada.membershipId)).lastRenewalError !== null,
  );
  expect(isInGuild(st, c, ada.userId)).toBe(true);
  await st.advance(23 * HOUR);
  await until("Ada is out", () => !isInGuild(st, c, ada.userId));
  await until(
    "Stripe stopped charging",
    async () => (await membership(st, ada.membershipId)).billingEndedAt !== null,
  );
  const store = Object.values(st.stripe.state.stores).find((x) => x.subscriptions.length > 0);
  expect(store?.subscriptions.map((x) => x.status)).toEqual(["canceled"]);
  expect(store?.invoices.filter((i) => i.status === "open")).toEqual([]);
});

it("handles a lost message, a refund, a dispute and a cancelled plan", async () => {
  const [bo, cy, di] = [
    await discordVisitor(st, c, "bo"),
    await discordVisitor(st, c, "cy"),
    await discordVisitor(st, c, "di", c.passId),
  ];
  st.stripe.dropWebhooks(20);
  await st.stripe.completeCheckout(bo.url);
  st.stripe.dropWebhooks(0);
  await st.stripe.completeCheckout(cy.url);
  await st.stripe.completeCheckout(di.url);
  await until("Cy and Di are in", () => isInGuild(st, c, cy.userId) && isInGuild(st, c, di.userId));
  expect(isInGuild(st, c, bo.userId)).toBe(false);
  await st.advance(HOUR);
  await until("the hourly look finds Bo's payment", () => isInGuild(st, c, bo.userId));

  const paymentOf = async (id: string) => {
    const { schema: s } = await import("@rho/db");
    const { eq } = await import("drizzle-orm");
    const [p] = await st.ctx.db.select().from(s.payments).where(eq(s.payments.membershipId, id));
    return p?.providerPaymentId ?? "";
  };
  await st.stripe.refund(await paymentOf(bo.membershipId));
  await until("Bo is out after the refund", () => !isInGuild(st, c, bo.userId));
  const dispute = await st.stripe.openDispute(await paymentOf(di.membershipId));
  await until("Di is out during the dispute", () => !isInGuild(st, c, di.userId));
  await st.stripe.closeDispute(dispute.id, "won");
  await until("Di is back after winning", () => isInGuild(st, c, di.userId));

  const m = await membership(st, cy.membershipId);
  await st.stripe.cancel(m.subscriptionId ?? "", { atPeriodEnd: true });
  await until("renewal is off", async () => !(await membership(st, cy.membershipId)).autoRenew);
  await st.advance((m.paidThrough?.getTime() ?? 0) - st.now().getTime() - HOUR);
  expect(isInGuild(st, c, cy.userId)).toBe(true);
  await st.advance(HOUR + 60_000);
  await until("Cy is out when the paid time ends", () => !isInGuild(st, c, cy.userId));
});
