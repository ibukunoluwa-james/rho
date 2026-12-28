import type { RateLimit, RateLimiter } from "./discord-api.ts";
import { personByName } from "./discord-oauth.ts";
import {
  type DiscordSimEvent,
  type DiscordWorld,
  type SimMessage,
  type SimUser,
  SimulatorError,
} from "./discord-state.ts";

export interface DiscordSimMember {
  userId: string;
  username: string;
  displayName: string;
  isBot: boolean;
  isOwner: boolean;
  roles: { id: string; name: string }[];
}

export interface DiscordSimGuild {
  id: string;
  name: string;
  ownerId: string;
  memberCount: number;
  hasBot: boolean;
}

/** What a tester or a demo can do behind the pretend Discord's back. */
export class DiscordControls {
  readonly #world: DiscordWorld;
  readonly #limiter: RateLimiter;
  isDown = false;

  constructor(world: DiscordWorld, limiter: RateLimiter) {
    this.#world = world;
    this.#limiter = limiter;
  }

  createUser(input: {
    username: string;
    displayName?: string;
    email?: string;
    emailVerified?: boolean;
    dmsClosed?: boolean;
  }): SimUser {
    if (this.#world.findUserByName(input.username)) {
      throw new SimulatorError(`The username ${input.username} is taken`);
    }
    return this.#world.createUser(input);
  }

  /** `members` fills the server with that many made-up people. */
  createGuild(input: {
    name: string;
    ownerId: string;
    members?: number;
    installBot?: boolean;
  }): DiscordSimGuild {
    const guild = this.#world.createGuild(input);
    if (input.installBot) this.#world.installBot(guild);
    return this.#describe(guild.id);
  }

  listGuilds(): DiscordSimGuild[] {
    return [...this.#world.guilds.keys()].map((id) => this.#describe(id));
  }

  #describe(guildId: string): DiscordSimGuild {
    const { id, name, ownerId, members } = this.#world.guild(guildId);
    return { id, name, ownerId, memberCount: members.size, hasBot: members.has(this.#world.bot.id) };
  }

  /** Without `permissions` the bot gets Create Invite, Kick Members and Manage Roles. */
  installBot(guildId: string, permissions?: bigint): void {
    this.#world.installBot(this.#world.guild(guildId), permissions);
  }

  listMembers(guildId: string): DiscordSimMember[] {
    const guild = this.#world.guild(guildId);
    return [...guild.members.values()].map(({ user, roles }) => ({
      userId: user.id,
      username: user.username,
      displayName: user.displayName,
      isBot: user.isBot,
      isOwner: user.id === guild.ownerId,
      roles: [...roles].map((id) => ({ id, name: guild.roles.get(id)?.name ?? "deleted role" })),
    }));
  }

  /** Someone joins without paying, for example through an open invite. */
  addMember(guildId: string, userId: string): void {
    const guild = this.#world.guild(guildId);
    if (guild.bans.has(userId)) throw new SimulatorError("This person is banned from the server");
    this.#world.addMember(guild, this.#world.user(userId));
  }

  /** Like `addMember`, creating the person when the name is new. */
  addMemberByName(guildId: string, name: string): SimUser {
    const person = personByName(this.#world, name);
    if (!person) throw new SimulatorError("Type a name with letters or digits");
    this.addMember(guildId, person.id);
    return person;
  }

  /** A moderator kicks them, or they leave. False when they were not inside. */
  removeMember(guildId: string, userId: string): boolean {
    return this.#world.removeMember(this.#world.guild(guildId), userId);
  }

  ban(guildId: string, userId: string): void {
    const guild = this.#world.guild(guildId);
    guild.bans.add(this.#world.user(userId).id);
    this.#world.removeMember(guild, userId);
  }

  unban(guildId: string, userId: string): void {
    this.#world.guild(guildId).bans.delete(userId);
  }

  createRole(guildId: string, input: { name: string; permissions?: bigint }): string {
    return this.#world.createRole(this.#world.guild(guildId), input).id;
  }

  /** Puts the role above every other one, the bot's included. */
  moveRoleToTop(guildId: string, roleId: string): void {
    const { roles } = this.#world.guild(guildId);
    const role = roles.get(roleId);
    if (!role) throw new SimulatorError(`There is no role ${roleId}`);
    role.position = Math.max(...[...roles.values()].map((r) => r.position)) + 1;
  }

  deleteRole(guildId: string, roleId: string): void {
    this.#world.deleteRole(this.#world.guild(guildId), roleId);
  }

  setMemberRole(guildId: string, userId: string, roleId: string, has: boolean): void {
    const guild = this.#world.guild(guildId);
    const member = guild.members.get(userId);
    if (!member || !guild.roles.has(roleId)) throw new SimulatorError("That member or role does not exist");
    this.#world.setMemberRole(guild, member, roleId, has);
  }

  createInvite(guildId: string, code: string): void {
    const guild = this.#world.guild(guildId);
    const createdBy = this.#world.user(guild.ownerId);
    guild.invites.set(code, { code, uses: 0, maxUses: 0, createdBy });
  }

  pauseInvites(guildId: string, isPaused: boolean): void {
    this.#world.guild(guildId).invitesPaused = isPaused;
  }

  /** The person is in as many servers as Discord allows. */
  setServerLimit(userId: string, isAtLimit: boolean): void {
    this.#world.user(userId).atServerLimit = isAtLimit;
  }

  setDmsClosed(userId: string, isClosed: boolean): void {
    this.#world.user(userId).dmsClosed = isClosed;
  }

  /** The Server Members Intent switch in the developer portal. */
  setMembersIntent(isOn: boolean): void {
    this.#world.membersIntent = isOn;
  }

  /** Skips the sign-in page and hands out tokens, for tests that are not about signing in. */
  issueToken(
    userId: string,
    scopes: string[] = ["identify", "email", "guilds.join"],
  ): { accessToken: string; refreshToken: string } {
    const grant = this.#world.issueGrant({ userId: this.#world.user(userId).id, scopes });
    return { accessToken: grant.accessToken, refreshToken: grant.refreshToken };
  }

  /** The person withdraws the app's access in Discord's settings. */
  revokeToken(userId: string): void {
    this.#world.revokeUser(userId);
  }

  /** While down, every Discord address answers 503. The simulator's own pages keep working. */
  setDown(isDown: boolean): void {
    this.isDown = isDown;
  }

  /** Off by default. Null switches it off again. */
  setRateLimit(rule: RateLimit | null): void {
    this.#limiter.setRule(rule);
  }

  /** Refuses the next calls outright, asking the bot to wait this long. */
  rateLimitNext(times: number, retryAfterSeconds: number, isGlobal = false): void {
    this.#limiter.refuseNext(times, retryAfterSeconds, isGlobal);
  }

  dmLog(userId?: string): SimMessage[] {
    return this.#world.messages.filter((message) => !userId || message.userId === userId);
  }

  eventsAfter(seq: number): DiscordSimEvent[] {
    return this.#world.events.slice(Math.max(0, seq));
  }
}
