import type { Context } from "hono";
import { Hono } from "hono";
import { choosePersonPage, chooseServerPage, messagePage } from "./discord-pages.ts";
import { type DiscordWorld, type Grant, PERMISSIONS, type SimGuild, type SimUser } from "./discord-state.ts";

export interface OAuthApp {
  clientId: string;
  clientSecret: string;
}

const PERMISSION_NAMES: [bigint, string][] = [
  [PERMISSIONS.administrator, "Administrator"],
  [PERMISSIONS.createInvite, "Create Invite"],
  [PERMISSIONS.kickMembers, "Kick Members"],
  [PERMISSIONS.manageRoles, "Manage Roles"],
  [PERMISSIONS.manageGuild, "Manage Server"],
  [PERMISSIONS.viewAuditLog, "View Audit Log"],
  [1n << 10n, "View Channels"],
];

interface AuthorizeRequest {
  scopes: string[];
  state: string | null;
  /** Null when the bot is only installed and nobody waits for a code. */
  redirectUri: string | null;
  permissions: bigint;
  guildId?: string;
  isGuildLocked: boolean;
}

/** The page where a person picks who they are, then agrees or cancels. */
export function authorizePages(world: DiscordWorld, app: OAuthApp): Hono {
  const pages = new Hono();

  pages.get("/oauth2/authorize", (c) => {
    const request = readRequest(c, app);
    return typeof request === "string" ? badRequest(c, request) : askWho(c, world, request);
  });

  pages.post("/oauth2/authorize", async (c) => {
    const request = readRequest(c, app);
    if (typeof request === "string") return badRequest(c, request);
    const form = new URLSearchParams(await c.req.text());

    if (form.get("action") !== "authorize") {
      return finish(c, request, {
        error: "access_denied",
        error_description: "The resource owner or authorization server denied the request",
      });
    }
    const person = findOrCreatePerson(world, form);
    if (!person) return askWho(c, world, request, "Pick a person or type a name.");
    if (!request.scopes.includes("bot")) {
      return finish(c, request, { code: codeFor(world, request, person) });
    }
    if (form.get("step") !== "server") return askWhere(c, world, request, person);

    const guild = findOrCreateServer(world, request, person, form);
    if (!guild) return askWhere(c, world, request, person, "Pick a server or type a name.");
    world.installBot(guild, request.permissions);
    return finish(c, request, {
      code: codeFor(world, request, person, guild.id),
      guild_id: guild.id,
      permissions: request.permissions.toString(),
    });
  });

  return pages;
}

/** Returns a plain sentence when the request is not one Discord would accept. */
function readRequest(c: Context, app: OAuthApp): AuthorizeRequest | string {
  const scopes = (c.req.query("scope") ?? "").split(" ").filter(Boolean);
  const redirectUri = c.req.query("redirect_uri") ?? null;
  const isBotOnly = scopes.every((scope) => scope === "bot" || scope === "applications.commands");
  const permissions = c.req.query("permissions") ?? "0";
  if (c.req.query("client_id") !== app.clientId) return "This app does not exist. Check the client id.";
  if (scopes.length === 0) return "No access was requested. Add a scope.";
  if (!isBotOnly && c.req.query("response_type") !== "code") return "The response type must be code.";
  if (!isBotOnly && !redirectUri) return "There is no redirect address.";
  if (redirectUri && !/^https?:$/.test(URL.parse(redirectUri)?.protocol ?? "")) {
    return "The redirect address is not valid.";
  }
  if (!/^\d+$/.test(permissions)) return "The permissions are not valid.";
  return {
    scopes,
    state: c.req.query("state") ?? null,
    redirectUri: c.req.query("response_type") === "code" ? redirectUri : null,
    permissions: BigInt(permissions),
    guildId: c.req.query("guild_id"),
    isGuildLocked: c.req.query("disable_guild_select") === "true",
  };
}

function askWho(c: Context, world: DiscordWorld, request: AuthorizeRequest, error?: string): Response {
  const people = [...world.users.values()].filter((user) => !user.isBot && !user.isSeeded);
  return page(c, choosePersonPage({ people, scopes: request.scopes, error }), error ? 400 : 200);
}

function askWhere(
  c: Context,
  world: DiscordWorld,
  request: AuthorizeRequest,
  person: SimUser,
  error?: string,
): Response {
  const servers = manageableServers(world, request, person);
  const html = chooseServerPage({
    person,
    servers,
    selectedId: request.guildId ?? (servers.length === 1 ? servers[0]?.id : undefined),
    isLocked: request.isGuildLocked,
    permissions: PERMISSION_NAMES.filter(([bit]) => request.permissions & bit).map(([, name]) => name),
    error:
      error ??
      (request.isGuildLocked && servers.length === 0 ? "This person cannot manage that server." : undefined),
  });
  return page(c, html, error ? 400 : 200);
}

function manageableServers(world: DiscordWorld, request: AuthorizeRequest, person: SimUser): SimGuild[] {
  return world
    .guildsOf(person.id)
    .filter((guild) => world.permissionsOf(guild, person.id) & PERMISSIONS.manageGuild)
    .filter((guild) => !request.isGuildLocked || guild.id === request.guildId);
}

function findOrCreatePerson(world: DiscordWorld, form: URLSearchParams): SimUser | null {
  const typed = form.get("new_user_name")?.trim() ?? "";
  if (!typed) {
    const picked = world.users.get(form.get("user") ?? "");
    return picked && !picked.isBot ? picked : null;
  }
  return personByName(world, typed);
}

/** Finds a person by username, or creates one from whatever name was typed. */
export function personByName(world: DiscordWorld, typed: string): SimUser | null {
  const username = typed
    .toLowerCase()
    .replace(/[^a-z0-9._]+/g, "_")
    .slice(0, 32);
  if (!/[a-z0-9]/.test(username)) return null;
  const existing = world.findUserByName(username);
  if (existing) return existing.isBot ? null : existing;
  return world.createUser({ username, displayName: typed });
}

function findOrCreateServer(
  world: DiscordWorld,
  request: AuthorizeRequest,
  person: SimUser,
  form: URLSearchParams,
): SimGuild | null {
  const name = form.get("new_guild_name")?.trim();
  if (name && !request.isGuildLocked) return world.createGuild({ name, ownerId: person.id });
  return manageableServers(world, request, person).find((guild) => guild.id === form.get("guild")) ?? null;
}

function codeFor(
  world: DiscordWorld,
  request: AuthorizeRequest,
  person: SimUser,
  guildId?: string,
): string | undefined {
  if (!request.redirectUri) return undefined;
  const { scopes, redirectUri } = request;
  return world.createCode({ userId: person.id, scopes, redirectUri, guildId });
}

function finish(c: Context, request: AuthorizeRequest, answer: Record<string, string | undefined>): Response {
  if (!request.redirectUri) {
    const text = answer.error ? "Nothing was changed." : "The bot was added. You can close this page.";
    return page(c, messagePage(answer.error ? "Cancelled" : "Done", text), 200);
  }
  const url = new URL(request.redirectUri);
  for (const [key, value] of Object.entries({ ...answer, state: request.state ?? undefined })) {
    if (value !== undefined) url.searchParams.set(key, value);
  }
  return c.redirect(url.toString(), 302);
}

function badRequest(c: Context, text: string): Response {
  return page(c, messagePage("This sign-in link does not work", text), 400);
}

function page(c: Context, html: string, status: 200 | 400): Response {
  return c.html(html, status);
}

/* ------------------------------------------------------------------ tokens */

/** Token addresses. Like Discord, they only read form bodies. */
export function tokenApi(world: DiscordWorld, app: OAuthApp): Hono {
  const api = new Hono();

  api.post("/oauth2/token", async (c) => {
    const form = await readForm(c);
    if (!form) return c.json({ error: "invalid_request" }, 400);
    if (!isApp(c, form, app)) return c.json({ error: "invalid_client" }, 401);
    let grant: Grant | null;
    if (form.get("grant_type") === "authorization_code") {
      grant = world.redeemCode(form.get("code") ?? "", form.get("redirect_uri") ?? "");
    } else if (form.get("grant_type") === "refresh_token") {
      grant = world.refreshGrant(form.get("refresh_token") ?? "");
    } else {
      return c.json({ error: "unsupported_grant_type" }, 400);
    }
    if (!grant) {
      return c.json({ error: "invalid_grant", error_description: 'Invalid "code" in request.' }, 400);
    }
    const guild = grant.guildId ? world.guilds.get(grant.guildId) : undefined;
    return c.json({
      token_type: "Bearer",
      access_token: grant.accessToken,
      expires_in: world.tokenLifetimeSeconds(),
      refresh_token: grant.refreshToken,
      scope: grant.scopes.join(" "),
      guild: guild && { id: guild.id, name: guild.name },
    });
  });

  api.post("/oauth2/token/revoke", async (c) => {
    const form = await readForm(c);
    if (!form?.get("token")) return c.json({ error: "invalid_request" }, 400);
    if (!isApp(c, form, app)) return c.json({ error: "invalid_client" }, 401);
    world.revokeToken(form.get("token") ?? "");
    return c.json({});
  });

  return api;
}

async function readForm(c: Context): Promise<URLSearchParams | null> {
  const isForm = c.req.header("Content-Type")?.startsWith("application/x-www-form-urlencoded");
  return isForm ? new URLSearchParams(await c.req.text()) : null;
}

/** The app may prove itself with Basic login or with fields in the form. */
function isApp(c: Context, form: URLSearchParams, app: OAuthApp): boolean {
  const login = Buffer.from(`${app.clientId}:${app.clientSecret}`).toString("base64");
  if (c.req.header("Authorization") === `Basic ${login}`) return true;
  return form.get("client_id") === app.clientId && form.get("client_secret") === app.clientSecret;
}
