import { afterEach, beforeEach, expect, it } from "vitest";
import { type DiscordSimEvent, type DiscordSimulator, startDiscordSimulator } from "../src/discord.ts";

let sim: DiscordSimulator;
let ownerId: string;
let guildId: string;

beforeEach(async () => {
  sim = await startDiscordSimulator({ clientId: "app", clientSecret: "secret", botToken: "bot" });
  ownerId = sim.controls.createUser({ username: "owner", displayName: "<b>Owner</b>" }).id;
  guildId = sim.controls.createGuild({ name: "Club & Co", ownerId, members: 120, installBot: true }).id;
});

afterEach(() => sim.close());

const bot = (method: string, path: string, body?: object, token = "bot") =>
  fetch(`${sim.apiBase}/v10${path}`, {
    method,
    headers: { Authorization: `Bot ${token}`, "Content-Type": "application/json" },
    body: body && JSON.stringify(body),
  });

const control = async (name: string, body: object) => {
  const res = await fetch(`${sim.url}/_sim/api/${name}`, { method: "POST", body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as { id?: string } };
};

const authorize = (query: Record<string, string>) =>
  `${sim.authorizeUrl}?${new URLSearchParams({ client_id: "app", response_type: "code", ...query })}`;

it("answers with Discord's own error codes", async () => {
  const expectError = async (res: Response, status: number, code: number) => {
    expect(res.status).toBe(status);
    expect(await res.json()).toMatchObject({ code });
  };
  await expectError(await bot("GET", "/users/@me", undefined, "wrong"), 401, 0);
  await expectError(await bot("GET", "/guilds/123456789012345678"), 404, 10004);
  await expectError(await bot("GET", "/guilds/abc"), 400, 50035);
  await expectError(await bot("GET", "/nowhere"), 404, 0);
  await expectError(await bot("GET", `/guilds/${guildId}/members?limit=1001`), 400, 50035);
  await expectError(await bot("DELETE", `/guilds/${guildId}/members/${ownerId}`), 403, 50013);
  // More permissions than the bot has itself.
  await expectError(
    await bot("POST", `/guilds/${guildId}/roles`, { name: "x", permissions: "8" }),
    403,
    50013,
  );
});

it("counts calls per route and server when rate limits are on", async () => {
  sim.controls.setRateLimit({ limit: 2, windowSeconds: 30 });
  const path = `/guilds/${guildId}`;
  expect((await bot("GET", path)).headers.get("X-RateLimit-Remaining")).toBe("1");
  expect((await bot("GET", path)).headers.get("X-RateLimit-Remaining")).toBe("0");
  const refused = await bot("GET", path);
  expect(refused.status).toBe(429);
  expect(Number(refused.headers.get("Retry-After"))).toBeGreaterThan(28);
  expect(await refused.json()).toMatchObject({ global: false, retry_after: expect.any(Number) });
  expect((await bot("GET", `${path}/roles`)).status).toBe(200);
  sim.controls.setRateLimit(null);
  expect((await bot("GET", path)).headers.has("X-RateLimit-Limit")).toBe(false);
});

it("reports joins, role changes and departures", () => {
  const events: DiscordSimEvent[] = [];
  const stop = sim.onEvent((event) => events.push(event));
  const ada = sim.controls.createUser({ username: "ada" });
  const role = sim.controls.createRole(guildId, { name: "Paid" });
  sim.controls.addMember(guildId, ada.id);
  sim.controls.setMemberRole(guildId, ada.id, role, true);
  expect(sim.controls.removeMember(guildId, ada.id)).toBe(true);
  expect(sim.controls.removeMember(guildId, ada.id)).toBe(false);
  stop();
  sim.controls.addMember(guildId, ada.id);
  expect(events.map((e) => [e.type, e.userId, e.roles])).toEqual([
    ["member_added", ada.id, []],
    ["member_updated", ada.id, [role]],
    ["member_removed", ada.id, [role]],
  ]);
  const seq = events.at(-1)?.seq ?? 0;
  expect(sim.controls.eventsAfter(seq)).toMatchObject([{ type: "member_added", seq: seq + 1 }]);
});

it("offers its controls to other processes", async () => {
  const added = await control("addMember", { guildId, username: "Zoë K" });
  expect(added.body).toMatchObject({ username: "zo_k", displayName: "Zoë K" });
  const members = await (await fetch(`${sim.url}/_sim/api/members?guildId=${guildId}`)).json();
  expect(members).toContainEqual(expect.objectContaining({ username: "zo_k", isBot: false }));

  const kick = { guildId, userId: added.body.id };
  expect((await control("removeMember", kick)).body).toEqual({ removed: true });
  expect((await control("ban", kick)).status).toBe(200);
  expect(await control("addMember", kick)).toEqual({
    status: 400,
    body: { error: "This person is banned from the server" },
  });
  const events = (await (await fetch(`${sim.url}/_sim/api/events?after=122`)).json()) as DiscordSimEvent[];
  expect(events.map((e) => e.type)).toEqual(["member_added", "member_removed"]);

  await control("setDown", { down: true });
  expect((await bot("GET", "/users/@me")).status).toBe(503);
  await control("setDown", { down: false });
  expect((await bot("GET", "/users/@me")).status).toBe(200);

  expect((await control("toString", {})).status).toBe(400);
  expect((await control("ban", { guildId })).body).toEqual({ error: '"userId" is missing' });
});

it("shows servers and members on its overview, without running their names as code", async () => {
  expect(await (await fetch(`${sim.url}/_sim`)).text()).toContain("This is not Discord");
  const html = await (await fetch(`${sim.url}/_sim/live`)).text();
  expect(html).toContain("Club &amp; Co");
  expect(html).toContain('<span data-testid="member-count">122</span>');
  expect(html).toContain("&lt;b&gt;Owner&lt;/b&gt;");
  expect(html).not.toContain("<b>Owner");
  expect(html).toContain("And 22 more.");
});

it("shows a sign-in page with real test people only", async () => {
  const res = await fetch(authorize({ scope: "identify", redirect_uri: "http://localhost/x" }));
  const html = await res.text();
  expect(html).toContain('data-testid="user-owner"');
  expect(html).not.toContain("member0001");
  for (const id of ["new-user-name", "authorize", "cancel"]) expect(html).toContain(`data-testid="${id}"`);
});

it("refuses broken sign-in links and empty choices", async () => {
  const redirect = { redirect_uri: "http://localhost/x" };
  const broken = [
    authorize({ scope: "identify", ...redirect, client_id: "other" }),
    authorize({ ...redirect }),
    authorize({ scope: "identify" }),
    authorize({ scope: "identify", redirect_uri: "javascript:alert(1)" }),
    authorize({ scope: "identify", ...redirect, response_type: "token" }),
  ];
  for (const url of broken) expect((await fetch(url)).status).toBe(400);

  const form = new URLSearchParams({ action: "authorize" });
  const empty = await fetch(authorize({ scope: "identify", ...redirect }), { method: "POST", body: form });
  expect(await empty.text()).toContain("Pick a person or type a name.");
});

it("adds the bot only to a server the person manages", async () => {
  const other = sim.controls.createUser({ username: "other" });
  const url = authorize({ scope: "bot", permissions: "3", guild_id: guildId, disable_guild_select: "true" });
  sim.controls.removeMember(guildId, sim.state.bot.id);
  const submit = async (user: string) => {
    const body = new URLSearchParams({ action: "authorize", step: "server", user, guild: guildId });
    return (await fetch(url, { method: "POST", body })).text();
  };
  expect(await submit(other.id)).toContain("Pick a server");
  expect(sim.controls.listGuilds()[0]?.hasBot).toBe(false);
  expect(await submit(ownerId)).toContain("The bot was added.");
  expect(sim.controls.listGuilds()[0]?.hasBot).toBe(true);
  expect(sim.state.permissionsOf(sim.state.guild(guildId), sim.state.bot.id)).toBe(3n);
});
