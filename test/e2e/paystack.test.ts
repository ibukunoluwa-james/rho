import { DAY, HOUR } from "@rho/core";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type DiscordCommunity,
  discordCommunity,
  discordVisitor,
  membership,
  type Stack,
  startStack,
  until,
} from "./stack.ts";

let st: Stack;
let c: DiscordCommunity;
beforeAll(async () => {
  st = await startStack();
  c = await discordCommunity(st, { provider: "paystack", removalStyle: "role" });
  await st.startWorker();
});
afterAll(() => st.close());

const hasRole = (userId: string) =>
  st.discord.controls
    .listMembers(c.guildId)
    .find((m) => m.userId === userId)
    ?.roles.some((r) => r.name === "Paid member") ?? false;
const inServer = (userId: string) =>
  st.discord.controls.listMembers(c.guildId).some((m) => m.userId === userId);

it("charges the saved card itself, retries a failed one, and only takes the role away at the end", async () => {
  const ada = await discordVisitor(st, c, "ada");
  const bo = await discordVisitor(st, c, "bo");
  await st.paystack.completeCheckout(ada.url);
  await st.paystack.completeCheckout(bo.url);
  await until("both have the paid role", () => hasRole(ada.userId) && hasRole(bo.userId));

  st.paystack.setCard("bo@example.test", "fails");
  const end = (await membership(st, ada.membershipId)).paidThrough ?? new Date(0);
  await st.advance(end.getTime() - st.now().getTime() + 5 * 60_000);
  let row = await membership(st, ada.membershipId);
  await until(
    () => `Ada is renewed. Now ${st.now().toISOString()}, sthey are ${JSON.stringify(row)}`,
    async () => {
      row = await membership(st, ada.membershipId);
      return (row.paidThrough ?? end) > end;
    },
  );
  await until(
    () => `Bo's failure is known. Now ${st.now().toISOString()}, they are ${JSON.stringify(row)}`,
    async () => {
      row = await membership(st, bo.membershipId);
      return row.chargeAttempts >= 1;
    },
  );
  expect(hasRole(bo.userId)).toBe(true);
  await st.advance(5 * HOUR);
  await until("the second try", async () => (await membership(st, bo.membershipId)).chargeAttempts >= 2);
  await st.advance(20 * HOUR);
  await until("Bo lost the role", () => !hasRole(bo.userId));
  expect(inServer(bo.userId)).toBe(true);
  expect(hasRole(ada.userId)).toBe(true);
  // One charge for Ada's renewal, not more.
  const mine = st.paystack.state.accounts
    .flatMap((a) => a.transactions)
    .filter((t) => t.customer.email === "ada@example.test" && t.status === "success");
  expect(mine).toHaveLength(2);
  await st.advance(DAY);
  expect(hasRole(ada.userId)).toBe(true);
});
