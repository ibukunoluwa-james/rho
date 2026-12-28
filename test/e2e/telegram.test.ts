import { DAY, HOUR } from "@rho/core";
import { schema as s } from "@rho/db";
import * as engine from "@rho/engine";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { membership, type Stack, startStack, until } from "./stack.ts";

let st: Stack;
beforeAll(async () => {
  st = await startStack();
  await st.startWorker();
});
afterAll(() => st.close());

const plainText = (t: string) => t.replaceAll("&amp;", "&").replaceAll("&quot;", '"');

it("sets up a bot, sells a renewing plan for Stars, lets the member in, renews, and removes them", async () => {
  const { ctx, telegram } = st;
  const sim = telegram.controls;
  const creator = await engine.findOrCreateCreator(ctx, "creator@example.test", "Creator");
  const c = await engine.createCommunity(ctx, creator.id, {
    name: "Night Runners",
    platform: "telegram",
    supportContact: "@creator",
  });
  const owner = sim.createUser({ firstName: "Olu" });
  const code = await engine.issueToken(ctx, "telegram_link", creator.id, {}, 30);
  sim.sendMessage({ userId: owner.id, bot: "RhoDemoBot", text: `/start ${code}` });
  await until(
    "the creator is linked",
    async () =>
      (await ctx.db.select().from(s.creators).where(eq(s.creators.id, creator.id)))[0]?.telegramUserId ===
      String(owner.id),
  );

  const bot = sim.createManagedBot({
    userId: owner.id,
    name: "Night Runners",
    username: "night_runners_bot",
  });
  await until("the bot is ready", async () => (await ctx.db.select().from(s.bots))[0]?.readyAt != null);
  const group = sim.createGroup({ userId: owner.id, title: "Night Runners", type: "supergroup" });
  sim.addBotAsAdmin({ chatId: group.id, bot: bot.id, userId: owner.id });
  const community = async () =>
    (await ctx.db.select().from(s.communities).where(eq(s.communities.id, c.id)))[0];
  await until("the group is connected with a join link", async () => {
    const row = await community();
    return row?.externalId === String(group.id) && Boolean(row.inviteLink);
  });
  await engine.savePlan(ctx, creator.id, c.id, {
    name: "Monthly",
    kind: "renewing",
    periodUnit: "month",
    periodCount: 1,
    amountMinor: 500,
    currency: "XTR",
  });
  await engine.savePlan(ctx, creator.id, c.id, {
    name: "Pass",
    kind: "fixed",
    periodUnit: "day",
    periodCount: 90,
    amountMinor: 1200,
    currency: "XTR",
  });
  expect(await engine.goLive(ctx, creator.id, c.id)).toEqual({ ok: true, problems: [] });

  const join = async (firstName: string, planLabel: string) => {
    const user = sim.createUser({ firstName });
    const log = () => sim.chatLog({ userId: user.id, bot: bot.id });
    const buttons = () =>
      log()
        .flatMap((m) => m.inline ?? [])
        .flat();
    const last = () => log().at(-1);
    const waitFor = (label: string) =>
      until(
        () => `a "${label}" button for ${firstName}. The chat: ${JSON.stringify(log().slice(-4))}`,
        () => buttons().some((b) => b.text.includes(label)),
      );
    sim.sendMessage({ userId: user.id, bot: bot.id, text: `/start ${c.slug}` });
    await waitFor("I agree");
    sim.tapButton({ userId: user.id, bot: bot.id, button: "I agree" });
    await until(
      () => `the email question. The chat: ${JSON.stringify(log().slice(-4))}`,
      () => /email/i.test(last()?.html ?? ""),
    );
    sim.sendMessage({ userId: user.id, bot: bot.id, text: `${firstName.toLowerCase()}@example.test` });
    await until(
      () => `the country question. The chat: ${JSON.stringify(log().slice(-4))}`,
      () => /country/i.test(last()?.html ?? ""),
    );
    sim.sendMessage({ userId: user.id, bot: bot.id, text: "Brazil" });
    await waitFor(planLabel);
    sim.tapButton({
      userId: user.id,
      bot: bot.id,
      button: buttons().find((b) => b.text.includes(planLabel))?.text ?? "",
    });
    await waitFor("Pay ");
    const link = plainText(buttons().find((b) => b.text.startsWith("Pay "))?.url ?? "");
    expect(await sim.payInvoice({ userId: user.id, link })).toMatchObject({ status: "paid" });
    await waitFor("Join the group");
    const joinLink = plainText(buttons().find((b) => b.text === "Join the group")?.url ?? "");
    const [m] = await ctx.db
      .select({ id: s.memberships.id })
      .from(s.memberships)
      .innerJoin(s.identities, eq(s.identities.id, s.memberships.identityId))
      .where(eq(s.identities.externalUserId, String(user.id)));
    return { user, joinLink, membershipId: m?.id ?? "" };
  };
  const chat = () => {
    const found = st.telegram.state.chats.get(group.id);
    if (!found) throw new Error("No group");
    return found;
  };
  const inside = (userId: number) => st.telegram.state.isInside(chat(), userId);

  const ada = await join("Ada", "Monthly");
  // A friend taps the same link without paying.
  const friend = sim.createUser({ firstName: "Friend" });
  sim.tapJoinLink({ userId: friend.id, link: ada.joinLink });
  sim.tapJoinLink({ userId: ada.user.id, link: ada.joinLink });
  await until("Ada is in the group", () => inside(ada.user.id));
  expect(inside(friend.id)).toBe(false);
  await until("we know that she is in", async () => (await membership(st, ada.membershipId)).actual === "in");
  expect(await membership(st, ada.membershipId)).toMatchObject({ autoRenew: true, planKind: "renewing" });
  const [member] = await ctx.db.select().from(s.members);
  expect(member).toMatchObject({ name: "Ada", email: "ada@example.test", country: "BR" });

  // Telegram charges the renewal by itself.
  const firstEnd = (await membership(st, ada.membershipId)).paidThrough ?? new Date(0);
  await st.advance(30 * DAY + HOUR);
  await until(
    "the renewal is in",
    async () => ((await membership(st, ada.membershipId)).paidThrough ?? new Date(0)) > firstEnd,
  );
  expect(inside(ada.user.id)).toBe(true);

  // Bo buys a pass, cancels nothing, and it simply ends.
  const bo = await join("Bo", "Pass");
  sim.tapJoinLink({ userId: bo.user.id, link: bo.joinLink });
  await until("Bo is in the group", () => inside(bo.user.id));

  sim.setFailRenewals({ userId: ada.user.id, fail: true });
  await st.advance(30 * DAY + HOUR);
  expect(inside(ada.user.id)).toBe(true);
  await st.advance(25 * HOUR);
  await until("Ada is out", () => !inside(ada.user.id));
  expect(inside(bo.user.id)).toBe(true);
  // The old link does not work without paying again.
  sim.tapJoinLink({ userId: ada.user.id, link: ada.joinLink });
  await sim.settled();
  expect(inside(ada.user.id)).toBe(false);
  await st.advance(60 * DAY);
  await until("Bo is out", () => !inside(bo.user.id));
}, 90_000);
