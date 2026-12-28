import { inspect } from "node:util";
import { type CommunityRef, PermanentError, TemporaryError } from "@rho/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type DiscordSimulator, startDiscordSimulator } from "../../simulators/src/discord.ts";
import { DISCORD_WARNING_CODES, DiscordPlatform } from "../src/discord/index.ts";

const BOT_TOKEN = "bot-token-secret";
const ADMINISTRATOR = 1n << 3n;
const BASIC = (1n << 0n) | (1n << 1n) | (1n << 28n);
const MANAGE_GUILD = 1n << 5n;

let sim: DiscordSimulator;
let discord: DiscordPlatform;
let guildId: string;
let roleId: string;
let ownerId: string;

function community(over: Partial<CommunityRef> = {}): CommunityRef {
  return {
    id: "c1",
    platform: "discord",
    name: "Club",
    externalId: guildId,
    removalStyle: "kick",
    paidRoleId: roleId,
    ...over,
  };
}

function person(username: string) {
  const user = sim.controls.createUser({ username });
  const { accessToken } = sim.controls.issueToken(user.id);
  return { externalUserId: user.id, accessToken };
}

function rolesOf(userId: string): string[] | null {
  const member = sim.controls.listMembers(guildId).find((m) => m.userId === userId);
  return member ? member.roles.map((r) => r.name) : null;
}

async function failure(call: Promise<unknown>): Promise<Error> {
  const error = await call.then(
    () => null,
    (e: unknown) => e,
  );
  if (!(error instanceof Error)) throw new Error("Expected the call to fail");
  return error;
}

async function permanentCode(call: Promise<unknown>): Promise<string> {
  const error = await failure(call);
  if (!(error instanceof PermanentError)) throw error;
  expect(error.userMessage.length).toBeGreaterThan(20);
  return error.code;
}

beforeEach(async () => {
  sim = await startDiscordSimulator({ clientId: "app", clientSecret: "secret", botToken: BOT_TOKEN });
  discord = new DiscordPlatform({ botToken: BOT_TOKEN, apiBase: sim.apiBase, timeoutMs: 2_000 });
  ownerId = sim.controls.createUser({ username: "owner" }).id;
  guildId = sim.controls.createGuild({ name: "Club", ownerId, installBot: true }).id;
  roleId = await discord.ensurePaidRole(guildId);
});

afterEach(() => sim.close());

describe("letting people in", () => {
  it("adds a new person with the paid role", async () => {
    const ada = person("ada");
    expect(await discord.admit(community(), ada)).toEqual({ status: "added" });
    expect(rolesOf(ada.externalUserId)).toEqual(["Paid member"]);
  });

  it("gives the role to someone already in the server, and can be repeated", async () => {
    const ada = person("ada");
    sim.controls.addMember(guildId, ada.externalUserId);
    expect(await discord.admit(community(), ada)).toEqual({ status: "already_in" });
    expect(await discord.admit(community(), ada)).toEqual({ status: "already_in" });
    expect(rolesOf(ada.externalUserId)).toEqual(["Paid member"]);
  });

  it.each([null, "withdrawn"])(
    "needs no working sign-in from people already inside (%s)",
    async (accessToken) => {
      const ada = person("ada");
      sim.controls.addMember(guildId, ada.externalUserId);
      const result = await discord.admit(community(), { ...ada, accessToken });
      expect(result).toEqual({ status: "already_in" });
      expect(rolesOf(ada.externalUserId)).toEqual(["Paid member"]);
    },
  );

  it("works without a paid role", async () => {
    const ada = person("ada");
    const plain = community({ paidRoleId: null });
    expect(await discord.admit(plain, ada)).toEqual({ status: "added" });
    expect(await discord.admit(plain, { ...ada, accessToken: null })).toEqual({ status: "already_in" });
  });

  it("asks for a new sign-in when there is none, or it was withdrawn", async () => {
    const ada = person("ada");
    expect(await permanentCode(discord.admit(community(), { ...ada, accessToken: null }))).toBe(
      "needs_sign_in",
    );
    sim.controls.revokeToken(ada.externalUserId);
    expect(await permanentCode(discord.admit(community(), ada))).toBe("needs_sign_in");
    expect(rolesOf(ada.externalUserId)).toBeNull();
  });

  it("asks for a new sign-in when joining servers was not allowed", async () => {
    const ada = person("ada");
    const { accessToken } = sim.controls.issueToken(ada.externalUserId, ["identify"]);
    expect(await permanentCode(discord.admit(community(), { ...ada, accessToken }))).toBe("needs_sign_in");
  });

  it("names each other reason somebody cannot be let in", async () => {
    const full = person("full");
    sim.controls.setServerLimit(full.externalUserId, true);
    expect(await permanentCode(discord.admit(community(), full))).toBe("server_limit");

    const banned = person("banned");
    sim.controls.ban(guildId, banned.externalUserId);
    expect(await permanentCode(discord.admit(community(), banned))).toBe("banned");

    const ada = person("ada");
    const elsewhere = community({ externalId: "123456789012345678" });
    expect(await permanentCode(discord.admit(elsewhere, ada))).toBe("community_missing");

    sim.controls.moveRoleToTop(guildId, roleId);
    expect(await permanentCode(discord.admit(community(), ada))).toBe("missing_permission");

    sim.controls.deleteRole(guildId, roleId);
    expect(await permanentCode(discord.admit(community(), ada))).toBe("role_missing");

    sim.controls.installBot(guildId, 0n);
    expect(await permanentCode(discord.admit(community(), ada))).toBe("missing_permission");
  });
});

describe("removing people", () => {
  it("kicks, says why in the audit log, and can be repeated", async () => {
    const ada = person("ada");
    await discord.admit(community(), ada);
    expect(await discord.remove(community(), ada, "Paid time ended — 3 März")).toEqual({ status: "removed" });
    expect(rolesOf(ada.externalUserId)).toBeNull();
    expect(sim.state.auditLog.at(-1)).toMatchObject({
      action: "member_kick",
      reason: "Paid time ended — 3 März",
    });
    expect(await discord.remove(community(), ada, "Again")).toEqual({ status: "already_out" });
  });

  it("copes with a very long reason", async () => {
    const ada = person("ada");
    await discord.admit(community(), ada);
    expect(await discord.remove(community(), ada, "é\ud800".repeat(600))).toEqual({ status: "removed" });
  });

  it("only takes the role away where the server has a free area", async () => {
    const free = community({ removalStyle: "role" });
    const ada = person("ada");
    await discord.admit(free, ada);
    expect(await discord.getPresence(free, ada.externalUserId)).toBe("in");
    expect(await discord.remove(free, ada, "Ended")).toEqual({ status: "removed" });
    expect(rolesOf(ada.externalUserId)).toEqual([]);
    expect(await discord.getPresence(free, ada.externalUserId)).toBe("out");
    expect(await discord.getPresence(community(), ada.externalUserId)).toBe("in");
    expect(await discord.remove(free, ada, "Again")).toEqual({ status: "already_out" });
  });

  it("refuses role-only removal without a paid role, rather than reporting success", async () => {
    const broken = community({ removalStyle: "role", paidRoleId: null });
    expect(await permanentCode(discord.remove(broken, person("ada"), "Ended"))).toBe("role_missing");
  });

  it("never kicks the owner, an admin, or someone level with the bot", async () => {
    const remove = (externalUserId: string) => discord.remove(community(), { externalUserId }, "Ended");
    expect(await permanentCode(remove(ownerId))).toBe("protected_member");

    const admin = person("admin");
    const adminRole = sim.controls.createRole(guildId, { name: "Admin", permissions: ADMINISTRATOR });
    sim.controls.addMember(guildId, admin.externalUserId);
    sim.controls.setMemberRole(guildId, admin.externalUserId, adminRole, true);
    expect(await permanentCode(remove(admin.externalUserId))).toBe("protected_member");

    const senior = person("senior");
    const seniorRole = sim.controls.createRole(guildId, { name: "Senior" });
    sim.controls.moveRoleToTop(guildId, seniorRole);
    sim.controls.addMember(guildId, senior.externalUserId);
    sim.controls.setMemberRole(guildId, senior.externalUserId, seniorRole, true);
    expect(await permanentCode(remove(senior.externalUserId))).toBe("protected_member");

    expect(sim.controls.listMembers(guildId)).toHaveLength(4);
  });

  it("says when the bot may not kick", async () => {
    const ada = person("ada");
    await discord.admit(community(), ada);
    sim.controls.installBot(guildId, 1n << 28n);
    expect(await permanentCode(discord.remove(community(), ada, "Ended"))).toBe("missing_permission");
  });
});

describe("reading members", () => {
  it("reads every page of a large server exactly once", async () => {
    const big = sim.controls.createGuild({ name: "Big", ownerId, members: 2_500, installBot: true });
    const seen = new Set<string>();
    let total = 0;
    let bots = 0;
    let protectedPeople = 0;
    for await (const member of discord.listMembers(community({ externalId: big.id, paidRoleId: null }))) {
      total += 1;
      seen.add(member.externalUserId);
      if (member.isBot) bots += 1;
      if (member.isProtected) protectedPeople += 1;
    }
    expect({ total, unique: seen.size, bots }).toEqual({ total: 2_502, unique: 2_502, bots: 1 });
    // The owner, and the bot itself.
    expect(protectedPeople).toBe(2);
    expect(await discord.countMembers(community({ externalId: big.id }))).toBe(2_502);
  });

  it("marks who paid and who is protected", async () => {
    const ada = person("ada");
    await discord.admit(community(), ada);
    const bola = person("bola");
    sim.controls.addMember(guildId, bola.externalUserId);
    const members = [];
    for await (const member of discord.listMembers(community())) members.push(member);
    expect(members.map((m) => [m.displayName, m.isProtected, m.hasPaidRole])).toEqual([
      ["rho", true, false],
      ["owner", true, false],
      ["ada", false, true],
      ["bola", false, false],
    ]);
  });

  it("says when the member list is switched off", async () => {
    sim.controls.setMembersIntent(false);
    const read = async () => {
      for await (const _ of discord.listMembers(community()));
    };
    expect(await permanentCode(read())).toBe("members_intent_missing");
  });

  it("reports people who are not there as out", async () => {
    expect(await discord.getPresence(community(), person("ada").externalUserId)).toBe("out");
    expect(await discord.getPresence(community(), "123456789012345678")).toBe("out");
  });
});

describe("health check", () => {
  const codes = async (over: Partial<CommunityRef> = {}) => {
    const report = await discord.checkHealth(community(over));
    for (const problem of report.problems) {
      expect(problem.message).toMatch(/\.$/);
      expect(problem.fix).toMatch(/\.$/);
    }
    return { ok: report.ok, codes: report.problems.map((p) => p.code) };
  };

  it("passes a good server, warning that invites cannot be seen", async () => {
    expect(await codes()).toEqual({ ok: true, codes: ["invites_unchecked"] });
    expect(await discord.checkHealth(community())).toMatchObject({ name: "Club", memberCount: 2 });
  });

  it("warns about open invites until they are gone", async () => {
    sim.controls.installBot(guildId, BASIC | MANAGE_GUILD);
    expect(await codes()).toEqual({ ok: true, codes: [] });
    sim.controls.createInvite(guildId, "freebie");
    expect(await codes()).toEqual({ ok: true, codes: ["open_invites"] });
    expect(DISCORD_WARNING_CODES.has("open_invites")).toBe(true);
    // Harmless where everyone may be in the server.
    expect(await codes({ removalStyle: "role" })).toEqual({ ok: true, codes: [] });

    const [invite] = await discord.listInvites(guildId);
    expect(invite).toMatchObject({ code: "freebie", maxUses: null, createdBy: "owner" });
    await discord.deleteInvite("freebie");
    await discord.deleteInvite("freebie");
    expect(await codes()).toEqual({ ok: true, codes: [] });
  });

  it("lists missing permissions, and only wants Kick Members when kicking", async () => {
    sim.controls.installBot(guildId, MANAGE_GUILD | (1n << 0n));
    expect(await codes()).toEqual({ ok: false, codes: ["missing_permission"] });
    const { problems } = await discord.checkHealth(community());
    expect(problems[0]?.message).toBe("The bot is missing these permissions: Manage Roles, Kick Members.");
    sim.controls.installBot(guildId, MANAGE_GUILD | (1n << 0n) | (1n << 28n));
    expect(await codes({ removalStyle: "role" })).toEqual({ ok: true, codes: [] });
    sim.controls.installBot(guildId, ADMINISTRATOR);
    expect(await codes()).toEqual({ ok: true, codes: [] });
  });

  it("notices each way the paid role can be wrong", async () => {
    sim.controls.installBot(guildId, BASIC | MANAGE_GUILD);
    sim.controls.moveRoleToTop(guildId, roleId);
    expect(await codes()).toEqual({ ok: false, codes: ["role_above_bot"] });
    sim.controls.deleteRole(guildId, roleId);
    expect(await codes()).toEqual({ ok: false, codes: ["role_missing"] });
    const powerful = sim.controls.createRole(guildId, { name: "VIP", permissions: ADMINISTRATOR });
    expect(await codes({ paidRoleId: powerful })).toEqual({ ok: false, codes: ["role_is_admin"] });
  });

  it("notices the member list being off, a missing bot and a bad token", async () => {
    sim.controls.installBot(guildId, BASIC | MANAGE_GUILD);
    sim.controls.setMembersIntent(false);
    expect(await codes()).toEqual({ ok: false, codes: ["members_intent_missing"] });
    sim.controls.removeMember(guildId, sim.state.bot.id);
    expect(await codes()).toEqual({ ok: false, codes: ["community_missing"] });
    discord = new DiscordPlatform({ botToken: "wrong", apiBase: sim.apiBase });
    expect(await codes()).toEqual({ ok: false, codes: ["bot_token_invalid"] });
  });
});

describe("messages", () => {
  const message = {
    text: "Your time ends in 3 days.",
    buttons: [{ label: "Renew", url: "https://rho.test/r" }],
  };

  it("sends once, even when repeated", async () => {
    const ada = person("ada");
    await discord.admit(community(), ada);
    expect(await discord.sendMessage(community(), ada, message)).toBe(true);
    expect(await discord.sendMessage(community(), ada, message)).toBe(true);
    expect(sim.controls.dmLog(ada.externalUserId)).toMatchObject([message]);
  });

  it("fits long text and many buttons into Discord's limits", async () => {
    const ada = person("ada");
    await discord.admit(community(), ada);
    const buttons = Array.from({ length: 7 }, (_, i) => ({
      label: `${i}`.repeat(90),
      url: "https://rho.test",
    }));
    expect(await discord.sendMessage(community(), ada, { text: "x".repeat(3_000), buttons })).toBe(true);
    const [sent] = sim.controls.dmLog();
    expect(sent?.text).toHaveLength(2_000);
    expect(sent?.buttons).toHaveLength(7);
  });

  it("returns false for people who cannot be messaged", async () => {
    const ada = person("ada");
    expect(await discord.sendMessage(community(), ada, message)).toBe(false);
    await discord.admit(community(), ada);
    sim.controls.setDmsClosed(ada.externalUserId, true);
    expect(await discord.sendMessage(community(), ada, message)).toBe(false);
  });
});

describe("the paid role", () => {
  it("is created once, without permissions, below the bot", async () => {
    expect(await discord.ensurePaidRole(guildId)).toBe(roleId);
    const other = await discord.ensurePaidRole(guildId, null, "VIP");
    expect(other).not.toBe(roleId);
    const guild = sim.state.guild(guildId);
    const role = guild.roles.get(other);
    expect(role?.permissions).toBe(0n);
    expect(role?.position).toBeLessThan(sim.state.topPosition(guild, sim.state.bot.id));
  });
});

describe("when Discord is slow, busy or down", () => {
  const presence = () => discord.getPresence(community(), ownerId);

  it.each([
    ["one address", false],
    ["everything", true],
  ])("passes a long wait on instead of sitting through it (%s)", async (_name, isGlobal) => {
    sim.controls.rateLimitNext(1, 90, isGlobal);
    const started = Date.now();
    const error = await failure(presence());
    expect(error).toBeInstanceOf(TemporaryError);
    expect((error as TemporaryError).retryAfterSeconds).toBeGreaterThanOrEqual(90);
    expect((error as TemporaryError).retryAfterSeconds).toBeLessThanOrEqual(92);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("sits through short waits", async () => {
    sim.controls.setRateLimit({ limit: 2, windowSeconds: 0.3 });
    const answers = await Promise.all([presence(), presence(), presence(), presence(), presence()]);
    expect(answers).toEqual(["in", "in", "in", "in", "in"]);
  });

  it("gives up on a used-up allowance that takes long to refill", async () => {
    sim.controls.setRateLimit({ limit: 1, windowSeconds: 60 });
    expect(await presence()).toBe("in");
    const error = await failure(presence());
    expect(error).toBeInstanceOf(TemporaryError);
    expect((error as TemporaryError).retryAfterSeconds).toBeGreaterThan(50);
  });

  it("treats an outage as temporary, and recovers", async () => {
    sim.controls.setDown(true);
    expect(await failure(presence())).toBeInstanceOf(TemporaryError);
    expect(await failure(discord.checkHealth(community()))).toBeInstanceOf(TemporaryError);
    sim.controls.setDown(false);
    expect(await presence()).toBe("in");
  });

  it("treats no answer as temporary", async () => {
    const gone = await startDiscordSimulator({ clientId: "a", clientSecret: "b", botToken: BOT_TOKEN });
    await gone.close();
    const lost = new DiscordPlatform({ botToken: BOT_TOKEN, apiBase: gone.apiBase, timeoutMs: 500 });
    expect(await failure(lost.getPresence(community(), ownerId))).toBeInstanceOf(TemporaryError);
  });

  it("keeps working after one refusal of the token", async () => {
    const wrong = new DiscordPlatform({ botToken: "wrong", apiBase: sim.apiBase });
    expect(await permanentCode(wrong.getPresence(community(), ownerId))).toBe("bot_token_invalid");
    expect(await permanentCode(wrong.getPresence(community(), ownerId))).toBe("bot_token_invalid");
  });
});

it("never puts a token in an error", async () => {
  const ada = person("ada");
  sim.controls.ban(guildId, ada.externalUserId);
  const errors = [await failure(discord.admit(community(), ada))];
  sim.controls.rateLimitNext(1, 60);
  errors.push(await failure(discord.admit(community(), ada)));
  sim.controls.setDown(true);
  errors.push(
    await failure(new DiscordPlatform({ botToken: BOT_TOKEN, apiBase: sim.apiBase }).admit(community(), ada)),
  );
  for (const error of errors) {
    const everything = inspect(error, { depth: 10, showHidden: true });
    expect(everything).not.toContain(ada.accessToken);
    expect(everything).not.toContain(BOT_TOKEN);
  }
});
