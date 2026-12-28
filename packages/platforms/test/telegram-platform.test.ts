import { PermanentError, TemporaryError } from "@rho/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hideTokens, toRhoError } from "../src/telegram/api.ts";
import { countryName, findCountry } from "../src/telegram/countries.ts";
import { escapedChunks } from "../src/telegram/html.ts";
import { TelegramPlatform } from "../src/telegram/platform.ts";
import { TelegramWorld } from "./telegram-harness.ts";

let world: TelegramWorld;
let ready: Awaited<ReturnType<TelegramWorld["readyGroup"]>>;
beforeEach(async () => {
  world = await new TelegramWorld().start();
  ready = await world.readyGroup();
});
afterEach(() => world.stop());

const failure = async (
  work: Promise<unknown>,
): Promise<Error & { code?: string; retryAfterSeconds?: number }> => {
  try {
    await work;
  } catch (err) {
    return err as Error;
  }
  throw new Error("expected this to fail");
};
const inside = () => {
  const user = world.sim.controls.createUser({ firstName: "Bola" });
  world.sim.controls.addMember({ chatId: ready.group.id, userId: user.id });
  return { externalUserId: String(user.id) };
};

describe("letting in and removing", () => {
  it("asks the member to tap the link, also after an admin banned them", async () => {
    const { controls, state } = world.sim;
    const user = controls.createUser({});
    const identity = { externalUserId: String(user.id) };
    controls.removeMember({ chatId: ready.group.id, userId: user.id, byUserId: ready.owner.id, ban: true });
    expect(state.tapJoinLink(user.id, ready.backend.inviteLink ?? "").status).toBe("invalid");
    expect(await world.telegram.admit(ready.backend.ref(), identity)).toEqual({
      status: "action_needed",
      by: "member",
      joinUrl: ready.backend.inviteLink,
    });
    expect(state.tapJoinLink(user.id, ready.backend.inviteLink ?? "").status).toBe("requested");
  });

  it("says already_in, and complains when there is no link", async () => {
    expect(await world.telegram.admit(ready.backend.ref(), inside())).toEqual({ status: "already_in" });
    const noLink = { ...ready.backend.ref(), inviteLink: null };
    const err = await failure(world.telegram.admit(noLink, { externalUserId: "999999" }));
    expect(err.code).toBe("invite_link_missing");
  });

  it("removes somebody who can then come back, and may be repeated", async () => {
    const member = inside();
    const ref = ready.backend.ref();
    expect(await world.telegram.getPresence(ref, member.externalUserId)).toBe("in");
    expect(await world.telegram.remove(ref, member)).toEqual({ status: "removed" });
    expect(await world.telegram.getPresence(ref, member.externalUserId)).toBe("out");
    expect(await world.telegram.remove(ref, member)).toEqual({ status: "already_out" });
    expect(world.sim.state.chat(ready.group.id).members.get(Number(member.externalUserId))?.status).toBe(
      "left",
    );
    expect(await world.telegram.remove(ref, { externalUserId: "999999" })).toEqual({ status: "already_out" });
  });

  it("protects the owner and admins", async () => {
    const admin = world.sim.controls.createUser({});
    world.sim.controls.addMember({ chatId: ready.group.id, userId: admin.id, asAdmin: true });
    for (const id of [ready.owner.id, admin.id, ready.bot.id]) {
      const err = await failure(world.telegram.remove(ready.backend.ref(), { externalUserId: String(id) }));
      expect(err).toBeInstanceOf(PermanentError);
      expect(err.code).toBe("protected_member");
    }
  });

  it("refuses basic groups", async () => {
    const group = world.sim.controls.createGroup({ userId: ready.owner.id, title: "Basic", type: "group" });
    const ref = { ...ready.backend.ref(), externalId: String(group.id) };
    expect((await failure(world.telegram.remove(ref, { externalUserId: "5" }))).code).toBe(
      "needs_supergroup",
    );
    expect((await failure(world.telegram.admit(ref, { externalUserId: "5" }))).code).toBe("needs_supergroup");
  });

  it("does not call somebody gone when the bot itself was removed", async () => {
    const member = inside();
    world.sim.controls.removeMember({
      chatId: ready.group.id,
      userId: ready.bot.id,
      byUserId: ready.owner.id,
    });
    const err = await failure(world.telegram.getPresence(ready.backend.ref(), member.externalUserId));
    expect(err.code).toBe("bot_not_in_chat");
  });

  it("answers join requests more than once without failing", async () => {
    const ref = ready.backend.ref();
    const [a, b] = [world.sim.controls.createUser({}), world.sim.controls.createUser({})];
    ready.backend.guests.add(String(a.id));
    await world.join(a.id, ready.backend.inviteLink ?? "");
    await world.join(b.id, ready.backend.inviteLink ?? "");
    await world.telegram.approveJoinRequest(ref, String(a.id));
    await world.telegram.declineJoinRequest(ref, String(b.id));
    expect(world.sim.state.isInside(world.sim.state.chat(ready.group.id), a.id)).toBe(true);
  });

  it("lists only admins and counts everybody", async () => {
    inside();
    const listed = [];
    for await (const m of world.telegram.listMembers(ready.backend.ref())) listed.push(m);
    expect(listed.map((m) => m.externalUserId).sort()).toEqual(
      [String(ready.owner.id), String(ready.bot.id)].sort(),
    );
    expect(listed.every((m) => m.isProtected)).toBe(true);
    expect(await world.telegram.countMembers(ready.backend.ref())).toBe(3);
  });

  it("revokes a link, twice if needed", async () => {
    const ref = ready.backend.ref();
    const link = await world.telegram.createJoinRequestLink(
      ref,
      "A name that is far too long for Telegram to take",
    );
    await world.telegram.revokeInviteLink(ref, link);
    await world.telegram.revokeInviteLink(ref, link);
    expect(world.sim.state.tapJoinLink(world.sim.controls.createUser({}).id, link).status).toBe("invalid");
    await world.telegram.revokeInviteLink(ref, `${world.sim.linkRoot}/+unknown`);
  });
});

describe("messages", () => {
  it("escapes text and adds link buttons", async () => {
    const message = {
      text: "5 < 6 & <b>",
      buttons: [{ label: "Open", url: "https://rho.example/a?b=1&c=2" }],
    };
    const owner = { externalUserId: String(ready.owner.id) };
    expect(await world.telegram.sendMessage(ready.backend.ref(), owner, message)).toBe(true);
    expect(world.said(ready.owner.id, ready.bot.id).at(-1)).toBe("5 &lt; 6 &amp; &lt;b&gt;");
    expect(world.url(ready.owner.id, ready.bot.id, "Open")).toBe(message.buttons[0]?.url);
  });

  it("returns false for people who blocked the bot, never started it, or do not exist", async () => {
    const { controls } = world.sim;
    const [blocked, stranger] = [controls.createUser({}), controls.createUser({})];
    controls.sendMessage({ userId: blocked.id, bot: ready.bot.id, text: "/start" });
    controls.blockBot({ userId: blocked.id, bot: ready.bot.id });
    for (const id of [blocked.id, stranger.id, 999_999])
      expect(
        await world.telegram.sendMessage(ready.backend.ref(), { externalUserId: String(id) }, { text: "hi" }),
      ).toBe(false);
  });

  it("splits long texts without breaking an escaped character", () => {
    const parts = escapedChunks("<".repeat(3000), 1000);
    expect(parts.length).toBe(12);
    expect(parts.every((p) => p.length <= 1000 && /^(&lt;)+$/.test(p))).toBe(true);
    expect(escapedChunks("a\n\nb")).toEqual(["a\n\nb"]);
  });
});

describe("health", () => {
  const codes = async (url?: string) => {
    const report = await world.telegram.checkHealth(ready.backend.ref(), { expectedWebhookUrl: url });
    return { ok: report.ok, codes: report.problems.map((p) => p.code), report };
  };
  const webhookUrl = () => world.sim.state.findBot(ready.bot.id).webhook?.url;

  it("is fine for a private supergroup with a working webhook", async () => {
    expect(await codes(webhookUrl())).toMatchObject({
      ok: true,
      codes: [],
      report: { name: "Ada VIP", memberCount: 2 },
    });
  });

  it("finds missing rights, a public name and a lost admin place", async () => {
    const { controls, state } = world.sim;
    controls.addBotAsAdmin({
      chatId: ready.group.id,
      bot: ready.bot.id,
      canInviteUsers: false,
      canRestrictMembers: false,
    });
    state.chat(ready.group.id).username = "ada_vip";
    expect(await codes()).toMatchObject({
      ok: false,
      codes: ["chat_is_public", "cannot_invite", "cannot_remove"],
    });
    state.chat(ready.group.id).members.set(ready.bot.id, { status: "member" });
    expect((await codes()).codes).toContain("bot_not_admin");
    state.chat(ready.group.id).members.delete(ready.bot.id);
    expect((await codes()).codes).toEqual(["bot_not_in_chat"]);
  });

  it("only warns about a public group", async () => {
    world.sim.state.chat(ready.group.id).username = "ada_vip";
    expect(await codes()).toMatchObject({ ok: true, codes: ["chat_is_public"] });
  });

  it("finds webhook trouble", async () => {
    const url = webhookUrl();
    expect((await codes("https://elsewhere.example")).codes).toEqual(["webhook_wrong"]);
    const bot = world.sim.state.findBot(ready.bot.id);
    if (bot.webhook) bot.webhook.lastError = { date: world.time / 1000 - 60, message: "Connection refused" };
    expect((await codes(url)).codes).toEqual(["webhook_failing"]);
    if (bot.webhook) bot.webhook.lastError = { date: world.time / 1000 - 3600, message: "old" };
    bot.allowedUpdates = ["message"];
    expect((await codes(url)).codes).toEqual(["webhook_incomplete"]);
  });

  it("reports a dead token", async () => {
    world.sim.state.findBot(ready.bot.id).token = "1:other";
    expect((await codes(webhookUrl())).codes).toEqual(["bot_token_invalid"]);
  });
});

describe("failures", () => {
  it("turns 429, 5xx, timeouts and refused connections into TemporaryError", async () => {
    const ref = ready.backend.ref();
    world.sim.controls.setRateLimit({ retryAfter: 17 });
    const slow = await failure(world.telegram.countMembers(ref));
    expect(slow).toBeInstanceOf(TemporaryError);
    expect(slow.retryAfterSeconds).toBe(17);
    world.sim.controls.setDown({ down: true });
    expect(await failure(world.telegram.countMembers(ref))).toBeInstanceOf(TemporaryError);
    world.sim.controls.setDown({ down: false });
    const nowhere = new TelegramPlatform({ apiRoot: "http://127.0.0.1:9", timeoutMs: 500 });
    expect(await failure(nowhere.countMembers(ref))).toBeInstanceOf(TemporaryError);
  });

  it("never shows a token, whatever goes wrong", async () => {
    const token = ready.backend.ref().botToken ?? "";
    const secret = token.split(":")[1] ?? "";
    const ref = ready.backend.ref();
    const nowhere = new TelegramPlatform({ apiRoot: "http://127.0.0.1:9", timeoutMs: 500 });
    const errors = [await failure(nowhere.countMembers(ref))];
    world.sim.controls.setDown({ down: true });
    errors.push(await failure(world.telegram.countMembers(ref)));
    world.sim.controls.setDown({ down: false });
    errors.push(await failure(world.telegram.getChat(token, "-100123456789")));
    world.sim.state.findBot(ready.bot.id).token = "1:other";
    errors.push(await failure(world.telegram.countMembers(ref)));
    expect(errors.at(-1)?.code).toBe("bot_token_invalid");
    for (const err of errors) {
      const all = [
        err.message,
        err.stack,
        String(err.cause),
        JSON.stringify(err, Object.getOwnPropertyNames(err)),
      ];
      expect(all.join("\n")).not.toContain(secret);
    }
    expect(hideTokens(`https://api.telegram.org/bot${token}/getMe`)).toBe(
      "https://api.telegram.org/bot[bot token]/getMe",
    );
    expect(toRhoError(new Error(`fetch https://x/bot${token}/a failed`)).message).not.toContain(secret);
  });

  it("explains a missing bot and a missing group", async () => {
    const ref = ready.backend.ref();
    expect((await failure(world.telegram.countMembers({ ...ref, botToken: undefined }))).code).toBe(
      "bot_token_missing",
    );
    expect((await failure(world.telegram.getPresence({ ...ref, externalId: "" }, "5"))).code).toBe(
      "chat_not_found",
    );
  });
});

describe("links and countries", () => {
  it("builds links that Telegram understands", () => {
    const real = new TelegramPlatform();
    expect(real.botLink("ada_bot", "ada-club")).toBe("https://t.me/ada_bot?start=ada-club");
    expect(real.addToGroupLink("ada_bot")).toBe(
      "https://t.me/ada_bot?startgroup&admin=invite_users+restrict_members",
    );
    expect(() => real.botLink("ada_bot", "a b")).toThrow(PermanentError);
  });

  it("reads countries the way people type them", () => {
    const typed: [string, string | null][] = [
      ["nigeria", "NG"],
      ["Côte d'Ivoire", "CI"],
      ["Ivory Coast", "CI"],
      ["UK", "GB"],
      ["usa", "US"],
      ["the netherlands", "NL"],
      ["Philipp", "PH"],
      ["de", "DE"],
      ["Mars", null],
      ["", null],
    ];
    for (const [input, code] of typed) expect([input, findCountry(input)]).toEqual([input, code]);
    expect(countryName("GB")).toBe("United Kingdom");
  });
});
