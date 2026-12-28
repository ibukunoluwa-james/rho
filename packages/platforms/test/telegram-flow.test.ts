import type { Update } from "grammy/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanEmail, cleanName, handleMemberUpdate } from "../src/telegram/flow.ts";
import { TelegramWorld } from "./telegram-harness.ts";

let world: TelegramWorld;
beforeEach(async () => {
  world = await new TelegramWorld().start();
});
afterEach(() => world.stop());

const newMember = (firstName = "Bola") => world.sim.controls.createUser({ firstName });

describe("joining", () => {
  it("goes from /start to being in the group", async () => {
    const { bot, group, backend } = await world.readyGroup();
    const bola = newMember();

    await world.say(bola.id, bot.id, "/start ada-club");
    expect(world.said(bola.id, bot.id)[0]).toContain("<b>Ada &amp; &lt;Friends&gt;</b>");
    expect(world.said(bola.id, bot.id).join()).toContain("Be kind &amp; don't share &lt;links&gt;.");
    expect(world.said(bola.id, bot.id).at(-1)).toBe("Do you agree to these terms?");

    await world.tap(bola.id, bot.id, "I agree");
    expect(world.said(bola.id, bot.id).at(-1)).toBe("What is your name?");
    await world.tap(bola.id, bot.id, 'Use "Bola"');
    expect(world.said(bola.id, bot.id).at(-1)).toContain("email address");
    await world.say(bola.id, bot.id, "not an email");
    expect(world.said(bola.id, bot.id).at(-1)).toContain("does not look like an email");
    await world.say(bola.id, bot.id, "Bola@Example.com");
    expect(world.said(bola.id, bot.id).at(-1)).toContain("Which country");
    await world.say(bola.id, bot.id, "Atlantis");
    expect(world.said(bola.id, bot.id).at(-1)).toContain("do not know that country");
    await world.tap(bola.id, bot.id, "Nigeria");
    expect(backend.member(String(bola.id)).profile).toEqual({
      agreedToTerms: true,
      name: "Bola",
      email: "bola@example.com",
      country: "NG",
    });

    expect((await world.pay(bola.id, bot.id)).status).toBe("paid");
    expect(world.said(bola.id, bot.id).at(-1)).toContain("Renews on 2 March 2027.");
    expect(await world.join(bola.id, world.url(bola.id, bot.id, "Join the group"))).toEqual({
      status: "requested",
    });
    expect(world.sim.state.isInside(group, bola.id)).toBe(true);
    expect(backend.presence).toContainEqual(
      expect.objectContaining({ userId: String(bola.id), presence: "in", joinedByThemselves: true }),
    );
  });

  it("skips questions that were answered, and optional ones that were skipped", async () => {
    const { bot } = await world.readyGroup();
    const bola = newMember();
    await world.say(bola.id, bot.id, "/start");
    await world.tap(bola.id, bot.id, "I agree");
    await world.say(bola.id, bot.id, "Bola");
    await world.tap(bola.id, bot.id, "Skip");
    await world.say(bola.id, bot.id, "skip");
    expect(world.said(bola.id, bot.id).at(-1)).toContain("After you pay");

    const before = world.said(bola.id, bot.id).length;
    await world.say(bola.id, bot.id, "/start");
    const again = world.said(bola.id, bot.id).slice(before);
    expect(again).toHaveLength(2);
    expect(again[1]).toContain("After you pay");
  });

  it("lets people choose when there are several plans", async () => {
    const { bot, backend } = await world.readyGroup();
    backend.community.plans.push({
      id: "9d8f9a10-1111-4222-8333-444455556666",
      name: "Quarter",
      description: "Three months",
      kind: "fixed",
      stars: 1200,
      periodText: "90 days",
    });
    const bola = newMember();
    await world.answerQuestions(bola.id, bot.id);
    expect(world.said(bola.id, bot.id).at(-1)).toBe("Choose a plan:");
    await world.tap(bola.id, bot.id, "Quarter: 1,200 Stars for 90 days");
    expect(world.said(bola.id, bot.id).at(-1)).toContain("does not renew");
    expect((await world.pay(bola.id, bot.id)).status).toBe("paid");
    expect(world.said(bola.id, bot.id).at(-1)).toContain("Your access ends on 1 May 2027.");
    expect(backend.member(String(bola.id)).autoRenew).toBe(false);
  });

  it("explains why a renewing plan cannot start yet, and offers the one-time plan", async () => {
    const { bot, backend } = await world.readyGroup();
    const bola = newMember();
    await world.answerQuestions(bola.id, bot.id);
    await world.pay(bola.id, bot.id);
    backend.community.plans.push({
      id: "9d8f9a10-1111-4222-8333-444455556666",
      name: "Quarter",
      description: null,
      kind: "fixed",
      stars: 1200,
      periodText: "90 days",
    });
    backend.startCheckoutReason = "paid_ahead";
    world.sim.state.dialog(bot.id, bola.id).messages.push({
      id: 1,
      date: 1,
      from: "bot",
      senderName: "",
      html: "",
      inline: [[{ text: "Old", callback_data: `p:${backend.community.plans[0]?.id}` }]],
    });
    await world.tap(bola.id, bot.id, "Old");
    expect(world.said(bola.id, bot.id).at(-1)).toContain("until 2 March 2027");
    expect(world.said(bola.id, bot.id).at(-1)).toContain("one-time pass now");
    backend.startCheckoutReason = "try_later";
    await world.tap(bola.id, bot.id, "Quarter: 1,200 Stars for 90 days");
    expect(world.said(bola.id, bot.id).at(-1)).toContain("try again in a few minutes");
  });

  it("confirms a claimed place and refuses a used link", async () => {
    const { bot, group, backend } = await world.readyGroup();
    backend.claims.set("tok_1", null);
    const [bola, chi] = [newMember("Bola"), newMember("Chi")];
    await world.say(bola.id, bot.id, "/start claim_tok_1");
    expect(world.said(bola.id, bot.id).at(-1)).toContain("is confirmed");
    await world.join(bola.id, world.url(bola.id, bot.id, "Join the group"));
    expect(world.sim.state.isInside(group, bola.id)).toBe(true);
    await world.say(chi.id, bot.id, "/start claim_tok_1");
    expect(world.said(chi.id, bot.id).at(-1)).toContain("already used by another");
    await world.say(chi.id, bot.id, "/start claim_nope");
    expect(world.said(chi.id, bot.id).at(-1)).toContain("does not work");
  });
});

describe("paying", () => {
  it("refuses a payment when the price changed or the plan closed", async () => {
    const { bot, backend } = await world.readyGroup();
    const bola = newMember();
    await world.answerQuestions(bola.id, bot.id);
    const [plan] = backend.community.plans;
    if (plan) plan.stars = 600;
    expect(await world.pay(bola.id, bot.id)).toMatchObject({
      status: "refused",
      message: expect.stringContaining("price has changed"),
    });
    backend.community.plans.length = 0;
    expect((await world.pay(bola.id, bot.id)).message).toContain("not on sale");
    expect(backend.member(String(bola.id)).payments.size).toBe(0);
  });

  it("refuses somebody else's invoice", async () => {
    const { bot } = await world.readyGroup();
    const [bola, chi] = [newMember("Bola"), newMember("Chi")];
    await world.answerQuestions(bola.id, bot.id);
    const link = world.url(bola.id, bot.id, "Pay ");
    const result = await world.sim.controls.payInvoice({ userId: chi.id, link });
    expect(result).toMatchObject({ status: "refused", message: expect.stringContaining("someone else") });
  });

  it("refuses, without charging, when our side breaks", async () => {
    const { bot, backend } = await world.readyGroup();
    const bola = newMember();
    await world.answerQuestions(bola.id, bot.id);
    backend.failOnce = "checkPreCheckout";
    expect(await world.pay(bola.id, bot.id)).toMatchObject({
      status: "refused",
      message: expect.stringContaining("have not been charged"),
    });
  });

  it("answers before Telegram's 10 seconds are over when our side is slow", async () => {
    const { bot, backend } = await world.readyGroup();
    const bola = newMember();
    await world.answerQuestions(bola.id, bot.id);
    backend.slowPreCheckout = true;
    expect((await world.pay(bola.id, bot.id)).status).toBe("refused");
  }, 15_000);

  it("does nothing when the payment itself fails", async () => {
    const { bot, backend } = await world.readyGroup();
    const bola = newMember();
    await world.answerQuestions(bola.id, bot.id);
    expect((await world.pay(bola.id, bot.id, "fail")).status).toBe("failed");
    expect(backend.member(String(bola.id)).payments.size).toBe(0);
  });
});

describe("the group", () => {
  it("turns away a forwarded link and says how to pay", async () => {
    const { bot, group } = await world.readyGroup();
    const [bola, stranger] = [newMember("Bola"), newMember("Sam")];
    await world.answerQuestions(bola.id, bot.id);
    await world.pay(bola.id, bot.id);
    await world.join(stranger.id, world.url(bola.id, bot.id, "Join the group"));
    expect(world.sim.state.isInside(group, stranger.id)).toBe(false);
    expect(world.sim.state.chat(group.id).pending.size).toBe(0);
    expect(world.said(stranger.id, bot.id).at(-1)).toContain("no active plan");
    expect(world.url(stranger.id, bot.id, "See plans")).toBe(
      `${world.sim.linkRoot}/ada_club_bot?start=ada-club`,
    );
  });

  it("learns about people from joins, exits, admin changes and messages", async () => {
    const { bot, group, owner, backend } = await world.readyGroup();
    const { controls } = world.sim;
    const [guest, admin] = [newMember("Guest"), newMember("Moderator")];
    controls.addMember({ chatId: group.id, userId: guest.id });
    controls.addMember({ chatId: group.id, userId: admin.id, asAdmin: true });
    await controls.settled();
    const last = (id: number) => backend.presence.filter((p) => p.userId === String(id)).at(-1);
    expect(backend.presence.find((p) => p.userId === String(guest.id))).toMatchObject({
      presence: "in",
      joinedByThemselves: false,
      isProtected: false,
    });
    expect(backend.presence.find((p) => p.userId === String(admin.id))?.isProtected).toBe(true);
    controls.removeMember({ chatId: group.id, userId: guest.id });
    await controls.settled();
    // The "left" line comes from the person who left. It must not count as a sign of being inside.
    expect(last(guest.id)?.presence).toBe("out");

    controls.sendGroupMessage({ userId: owner.id, chatId: group.id, text: "/status hello" });
    await controls.settled();
    expect(last(owner.id)?.presence).toBe("in");
    expect(world.said(owner.id, bot.id).join()).not.toContain("/start to join");
  });

  it("ignores anonymous admins and channels writing in the group", async () => {
    const { group, backend } = await world.readyGroup();
    const count = backend.presence.length;
    const update = {
      update_id: 1,
      message: {
        message_id: 1,
        date: 1,
        chat: { id: group.id, type: "supergroup", title: "Ada VIP" },
        from: { id: 1087968824, is_bot: true, first_name: "Group" },
        sender_chat: { id: group.id, type: "supergroup", title: "Ada VIP" },
        text: "hi",
      },
    } as Update;
    await handleMemberUpdate(update, {
      token: "1:x",
      username: "x",
      telegram: world.telegram,
      backend,
    });
    expect(backend.presence).toHaveLength(count);
  });

  it("leaves requests for a group it does not look after alone", async () => {
    const { bot } = await world.readyGroup();
    const { controls } = world.sim;
    const other = newMember("Other");
    const chat = controls.createGroup({ userId: other.id, title: "Elsewhere" });
    controls.addBotAsAdmin({ chatId: chat.id, bot: bot.id });
    const link = await world.telegram.createJoinRequestLink(
      {
        id: "x",
        platform: "telegram",
        name: "x",
        externalId: String(chat.id),
        removalStyle: "kick",
        botToken: bot.token,
      },
      "test",
    );
    const sam = newMember("Sam");
    await world.join(sam.id, link);
    expect(world.sim.state.chat(chat.id).pending.has(sam.id)).toBe(true);
  });

  it("tells the owner what is missing, and connects once it is fixed", async () => {
    const { bot, owner, backend } = await world.readyGroup();
    const { controls } = world.sim;
    expect(world.said(owner.id, bot.id).at(-1)).toContain("is connected to");
    const group = controls.createGroup({ userId: owner.id, title: "Second" });
    controls.addBotAsAdmin({ chatId: group.id, bot: bot.id, canRestrictMembers: false });
    await controls.settled();
    expect(world.said(owner.id, bot.id).at(-1)).toContain("I need two rights");
    expect(backend.botReports.at(-1)).toMatchObject({ status: "admin", canRestrictMembers: false });
    controls.removeMember({ chatId: group.id, userId: bot.id, byUserId: owner.id });
    await controls.settled();
    expect(backend.botReports.at(-1)?.status).toBe("removed");
  });

  it("explains basic groups, then follows the upgrade to the new id", async () => {
    const { bot, owner, backend } = await world.readyGroup();
    const { controls } = world.sim;
    backend.inviteLink = null;
    const basic = controls.createGroup({ userId: owner.id, title: "Basic", type: "group" });
    controls.addBotAsAdmin({ chatId: basic.id, bot: bot.id });
    await controls.settled();
    expect(world.said(owner.id, bot.id).at(-1)).toContain("is a basic group");
    expect(backend.inviteLink).toBeNull();
    const upgraded = controls.upgradeGroup({ chatId: basic.id });
    await controls.settled();
    expect(backend.chatId).toBe(String(upgraded.id));
    expect(backend.inviteLink).toContain("/+");
  });
});

describe("time passing", () => {
  const joined = async () => {
    const ready = await world.readyGroup();
    const bola = newMember();
    await world.answerQuestions(bola.id, ready.bot.id);
    await world.pay(bola.id, ready.bot.id);
    await world.join(bola.id, world.url(bola.id, ready.bot.id, "Join the group"));
    return { ...ready, bola, membership: ready.backend.member(String(bola.id)) };
  };

  it("records a renewal", async () => {
    const { bot, bola, membership, backend } = await joined();
    const first = membership.subscriptionId;
    expect(await world.moveTo("2027-03-05T00:00:00Z")).toMatchObject({ renewed: 1 });
    expect([...membership.payments.values()].map((p) => p.kind)).toEqual(["first", "renewal"]);
    expect(membership.subscriptionId).toBe(first);
    expect(new Date(backend.paidUntil(membership)).toISOString()).toBe("2027-04-01T10:00:00.000Z");
    expect(world.said(bola.id, bot.id).at(-1)).toContain("has renewed. Renews on 1 April 2027.");
  });

  it("notes a failed renewal", async () => {
    const { bola, membership, backend } = await joined();
    world.sim.controls.setFailRenewals({ userId: bola.id, fail: true });
    await world.moveTo("2027-03-05T00:00:00Z");
    expect(membership.problems).toEqual(["There were not enough Stars for the renewal."]);
    expect(backend.paidUntil(membership)).toBeLessThan(world.time);
    expect((await backend.getStatus("", String(bola.id))).state).toBe("ended");
  });

  it("turns renewal off after asking, keeps access, and does not charge again", async () => {
    const { bot, bola, membership } = await joined();
    await world.say(bola.id, bot.id, "/cancel");
    expect(world.said(bola.id, bot.id).at(-1)).toContain("You keep your access until 2 March 2027");
    await world.tap(bola.id, bot.id, "Keep it on");
    expect(membership.autoRenew).toBe(true);
    await world.tap(bola.id, bot.id, "Turn off renewal");
    expect(membership.autoRenew).toBe(false);
    await world.say(bola.id, bot.id, "/cancel");
    expect(world.said(bola.id, bot.id).at(-1)).toContain("nothing to turn off");
    expect(await world.moveTo("2027-03-05T00:00:00Z")).toMatchObject({ renewed: 0, ended: 1 });
    expect(membership.payments.size).toBe(1);
  });

  it("follows a cancellation made in Telegram's own settings", async () => {
    const { bola, membership } = await joined();
    world.sim.controls.cancelSubscription({ userId: bola.id });
    await world.sim.controls.settled();
    expect(membership.autoRenew).toBe(false);
    world.sim.controls.resumeSubscription({ userId: bola.id });
    await world.sim.controls.settled();
    expect(membership.autoRenew).toBe(true);
  });

  it("welcomes back somebody whose time ended", async () => {
    const { bot, bola, group, backend } = await joined();
    world.sim.controls.cancelSubscription({ userId: bola.id });
    await world.moveTo("2027-03-05T00:00:00Z");
    expect(await world.telegram.remove(backend.ref(), { externalUserId: String(bola.id) })).toEqual({
      status: "removed",
    });
    await world.sim.controls.settled();
    const before = world.said(bola.id, bot.id).length;
    await world.say(bola.id, bot.id, "/start");
    expect(world.said(bola.id, bot.id)[before]).toContain("Welcome back");
    await world.pay(bola.id, bot.id);
    await world.join(bola.id, world.url(bola.id, bot.id, "Join the group"));
    expect(world.sim.state.isInside(group, bola.id)).toBe(true);
  });
});

describe("commands and odd messages", () => {
  it("answers every command", async () => {
    const { bot } = await world.readyGroup();
    const bola = newMember();
    const answer = async (text: string) => {
      await world.say(bola.id, bot.id, text);
      return world.said(bola.id, bot.id).at(-1);
    };
    expect(await answer("hello")).toContain("/help");
    expect(await answer("/help")).toContain("/paysupport");
    expect(await answer("/status")).toContain("no plan here yet");
    expect(await answer("/join")).toContain("no plan here yet");
    expect(await answer("/terms")).toContain("removed from the group");
    expect(await answer("/support")).toContain("ada@example.com");
    expect(await answer("/paysupport")).toContain("Telegram support cannot help");
    expect(await answer("/whatever")).toContain("/start");
    expect(await answer("/start no-such-place")).toBe("Do you agree to these terms?");
    expect(world.said(bola.id, bot.id).join()).toContain("does not match a community");
  });

  it("says so when nothing is on sale", async () => {
    const { bot, backend } = await world.readyGroup();
    backend.community.plans.length = 0;
    const bola = newMember();
    await world.say(bola.id, bot.id, "/start");
    expect(world.said(bola.id, bot.id)).toEqual([expect.stringContaining("not taking new members")]);
  });

  it("notices when somebody blocks the bot", async () => {
    const { bot, backend } = await world.readyGroup();
    const bola = newMember();
    await world.say(bola.id, bot.id, "/start");
    expect(backend.canMessage.get(String(bola.id))).toBe(true);
    world.sim.controls.blockBot({ userId: bola.id, bot: bot.id });
    await world.sim.controls.settled();
    expect(backend.canMessage.get(String(bola.id))).toBe(false);
  });

  it("checks names and emails", () => {
    expect(cleanName("  Bola \n Ade ")).toBe("Bola Ade");
    expect(cleanName("...")).toBeNull();
    expect(cleanName("x".repeat(81))).toBeNull();
    expect(cleanEmail("A.b+c@Mail.Example.co")).toBe("a.b+c@mail.example.co");
    for (const bad of ["a@b", "a b@c.de", "@c.de", "a@c..de", "a@@c.de"]) expect(cleanEmail(bad)).toBeNull();
  });
});

describe("the same update twice", () => {
  it("does not read one answer as two, or let anybody in twice", async () => {
    const { bot, group, backend } = await world.readyGroup();
    world.twice = true;
    const bola = newMember();
    await world.answerQuestions(bola.id, bot.id);
    const m = backend.member(String(bola.id));
    expect(m.profile).toEqual({
      agreedToTerms: true,
      name: "Bola Ade",
      email: "bola@example.com",
      country: "NG",
    });
    expect(world.said(bola.id, bot.id).filter((t) => t === "What is your name?")).toHaveLength(1);
    expect((await world.pay(bola.id, bot.id)).status).toBe("paid");
    expect(m.payments.size).toBe(1);
    await world.join(bola.id, world.url(bola.id, bot.id, "Join the group"));
    expect(world.sim.state.isInside(group, bola.id)).toBe(true);
    const stranger = newMember("Sam");
    await world.join(stranger.id, backend.inviteLink ?? "");
    expect(world.sim.state.isInside(group, stranger.id)).toBe(false);
  });

  it("finishes a step that broke halfway", async () => {
    const { bot, backend } = await world.readyGroup();
    const bola = newMember();
    await world.say(bola.id, bot.id, "/start");
    await world.tap(bola.id, bot.id, "I agree");
    backend.failOnce = "setState";
    await world.say(bola.id, bot.id, "Bola");
    expect(backend.member(String(bola.id)).profile.name).toBe("Bola");
    expect(backend.states.get(String(bola.id))?.awaiting).toBe("email");
  });

  it("carries on after Telegram was down", async () => {
    const { bot } = await world.readyGroup();
    const bola = newMember();
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    world.sim.controls.setDown({ down: true });
    world.sim.controls.sendMessage({ userId: bola.id, bot: bot.id, text: "/start" });
    world.sim.controls.setDown({ down: false });
    await world.sim.controls.settled();
    expect(world.said(bola.id, bot.id).at(-1)).toBe("Do you agree to these terms?");
    warn.mockRestore();
  });
});
