import { inspect } from "node:util";
import { PermanentError, TemporaryError } from "@rho/core";
import { afterEach, beforeEach, expect, it } from "vitest";
import { type DiscordSimulator, startDiscordSimulator } from "../../simulators/src/discord.ts";
import { DISCORD_BOT_PERMISSIONS, DiscordOAuth, DiscordPlatform } from "../src/discord/index.ts";

const REDIRECT = "http://localhost:3000/back";
const MEMBER_SCOPES = ["identify", "email", "guilds.join"];
const HOUR = 3_600_000;

let sim: DiscordSimulator;
let oauth: DiscordOAuth;
let clock: Date;
const now = () => clock;

beforeEach(async () => {
  clock = new Date("2026-05-01T10:00:00Z");
  sim = await startDiscordSimulator({ clientId: "app", clientSecret: "app-secret", botToken: "bot", now });
  oauth = client();
});

afterEach(() => sim.close());

function client(over: { clientSecret?: string } = {}): DiscordOAuth {
  const { apiBase, authorizeUrl } = sim;
  return new DiscordOAuth({
    clientId: "app",
    clientSecret: "app-secret",
    apiBase,
    authorizeUrl,
    now,
    ...over,
  });
}

/** Does what a person does in the browser, and returns the address they are sent back to. */
async function submit(url: string, fields: Record<string, string>): Promise<URL> {
  const res = await fetch(url, { method: "POST", body: new URLSearchParams(fields), redirect: "manual" });
  const location = res.headers.get("Location");
  if (!location) throw new Error(`No redirect: ${res.status}`);
  return new URL(location);
}

async function signIn(name: string, scopes = MEMBER_SCOPES): Promise<string> {
  const url = oauth.authorizeUrl({ redirectUri: REDIRECT, state: "s", scopes });
  const back = await submit(url, { new_user_name: name, action: "authorize" });
  return back.searchParams.get("code") ?? "";
}

async function failure(call: Promise<unknown>): Promise<PermanentError | TemporaryError> {
  const error = await call.then(
    () => null,
    (e: unknown) => e,
  );
  if (error instanceof PermanentError || error instanceof TemporaryError) return error;
  throw new Error("Expected a known failure");
}

const codeOf = async (call: Promise<unknown>) => {
  const error = await failure(call);
  return error instanceof PermanentError ? error.code : "temporary";
};

it("signs a member in and lets the bot add them", async () => {
  const url = oauth.authorizeUrl({
    redirectUri: REDIRECT,
    state: "a b&c",
    scopes: MEMBER_SCOPES,
    prompt: "none",
  });
  expect(url).toContain("scope=identify%20email%20guilds.join");
  const back = await submit(url, { new_user_name: "Ada L", action: "authorize" });
  expect(back.origin + back.pathname).toBe(REDIRECT);
  expect(back.searchParams.get("state")).toBe("a b&c");

  const tokens = await oauth.exchangeCode(back.searchParams.get("code") ?? "", REDIRECT);
  expect(tokens.scopes).toEqual(MEMBER_SCOPES);
  expect(tokens.expiresAt).toEqual(new Date("2026-05-08T10:00:00Z"));
  expect(tokens.guildId).toBeUndefined();

  const user = await oauth.getUser(tokens.accessToken);
  expect(user).toMatchObject({
    username: "ada_l",
    displayName: "Ada L",
    email: "ada_l@example.com",
    emailVerified: true,
  });

  const guild = sim.controls.createGuild({
    name: "Club",
    ownerId: sim.controls.createUser({ username: "owner" }).id,
    installBot: true,
  });
  const discord = new DiscordPlatform({ botToken: "bot", apiBase: sim.apiBase });
  const community = {
    id: "c",
    platform: "discord",
    name: "Club",
    externalId: guild.id,
    removalStyle: "kick",
  } as const;
  const identity = { externalUserId: user.id, accessToken: tokens.accessToken };
  expect(await discord.admit(community, identity)).toEqual({ status: "added" });
});

it("tells us when the person cancels", async () => {
  const url = oauth.authorizeUrl({ redirectUri: REDIRECT, state: "s", scopes: MEMBER_SCOPES });
  const back = await submit(url, { action: "cancel" });
  expect(back.searchParams.get("error")).toBe("access_denied");
  expect(back.searchParams.get("state")).toBe("s");
  expect(back.searchParams.has("code")).toBe(false);
});

it("accepts a code once, soon, and only for the same address", async () => {
  const code = await signIn("ada");
  await oauth.exchangeCode(code, REDIRECT);
  expect(await codeOf(oauth.exchangeCode(code, REDIRECT))).toBe("needs_sign_in");

  expect(await codeOf(oauth.exchangeCode(await signIn("ada"), "http://localhost:3000/other"))).toBe(
    "needs_sign_in",
  );

  const late = await signIn("ada");
  clock = new Date(clock.getTime() + HOUR);
  expect(await codeOf(oauth.exchangeCode(late, REDIRECT))).toBe("needs_sign_in");
});

it("refreshes an expired sign-in, replacing both tokens", async () => {
  const first = await oauth.exchangeCode(await signIn("ada"), REDIRECT);
  clock = new Date(clock.getTime() + 8 * 24 * HOUR);
  expect(await codeOf(oauth.getUser(first.accessToken))).toBe("needs_sign_in");

  const second = await oauth.refresh(first.refreshToken);
  expect((await oauth.getUser(second.accessToken)).username).toBe("ada");
  expect(await codeOf(oauth.refresh(first.refreshToken))).toBe("needs_sign_in");
});

it("ends both tokens when revoked", async () => {
  const tokens = await oauth.exchangeCode(await signIn("ada"), REDIRECT);
  await oauth.revoke(tokens.refreshToken);
  await oauth.revoke(tokens.refreshToken);
  expect(await codeOf(oauth.getUser(tokens.accessToken))).toBe("needs_sign_in");
  expect(await codeOf(oauth.refresh(tokens.refreshToken))).toBe("needs_sign_in");
});

it("installs the bot with exactly the permissions it needs", async () => {
  const owner = sim.controls.createUser({ username: "owner" });
  const guild = sim.controls.createGuild({ name: "Club", ownerId: owner.id });
  const url = oauth.installUrl({ redirectUri: REDIRECT, state: "s", guildId: guild.id });
  // Create Invite, Kick Members, Manage Roles.
  expect(DISCORD_BOT_PERMISSIONS).toBe((1n << 0n) | (1n << 1n) | (1n << 28n));
  expect(new URL(url).searchParams.get("permissions")).toBe("268435459");

  const picker = await fetch(url, {
    method: "POST",
    body: new URLSearchParams({ user: owner.id, action: "authorize" }),
  });
  expect(await picker.text()).toContain(`data-testid="guild-${guild.id}"`);

  const back = await submit(url, { user: owner.id, step: "server", guild: guild.id, action: "authorize" });
  expect(back.searchParams.get("guild_id")).toBe(guild.id);
  const tokens = await oauth.exchangeCode(back.searchParams.get("code") ?? "", REDIRECT);
  expect(tokens.guildId).toBe(guild.id);
  expect(sim.controls.listGuilds()).toMatchObject([{ hasBot: true, memberCount: 2 }]);
});

it("can install without sending the creator back", () => {
  const params = new URL(oauth.installUrl({ state: "s" })).searchParams;
  expect(params.get("scope")).toBe("bot");
  expect(params.has("response_type")).toBe(false);
  expect(params.has("redirect_uri")).toBe(false);
});

it("lists only servers the creator may manage", async () => {
  const owner = sim.controls.createUser({ username: "owner" });
  const ada = sim.controls.createUser({ username: "ada" });
  const own = sim.controls.createGuild({ name: "Own", ownerId: ada.id });
  const helps = sim.controls.createGuild({ name: "Helps", ownerId: owner.id });
  const visits = sim.controls.createGuild({ name: "Visits", ownerId: owner.id });
  const manager = sim.controls.createRole(helps.id, { name: "Manager", permissions: 1n << 5n });
  sim.controls.addMember(helps.id, ada.id);
  sim.controls.setMemberRole(helps.id, ada.id, manager, true);
  sim.controls.addMember(visits.id, ada.id);

  const { accessToken } = sim.controls.issueToken(ada.id, ["identify", "guilds"]);
  const servers = await oauth.listManageableGuilds(accessToken);
  expect(servers.map((s) => [s.id, s.name, s.isOwner])).toEqual([
    [own.id, "Own", true],
    [helps.id, "Helps", false],
  ]);

  const limited = sim.controls.issueToken(ada.id, ["identify"]).accessToken;
  expect(await codeOf(oauth.listManageableGuilds(limited))).toBe("needs_sign_in");
  expect((await oauth.getUser(limited)).email).toBeNull();
});

it("tells wrong settings, waiting and outages apart, without leaking secrets", async () => {
  const code = await signIn("ada");
  const errors = [await failure(client({ clientSecret: "wrong-secret" }).exchangeCode(code, REDIRECT))];
  expect(errors[0]).toMatchObject({ code: "discord_app_misconfigured" });

  sim.controls.rateLimitNext(1, 30);
  errors.push(await failure(oauth.exchangeCode(code, REDIRECT)));
  expect(errors[1]).toBeInstanceOf(TemporaryError);
  expect(errors[1]).toMatchObject({ retryAfterSeconds: 30 });

  sim.controls.setDown(true);
  errors.push(await failure(oauth.exchangeCode(code, REDIRECT)));
  expect(errors[2]).toBeInstanceOf(TemporaryError);
  sim.controls.setDown(false);

  errors.push(await failure(oauth.refresh("old-refresh-token")));
  const everything = inspect(errors, { depth: 10, showHidden: true });
  for (const secret of [code, "wrong-secret", "app-secret", "old-refresh-token"]) {
    expect(everything).not.toContain(secret);
  }
});
