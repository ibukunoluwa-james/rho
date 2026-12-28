import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { suggestBot } from "../src/telegram/manager.ts";
import { TelegramWorld } from "./telegram-harness.ts";

const MAIN = "RhoDemoBot";
let world: TelegramWorld;
beforeEach(async () => {
  world = await new TelegramWorld().start();
});
afterEach(() => world.stop());

describe("the main bot", () => {
  it("links the account, creates the bot and explains the next step", async () => {
    const { controls, state } = world.sim;
    const ada = controls.createUser({ firstName: "Ada" });
    await world.say(ada.id, MAIN, "/start code-1");
    expect(world.said(ada.id, MAIN)[0]).toContain("is connected");
    const offer = await world.tap(ada.id, MAIN, "Create my bot");
    expect(offer).toMatchObject({ kind: "create_bot", suggestedName: "Ada's Club" });
    if (offer.kind !== "create_bot") return;
    const bot = controls.createManagedBot({
      userId: ada.id,
      name: offer.suggestedName,
      username: offer.suggestedUsername,
    });
    await controls.settled();

    const saved = world.savedBots.get(String(bot.id));
    expect(saved).toMatchObject({ token: bot.token, ownerTelegramId: String(ada.id), ready: true });
    expect(state.findBot(bot.id).webhook).toMatchObject({ secret: saved?.secret });
    expect(state.findBot(bot.id).allowedUpdates).toContain("chat_member");
    expect(state.findBot(bot.id).commands.map((c) => c.command)).toContain("paysupport");
    expect(world.said(ada.id, MAIN).at(-1)).toContain("add it to your private group");
    expect(world.url(ada.id, MAIN, "Add to my group")).toBe(
      `${world.sim.linkRoot}/${bot.username}?startgroup&admin=invite_users+restrict_members`,
    );
    expect(state.dialog(state.findBot(MAIN).id, ada.id).keyboard).toEqual([]);

    await world.say(ada.id, MAIN, "/mybots");
    expect(world.said(ada.id, MAIN).at(-1)).toContain(`@${bot.username}: not in a group yet`);
  });

  it("saves a new token without repeating the introduction, and the old one stops working", async () => {
    const { bot, owner, backend } = await world.readyGroup();
    const oldRef = backend.ref();
    const before = world.said(owner.id, MAIN).length;
    const token = world.sim.controls.rotateToken({ bot: bot.id });
    await world.sim.controls.settled();
    expect(world.savedBots.get(String(bot.id))?.token).toBe(token);
    expect(world.said(owner.id, MAIN)).toHaveLength(before);
    expect(await world.telegram.countMembers(backend.ref())).toBe(2);
    await expect(world.telegram.countMembers(oldRef)).rejects.toMatchObject({ code: "bot_token_invalid" });
  });

  it("follows a bot to a new owner", async () => {
    const { bot } = await world.readyGroup();
    const next = world.sim.controls.createUser({ firstName: "Next" });
    world.linked.set(String(next.id), "creator-2");
    world.sim.controls.changeOwner({ bot: bot.id, userId: next.id });
    await world.sim.controls.settled();
    expect(world.savedBots.get(String(bot.id))?.ownerTelegramId).toBe(String(next.id));
  });

  it("keeps a bot that was made before the account was linked", async () => {
    const { controls } = world.sim;
    const ada = controls.createUser({ firstName: "Ada" });
    await world.say(ada.id, MAIN, "/start");
    expect(world.said(ada.id, MAIN).at(-1)).toContain("open the dashboard");
    const bot = controls.createManagedBot({ userId: ada.id, name: "Early", username: "early_bot" });
    await controls.settled();
    expect(world.savedBots.size).toBe(0);
    expect(world.said(ada.id, MAIN).at(-1)).toContain("First connect your account");
    await world.say(ada.id, MAIN, "/start code-1");
    expect(world.savedBots.get(String(bot.id))?.token).toBe(bot.token);
    expect(world.managerStates.get(String(ada.id))?.pendingBots).toEqual([]);
  });

  it("explains links that expired or were used by someone else", async () => {
    const [ada, sam] = [world.sim.controls.createUser({}), world.sim.controls.createUser({})];
    await world.say(ada.id, MAIN, "/start code-1");
    await world.say(sam.id, MAIN, "/start code-1");
    expect(world.said(sam.id, MAIN).at(-1)).toContain("has expired");
    await world.say(sam.id, MAIN, "/mybots");
    expect(world.said(sam.id, MAIN).at(-1)).toContain("open the dashboard");
    await world.say(sam.id, MAIN, "what?");
    expect(world.said(sam.id, MAIN).at(-1)).toContain("/newbot");
  });

  it("handles every update twice without harm", async () => {
    world.twice = true;
    const { bot, owner } = await world.readyGroup();
    expect(world.savedBots.size).toBe(1);
    expect(world.said(owner.id, MAIN).filter((t) => t.includes("add it to your private group"))).toHaveLength(
      1,
    );
    expect(world.sim.state.findBot(bot.id).webhook).not.toBeNull();
  });

  it("suggests usernames Telegram accepts", () => {
    for (const name of [null, "", "日本語", "42 club", "A very long community name that goes on"]) {
      const { suggested_username } = suggestBot({ creatorId: "c", suggestedBotName: name }, "123456789");
      expect(suggested_username).toMatch(/^[A-Za-z][A-Za-z0-9_]{1,28}bot$/);
    }
  });
});
