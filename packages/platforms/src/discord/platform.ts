import { createHash } from "node:crypto";
import type {
  ActualMember,
  AdmitResult,
  CommunityPlatform,
  CommunityRef,
  HealthReport,
  IdentityRef,
  OutgoingMessage,
  Presence,
  RemoveResult,
} from "@rho/core";
import { PermanentError, TemporaryError } from "@rho/core";
import {
  type APIDMChannel,
  type APIExtendedInvite,
  type APIGuild,
  type APIGuildMember,
  type APIRole,
  type APIUser,
  ButtonStyle,
  ComponentType,
  GuildFeature,
  RESTJSONErrorCodes,
  type RESTPostAPIChannelMessageJSONBody,
  type RESTPostAPIGuildRoleJSONBody,
  type RESTPutAPIGuildMemberJSONBody,
  Routes,
} from "discord-api-types/v10";
import { type CallOptions, type CallResult, DiscordClient } from "./client.ts";
import { type DiscordErrorCode, discordError, explain, isRefusal } from "./errors.ts";
import {
  DISCORD_WARNING_CODES,
  INTENT_PROBLEM,
  INVITES_UNCHECKED,
  openInvitesProblem,
  type Problem,
  permissionProblems,
  roleProblems,
  serverProblem,
} from "./health.ts";
import { isProtected, type Server, topRole } from "./permissions.ts";

export interface DiscordPlatformOptions {
  botToken: string;
  /** Without the version, for example "https://discord.com/api". */
  apiBase?: string;
  now?: () => Date;
  timeoutMs?: number;
  /** Longest rate-limit wait to sit through. Longer ones become a TemporaryError. */
  maxWaitMs?: number;
}

export interface DiscordGuild {
  id: string;
  name: string;
  ownerId: string;
  iconUrl: string | null;
  memberCount: number | null;
}

export interface DiscordInvite {
  code: string;
  url: string;
  channelName: string | null;
  createdBy: string | null;
  uses: number | null;
  /** Null means no limit. */
  maxUses: number | null;
  expiresAt: Date | null;
}

const MEMBERS_PER_PAGE = 1_000;
const MAX_CONTENT = 2_000;
const MAX_BUTTON_LABEL = 80;
const BUTTONS_PER_ROW = 5;
const MAX_BUTTONS = 25;
/** Roles rarely change, and Discord itself refuses a kick that a stale copy would have allowed. */
const SERVER_CACHE_MS = 30_000;

export class DiscordPlatform implements CommunityPlatform {
  readonly id = "discord";
  readonly canListMembers = true;
  readonly #client: DiscordClient;
  readonly #now: () => Date;
  readonly #servers = new Map<string, { at: number; server: Server }>();
  #botId: string | null = null;

  constructor(opts: DiscordPlatformOptions) {
    this.#client = new DiscordClient({
      botToken: opts.botToken,
      apiBase: opts.apiBase ?? "https://discord.com/api",
      timeoutMs: opts.timeoutMs ?? 10_000,
      maxWaitMs: opts.maxWaitMs ?? 5_000,
    });
    this.#now = opts.now ?? (() => new Date());
  }

  async admit(community: CommunityRef, identity: IdentityRef): Promise<AdmitResult> {
    if (!identity.accessToken) return this.#admitExisting(community, identity);

    const roleId = community.paidRoleId;
    const body: RESTPutAPIGuildMemberJSONBody = {
      access_token: identity.accessToken,
      roles: roleId ? [roleId] : undefined,
    };
    let added: CallResult<unknown>;
    try {
      const path = Routes.guildMember(community.externalId, identity.externalUserId);
      added = await this.#client.call("PUT", path, { body });
    } catch (error) {
      const signInFailed = isRefusal(
        error,
        RESTJSONErrorCodes.InvalidOAuth2AccessToken,
        RESTJSONErrorCodes.MissingRequiredOAuth2Scope,
      );
      if (signInFailed) return this.#admitExisting(community, identity);
      throw explain(error);
    }
    if (added.status === 201) return { status: "added" };
    // 204: already in the server, and Discord ignored the role we sent along.
    if (roleId && !(await this.#giveRole(community, identity, roleId))) {
      throw new TemporaryError("The member left the server while being let in");
    }
    return { status: "already_in" };
  }

  /** People who are in the server already need no sign-in, only the role. */
  async #admitExisting(community: CommunityRef, identity: IdentityRef): Promise<AdmitResult> {
    const isIn = community.paidRoleId
      ? await this.#giveRole(community, identity, community.paidRoleId)
      : (await this.#findMember(community.externalId, identity.externalUserId)) !== null;
    if (!isIn) throw discordError("needs_sign_in");
    return { status: "already_in" };
  }

  /** False when the person is not in the server. */
  async #giveRole(community: CommunityRef, identity: IdentityRef, roleId: string): Promise<boolean> {
    const path = Routes.guildMemberRole(community.externalId, identity.externalUserId, roleId);
    const given = await this.#unlessMissing(this.#client.call("PUT", path, { reason: "Paid member" }));
    return given !== null;
  }

  async remove(community: CommunityRef, identity: IdentityRef, reason: string): Promise<RemoveResult> {
    const { externalId: guildId, paidRoleId } = community;
    const userId = identity.externalUserId;
    if (community.removalStyle === "role" && !paidRoleId) throw discordError("role_missing");

    const member = await this.#findMember(guildId, userId);
    if (!member) return { status: "already_out" };

    if (community.removalStyle === "role" && paidRoleId) {
      if (!member.roles.includes(paidRoleId)) return { status: "already_out" };
      return this.#removeAt(Routes.guildMemberRole(guildId, userId, paidRoleId), reason);
    }
    const server = await this.#recentServer(guildId, member);
    if (isProtected(server, member)) throw discordError("protected_member");
    return this.#removeAt(Routes.guildMember(guildId, userId), reason);
  }

  async #removeAt(path: `/${string}`, reason: string): Promise<RemoveResult> {
    try {
      await this.#client.call("DELETE", path, { reason });
      return { status: "removed" };
    } catch (error) {
      // They left, or the role was deleted, a moment ago. Either way they no longer have access.
      const isGone = isRefusal(
        error,
        RESTJSONErrorCodes.UnknownMember,
        RESTJSONErrorCodes.UnknownUser,
        RESTJSONErrorCodes.UnknownRole,
      );
      if (isGone) return { status: "already_out" };
      throw explain(error);
    }
  }

  async getPresence(community: CommunityRef, externalUserId: string): Promise<Presence> {
    if (community.removalStyle === "role" && !community.paidRoleId) throw discordError("role_missing");
    const member = await this.#findMember(community.externalId, externalUserId);
    if (!member) return "out";
    if (community.removalStyle === "kick") return "in";
    return hasRole(member, community.paidRoleId) ? "in" : "out";
  }

  async *listMembers(community: CommunityRef): AsyncGenerator<ActualMember> {
    const server = await this.#fetchServer(community.externalId);
    let after = "0";
    while (true) {
      const page = await this.#memberPage(community.externalId, after, MEMBERS_PER_PAGE);
      for (const member of page) {
        const { user } = member;
        yield {
          externalUserId: user.id,
          isBot: user.bot === true,
          isProtected: isProtected(server, member),
          hasPaidRole: community.paidRoleId ? hasRole(member, community.paidRoleId) : undefined,
          displayName: member.nick ?? user.global_name ?? user.username,
        };
        if (BigInt(user.id) > BigInt(after)) after = user.id;
      }
      if (page.length < MEMBERS_PER_PAGE) return;
    }
  }

  async #memberPage(guildId: string, after: string, limit: number): Promise<APIGuildMember[]> {
    try {
      const query = { limit: String(limit), after };
      const path = Routes.guildMembers(guildId);
      return (await this.#client.call<APIGuildMember[]>("GET", path, { query })).body;
    } catch (error) {
      // Callers have just read the server, so "no access" here can only mean the missing setting.
      if (isRefusal(error, RESTJSONErrorCodes.MissingAccess)) {
        throw discordError("members_intent_missing", { cause: error });
      }
      throw explain(error);
    }
  }

  async countMembers(community: CommunityRef): Promise<number | null> {
    return (await this.getGuild(community.externalId)).memberCount;
  }

  async checkHealth(community: CommunityRef): Promise<HealthReport> {
    let server: Server;
    try {
      server = await this.#fetchServer(community.externalId);
    } catch (error) {
      const problem = serverProblem(error);
      if (!problem) throw error;
      return { ok: false, problems: [problem] };
    }
    const problems = [
      ...permissionProblems(server, community),
      ...roleProblems(server, community),
      ...(await this.#intentProblems(community.externalId)),
      ...(await this.#inviteProblems(server, community)),
    ];
    return {
      ok: problems.every((p) => DISCORD_WARNING_CODES.has(p.code)),
      problems,
      memberCount: server.guild.approximate_member_count,
      name: server.guild.name,
    };
  }

  async #intentProblems(guildId: string): Promise<Problem[]> {
    try {
      await this.#memberPage(guildId, "0", 1);
      return [];
    } catch (error) {
      if (hasCode(error, "members_intent_missing")) return [INTENT_PROBLEM];
      throw error;
    }
  }

  /** With role-only removal the server itself is open to everyone, so invites are harmless. */
  async #inviteProblems({ guild }: Server, community: CommunityRef): Promise<Problem[]> {
    if (community.removalStyle === "role") return [];
    if (guild.features.includes(GuildFeature.InvitesDisabled)) return [];
    let codes: string[];
    try {
      codes = (await this.listInvites(guild.id)).map((invite) => invite.code);
    } catch (error) {
      if (hasCode(error, "missing_permission")) return [INVITES_UNCHECKED];
      throw error;
    }
    if (guild.vanity_url_code) codes.push(guild.vanity_url_code);
    return codes.length === 0 ? [] : [openInvitesProblem(codes.length)];
  }

  async sendMessage(
    _community: CommunityRef,
    identity: IdentityRef,
    message: OutgoingMessage,
  ): Promise<boolean> {
    const userId = identity.externalUserId;
    try {
      const channel = await this.#client.call<APIDMChannel>("POST", Routes.userChannels(), {
        body: { recipient_id: userId },
      });
      await this.#client.call("POST", Routes.channelMessages(channel.body.id), {
        body: messageBody(userId, message),
      });
      return true;
    } catch (error) {
      const cannotBeMessaged = isRefusal(
        error,
        RESTJSONErrorCodes.CannotSendMessagesToThisUser,
        RESTJSONErrorCodes.CannotSendMessagesToThisUserDueToHavingNoMutualGuilds,
        RESTJSONErrorCodes.UnknownUser,
      );
      if (cannotBeMessaged) return false;
      throw explain(error);
    }
  }

  /** Keeps the role in use, even if it was renamed. If it is gone, finds one by name or creates it. */
  async ensurePaidRole(guildId: string, currentId?: string | null, name = "Paid member"): Promise<string> {
    const roles = await this.#ask<APIRole[]>("GET", Routes.guildRoles(guildId));
    if (currentId && roles.some((role) => role.id === currentId)) return currentId;
    const existing = roles.find((role) => role.name === name && !role.managed && role.id !== guildId);
    if (existing) return existing.id;
    // It carries no permissions of its own.
    const body: RESTPostAPIGuildRoleJSONBody = { name, permissions: "0", mentionable: false, hoist: false };
    const reason = "Marks members who have paid";
    const created = await this.#ask<APIRole>("POST", Routes.guildRoles(guildId), { body, reason });
    this.#servers.delete(guildId);
    return created.id;
  }

  /** Discord only shows invites to bots with Manage Server, which we do not ask for by default. */
  async listInvites(guildId: string): Promise<DiscordInvite[]> {
    try {
      const path = Routes.guildInvites(guildId);
      const invites = await this.#client.call<APIExtendedInvite[]>("GET", path);
      return invites.body.map(toInvite);
    } catch (error) {
      throw explainInviteError(error);
    }
  }

  /** An invite that no longer exists counts as deleted. */
  async deleteInvite(code: string): Promise<void> {
    try {
      const reason = "Closing an open invite to a paid community";
      await this.#client.call("DELETE", Routes.invite(encodeURIComponent(code)), { reason });
    } catch (error) {
      if (!isRefusal(error, RESTJSONErrorCodes.UnknownInvite)) throw explainInviteError(error);
    }
  }

  async getGuild(guildId: string): Promise<DiscordGuild> {
    const guild = await this.#fetchGuild(guildId);
    return {
      id: guild.id,
      name: guild.name,
      ownerId: guild.owner_id,
      iconUrl: guild.icon ? `https://cdn.discordapp.com/icons/${guild.id}/${guild.icon}.png` : null,
      memberCount: guild.approximate_member_count ?? null,
    };
  }

  async #ask<T>(method: "GET" | "POST", path: `/${string}`, opts?: CallOptions): Promise<T> {
    try {
      return (await this.#client.call<T>(method, path, opts)).body;
    } catch (error) {
      throw explain(error);
    }
  }

  #fetchGuild(guildId: string): Promise<APIGuild> {
    return this.#ask("GET", Routes.guild(guildId), { query: { with_counts: "true" } });
  }

  async #fetchServer(guildId: string): Promise<Server> {
    this.#botId ??= (await this.#ask<APIUser>("GET", Routes.user())).id;
    const guild = await this.#fetchGuild(guildId);
    const bot = await this.#findMember(guildId, this.#botId);
    if (!bot) throw discordError("community_missing");
    const server = { guild, bot, botTop: topRole(guild, bot.roles) };
    this.#servers.set(guildId, { at: this.#now().getTime(), server });
    return server;
  }

  /** Reads the server again when the member holds a role the remembered copy does not know. */
  async #recentServer(guildId: string, member: APIGuildMember): Promise<Server> {
    const cached = this.#servers.get(guildId);
    if (!cached || this.#now().getTime() - cached.at >= SERVER_CACHE_MS) return this.#fetchServer(guildId);
    const known = new Set(cached.server.guild.roles.map((role) => role.id));
    return member.roles.every((id) => known.has(id)) ? cached.server : this.#fetchServer(guildId);
  }

  async #findMember(guildId: string, userId: string): Promise<APIGuildMember | null> {
    const path = Routes.guildMember(guildId, userId);
    const found = await this.#unlessMissing(this.#client.call<APIGuildMember>("GET", path));
    return found?.body ?? null;
  }

  /** Null when Discord says the person is not in the server. */
  async #unlessMissing<T>(call: Promise<CallResult<T>>): Promise<CallResult<T> | null> {
    try {
      return await call;
    } catch (error) {
      if (isRefusal(error, RESTJSONErrorCodes.UnknownMember, RESTJSONErrorCodes.UnknownUser)) return null;
      throw explain(error);
    }
  }
}

function hasRole(member: APIGuildMember, roleId: string | null | undefined): boolean {
  return !!roleId && member.roles.includes(roleId);
}

function hasCode(error: unknown, code: DiscordErrorCode): boolean {
  return error instanceof PermanentError && error.code === code;
}

function explainInviteError(error: unknown): unknown {
  if (!isRefusal(error, RESTJSONErrorCodes.MissingPermissions)) return explain(error);
  return discordError("missing_permission", {
    cause: error,
    userMessage:
      "The bot cannot manage this server's invite links. Give its role the Manage Server permission, or delete the links yourself in Server Settings > Invites.",
  });
}

function toInvite(invite: APIExtendedInvite): DiscordInvite {
  return {
    code: invite.code,
    url: `https://discord.gg/${invite.code}`,
    channelName: invite.channel?.name ?? null,
    createdBy: invite.inviter?.global_name ?? invite.inviter?.username ?? null,
    uses: invite.uses ?? null,
    // Discord writes "no limit" as 0.
    maxUses: invite.max_uses || null,
    expiresAt: invite.expires_at ? new Date(invite.expires_at) : null,
  };
}

function messageBody(userId: string, message: OutgoingMessage): RESTPostAPIChannelMessageJSONBody {
  const buttons = (message.buttons ?? []).slice(0, MAX_BUTTONS).map((button) => ({
    type: ComponentType.Button as const,
    style: ButtonStyle.Link as const,
    label: shorten(button.label, MAX_BUTTON_LABEL),
    url: button.url,
  }));
  const rows = [];
  for (let i = 0; i < buttons.length; i += BUTTONS_PER_ROW) {
    rows.push({
      type: ComponentType.ActionRow as const,
      components: buttons.slice(i, i + BUTTONS_PER_ROW),
    });
  }
  return {
    content: shorten(message.text, MAX_CONTENT),
    components: rows,
    allowed_mentions: { parse: [] },
    // Discord drops a second message with the same nonce for a few minutes, which makes retries safe.
    nonce: createHash("sha256")
      .update(JSON.stringify([userId, message.text, message.buttons ?? []]))
      .digest("hex")
      .slice(0, 25),
    enforce_nonce: true,
  };
}

function shorten(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}
