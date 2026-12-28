import { TemporaryError } from "@rho/core";
import {
  type APIUser,
  PermissionFlagsBits,
  type RESTAPIPartialCurrentUserGuild,
  RESTJSONErrorCodes,
} from "discord-api-types/v10";
import { discordError } from "./errors.ts";
import { can, DISCORD_BOT_PERMISSIONS } from "./permissions.ts";

export interface DiscordOAuthOptions {
  clientId: string;
  clientSecret: string;
  /** Without the version, for example "https://discord.com/api". */
  apiBase?: string;
  authorizeUrl?: string;
  timeoutMs?: number;
  now?: () => Date;
}

export interface DiscordTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: Date;
  scopes: string[];
  /** The server the bot was just added to. Only set after an install, and safe to trust. */
  guildId?: string;
}

export interface DiscordUser {
  id: string;
  username: string;
  displayName: string;
  email: string | null;
  emailVerified: boolean;
}

export interface DiscordServer {
  id: string;
  name: string;
  iconUrl: string | null;
  isOwner: boolean;
}

interface TokenAnswer {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  scope: string;
  guild?: { id: string };
}

/** Discord allows a person at most 200 servers, but asking page by page costs nothing extra. */
const SERVERS_PER_PAGE = 200;

/** Signs people in with Discord, and adds the bot to a creator's server. */
export class DiscordOAuth {
  readonly #opts: DiscordOAuthOptions;
  readonly #apiBase: string;

  constructor(opts: DiscordOAuthOptions) {
    this.#opts = opts;
    this.#apiBase = (opts.apiBase ?? "https://discord.com/api").replace(/\/+$/, "");
  }

  /** Members need `identify email guilds.join`. Creators need `identify email guilds`. */
  authorizeUrl(request: {
    redirectUri: string;
    state: string;
    scopes: readonly string[];
    prompt?: "consent" | "none";
  }): string {
    return this.#authorizePage({
      response_type: "code",
      redirect_uri: request.redirectUri,
      scope: request.scopes.join(" "),
      state: request.state,
      prompt: request.prompt,
    });
  }

  /**
   * With a `redirectUri` Discord sends the creator back with a code, and `exchangeCode` then says
   * which server the bot joined. Without one the creator simply stays on Discord.
   */
  installUrl(request: { redirectUri?: string; state: string; guildId?: string }): string {
    return this.#authorizePage({
      response_type: request.redirectUri && "code",
      redirect_uri: request.redirectUri,
      scope: request.redirectUri ? "bot identify" : "bot",
      permissions: DISCORD_BOT_PERMISSIONS.toString(),
      guild_id: request.guildId,
      disable_guild_select: request.guildId && "true",
      state: request.state,
    });
  }

  #authorizePage(params: Record<string, string | undefined>): string {
    const url = new URL(this.#opts.authorizeUrl ?? "https://discord.com/oauth2/authorize");
    url.searchParams.set("client_id", this.#opts.clientId);
    for (const [key, value] of Object.entries(params)) {
      if (value) url.searchParams.set(key, value);
    }
    // Discord's own examples separate scopes with %20 rather than +.
    url.search = url.searchParams.toString().replaceAll("+", "%20");
    return url.toString();
  }

  /** A code works once and only for a short time. */
  async exchangeCode(code: string, redirectUri: string): Promise<DiscordTokens> {
    return this.#token({ grant_type: "authorization_code", code, redirect_uri: redirectUri });
  }

  /** The old refresh token stops working, so both new tokens must be saved. */
  async refresh(refreshToken: string): Promise<DiscordTokens> {
    return this.#token({ grant_type: "refresh_token", refresh_token: refreshToken });
  }

  /** Ends the whole sign-in: Discord cancels the matching access and refresh tokens together. */
  async revoke(token: string): Promise<void> {
    await this.#request("revoking a sign-in", "/oauth2/token/revoke", { form: { token } });
  }

  async getUser(accessToken: string): Promise<DiscordUser> {
    const user = await this.#request<APIUser>("reading the profile", "/users/@me", { accessToken });
    return {
      id: user.id,
      username: user.username,
      displayName: user.global_name ?? user.username,
      email: user.email ?? null,
      emailVerified: user.verified === true,
    };
  }

  /** Servers the person may add the bot to: their own, and those where they have Manage Server. */
  async listManageableGuilds(accessToken: string): Promise<DiscordServer[]> {
    const servers: DiscordServer[] = [];
    let after = "0";
    while (true) {
      const path = `/users/@me/guilds?limit=${SERVERS_PER_PAGE}&after=${after}`;
      const page = await this.#request<RESTAPIPartialCurrentUserGuild[]>("listing servers", path, {
        accessToken,
      });
      for (const guild of page) {
        if (BigInt(guild.id) > BigInt(after)) after = guild.id;
        const mayManage = can(BigInt(guild.permissions), PermissionFlagsBits.ManageGuild);
        if (!guild.owner && !mayManage) continue;
        servers.push({
          id: guild.id,
          name: guild.name,
          iconUrl: guild.icon ? `https://cdn.discordapp.com/icons/${guild.id}/${guild.icon}.png` : null,
          isOwner: guild.owner,
        });
      }
      if (page.length < SERVERS_PER_PAGE) return servers;
    }
  }

  async #token(form: Record<string, string>): Promise<DiscordTokens> {
    const answer = await this.#request<TokenAnswer>("signing in", "/oauth2/token", { form });
    const now = this.#opts.now?.() ?? new Date();
    return {
      accessToken: answer.access_token,
      refreshToken: answer.refresh_token,
      expiresAt: new Date(now.getTime() + answer.expires_in * 1_000),
      scopes: answer.scope.split(" "),
      guildId: answer.guild?.id,
    };
  }

  /** `action` is all that errors mention: the address and body may hold codes and tokens. */
  async #request<T>(
    action: string,
    path: string,
    auth: { form: Record<string, string> } | { accessToken: string },
  ): Promise<T> {
    let status: number;
    let retryAfter: string | null;
    let body: unknown;
    try {
      const res = await fetch(`${this.#apiBase}/v10${path}`, {
        ...("form" in auth ? this.#formRequest(auth.form) : bearerRequest(auth.accessToken)),
        signal: AbortSignal.timeout(this.#opts.timeoutMs ?? 10_000),
      });
      status = res.status;
      retryAfter = res.headers.get("Retry-After");
      const isJson = res.headers.get("Content-Type")?.startsWith("application/json");
      body = isJson ? await res.json() : null;
    } catch {
      throw new TemporaryError(`Could not reach Discord while ${action}`);
    }
    if (status >= 200 && status < 300) return body as T;
    throw oauthError(status, retryAfter, body, action);
  }

  #formRequest(form: Record<string, string>): RequestInit {
    const { clientId, clientSecret } = this.#opts;
    const login = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
    return {
      method: "POST",
      headers: { Authorization: `Basic ${login}` },
      body: new URLSearchParams(form),
    };
  }
}

function bearerRequest(accessToken: string): RequestInit {
  return { headers: { Authorization: `Bearer ${accessToken}` } };
}

function oauthError(status: number, retryAfter: string | null, body: unknown, action: string): Error {
  const summary = `Discord answered ${status} while ${action}`;
  if (status === 429) {
    return new TemporaryError(summary, { retryAfterSeconds: Math.ceil(Number(retryAfter)) || 60 });
  }
  // A refusal without JSON comes from the network in front of Discord, not from Discord itself.
  if (status >= 500 || body === null || typeof body !== "object") return new TemporaryError(summary);

  const cause = new Error(summary);
  const reason = "error" in body ? body.error : null;
  if (reason === "invalid_grant") return discordError("needs_sign_in", { cause });
  if (reason !== null) return discordError("discord_app_misconfigured", { cause });
  const code = "code" in body ? body.code : null;
  if (status === 401 || code === RESTJSONErrorCodes.MissingRequiredOAuth2Scope) {
    return discordError("needs_sign_in", { cause });
  }
  return discordError("discord_refused", { cause });
}
