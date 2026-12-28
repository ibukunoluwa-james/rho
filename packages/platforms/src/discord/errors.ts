import { DiscordAPIError, HTTPError, RateLimitError } from "@discordjs/rest";
import { PermanentError, TemporaryError } from "@rho/core";
import { RESTJSONErrorCodes } from "discord-api-types/v10";

/** Every `PermanentError.code` the Discord adapter can throw. */
export const DISCORD_ERROR_CODES = [
  "needs_sign_in",
  "server_limit",
  "banned",
  "missing_permission",
  "community_missing",
  "role_missing",
  "protected_member",
  "members_intent_missing",
  "bot_token_invalid",
  "discord_app_misconfigured",
  "discord_refused",
] as const;
export type DiscordErrorCode = (typeof DISCORD_ERROR_CODES)[number];

const MESSAGES: Record<DiscordErrorCode, string> = {
  needs_sign_in: "Your Discord sign-in has expired or was withdrawn. Please sign in with Discord again.",
  server_limit:
    "Your Discord account is already in the most servers Discord allows. Leave one server, then try again.",
  banned:
    "This Discord account is banned from the server, so it cannot be let in. The community owner can lift the ban in Server Settings > Bans.",
  missing_permission:
    "The bot is not allowed to do this. In Discord, open Server Settings > Roles, turn on Create Invite, Manage Roles and Kick Members for the bot, and drag its role above the paid role.",
  community_missing: "The bot is not in this Discord server any more. Add the bot to the server again.",
  role_missing: "The paid role was deleted in Discord. Create it again from the community's settings.",
  protected_member:
    "This person owns the server, is an admin, or has a role at or above the bot's role, so the bot cannot remove them.",
  members_intent_missing:
    "The bot cannot read the member list. Turn on Server Members Intent for the bot in the Discord developer portal.",
  bot_token_invalid: "Discord does not accept the bot's token. Set a new bot token.",
  discord_app_misconfigured:
    "Discord does not accept this app's sign-in settings. Check the client id, client secret and redirect address.",
  discord_refused: "Discord did not accept the request.",
};

export function discordError(
  code: DiscordErrorCode,
  opts: { cause?: unknown; userMessage?: string } = {},
): PermanentError {
  return new PermanentError(code, opts.userMessage ?? MESSAGES[code], { cause: opts.cause });
}

/** Discord's own error code, for the cases where the caller treats a refusal as an answer. */
export class DiscordRefusal extends Error {
  override name = "DiscordRefusal";
  constructor(
    readonly status: number,
    readonly discordCode: number | null,
    method: string,
    path: string,
  ) {
    super(`Discord answered ${status} (code ${discordCode ?? "none"}) to ${method} ${path}`);
  }
}

/**
 * The library's errors carry the request body, which holds the member's access token, so they are
 * replaced here and never passed on, not even as a `cause`.
 */
export function cleanError(error: unknown, method: string, path: string): Error {
  if (error instanceof RateLimitError) {
    const ms = Math.max(error.retryAfter, error.sublimitTimeout, 1_000);
    const seconds = Math.ceil(ms / 1_000);
    return new TemporaryError(`Discord asked us to wait ${seconds}s before ${method} ${path}`, {
      retryAfterSeconds: seconds,
    });
  }
  if (error instanceof HTTPError) {
    return new TemporaryError(`Discord answered ${error.status} to ${method} ${path}`);
  }
  if (error instanceof DiscordAPIError) {
    const code = typeof error.code === "number" ? error.code : null;
    const refusal = new DiscordRefusal(error.status, code, method, path);
    // A refusal without Discord's JSON comes from the network in front of Discord, not from the API.
    const isBlockedInFront = error.status === 403 && code === null;
    if (isBlockedInFront || code === RESTJSONErrorCodes.CloudflareIsBlockingYourRequest) {
      return new TemporaryError(refusal.message);
    }
    if (error.status === 429 || code === RESTJSONErrorCodes.OpeningDirectMessagesTooFast) {
      return new TemporaryError(refusal.message, { retryAfterSeconds: 60 });
    }
    return refusal;
  }
  return new TemporaryError(`Could not reach Discord for ${method} ${path}: ${networkReason(error)}`);
}

function networkReason(error: unknown): string {
  if (!(error instanceof Error)) return "no answer";
  if (error.name === "AbortError" || error.name === "TimeoutError") return "timed out";
  return "code" in error ? String(error.code) : "no answer";
}

/** Turns a refusal into the error the rest of the app understands. Other errors pass through. */
export function explain(error: unknown): unknown {
  if (!(error instanceof DiscordRefusal)) return error;
  return discordError(explainCode(error), { cause: error });
}

function explainCode(refusal: DiscordRefusal): DiscordErrorCode {
  switch (refusal.discordCode) {
    case RESTJSONErrorCodes.InvalidOAuth2AccessToken:
    case RESTJSONErrorCodes.MissingRequiredOAuth2Scope:
      return "needs_sign_in";
    case RESTJSONErrorCodes.MaximumNumberOfGuildsReached:
      return "server_limit";
    case RESTJSONErrorCodes.UserBannedFromThisGuild:
      return "banned";
    case RESTJSONErrorCodes.MissingPermissions:
      return "missing_permission";
    case RESTJSONErrorCodes.UnknownGuild:
    case RESTJSONErrorCodes.MissingAccess:
      return "community_missing";
    case RESTJSONErrorCodes.UnknownRole:
    case RESTJSONErrorCodes.InvalidRole:
      return "role_missing";
    default:
      return refusal.status === 401 ? "bot_token_invalid" : "discord_refused";
  }
}

export function isRefusal(error: unknown, ...codes: number[]): boolean {
  return error instanceof DiscordRefusal && error.discordCode !== null && codes.includes(error.discordCode);
}
