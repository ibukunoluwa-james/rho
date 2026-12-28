import { randomBytes } from "node:crypto";

/** Discord's permission bits that the simulator enforces. */
export const PERMISSIONS = {
  createInvite: 1n << 0n,
  kickMembers: 1n << 1n,
  administrator: 1n << 3n,
  manageGuild: 1n << 5n,
  viewAuditLog: 1n << 7n,
  manageRoles: 1n << 28n,
} as const;

const DEFAULT_BOT_PERMISSIONS = PERMISSIONS.createInvite | PERMISSIONS.kickMembers | PERMISSIONS.manageRoles;
const DISCORD_EPOCH = 1_420_070_400_000;
const MAX_SERVERS_PER_USER = 100;
const CODE_LIFETIME_MS = 10 * 60_000;
const TOKEN_LIFETIME_SECONDS = 604_800;
const NONCE_MEMORY_MS = 5 * 60_000;

export interface SimUser {
  id: string;
  username: string;
  displayName: string;
  email: string;
  emailVerified: boolean;
  isBot: boolean;
  /** Made only to fill a server. Left off the sign-in page. */
  isSeeded: boolean;
  dmsClosed: boolean;
  atServerLimit: boolean;
}

export interface SimRole {
  id: string;
  name: string;
  position: number;
  permissions: bigint;
  managed: boolean;
}

export interface SimMember {
  user: SimUser;
  nick: string | null;
  roles: Set<string>;
  joinedAt: Date;
}

export interface SimInvite {
  code: string;
  uses: number;
  maxUses: number;
  createdBy: SimUser;
}

export interface SimGuild {
  id: string;
  name: string;
  ownerId: string;
  /** Holds the "everyone" role too, whose id is the server's id. */
  roles: Map<string, SimRole>;
  members: Map<string, SimMember>;
  bans: Set<string>;
  invites: Map<string, SimInvite>;
  invitesPaused: boolean;
}

export interface SimMessage {
  userId: string;
  text: string;
  buttons: { label: string; url: string }[];
  sentAt: Date;
}

export interface SimAuditEntry {
  guildId: string;
  action: "member_kick" | "member_role_update" | "role_create" | "invite_delete";
  targetId: string;
  reason: string | null;
}

export interface DiscordSimEvent {
  /** Counts up from 1, so another process can ask for everything after the last one it saw. */
  seq: number;
  type: "member_added" | "member_removed" | "member_updated";
  guildId: string;
  userId: string;
  username: string;
  isBot: boolean;
  roles: string[];
}

export interface Grant {
  userId: string;
  scopes: string[];
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  guildId?: string;
}

interface PendingCode {
  userId: string;
  scopes: string[];
  redirectUri: string;
  guildId?: string;
  expiresAt: number;
}

/** A control was called with something that does not exist or is not allowed. */
export class SimulatorError extends Error {
  override name = "SimulatorError";
}

/** Everything the pretend Discord knows, and the rules that do not depend on who is asking. */
export class DiscordWorld {
  readonly users = new Map<string, SimUser>();
  readonly guilds = new Map<string, SimGuild>();
  readonly dmChannels = new Map<string, string>();
  readonly messages: SimMessage[] = [];
  readonly auditLog: SimAuditEntry[] = [];
  readonly events: DiscordSimEvent[] = [];
  readonly bot: SimUser;
  membersIntent = true;

  readonly #now: () => Date;
  readonly #listeners = new Set<(event: DiscordSimEvent) => void>();
  readonly #codes = new Map<string, PendingCode>();
  readonly #grants = new Set<Grant>();
  readonly #nonces = new Map<string, { id: string; at: number }>();
  #lastId = 0n;

  constructor(now: () => Date) {
    this.#now = now;
    this.bot = this.createUser({ username: "rho", displayName: "rho", isBot: true });
  }

  now(): Date {
    return this.#now();
  }

  /** Real Discord ids carry their creation time, and sort by it. */
  nextId(): string {
    const fromClock = BigInt(Math.max(0, this.#now().getTime() - DISCORD_EPOCH)) << 22n;
    this.#lastId = fromClock > this.#lastId ? fromClock : this.#lastId + 1n;
    return String(this.#lastId).padStart(18, "1");
  }

  createUser(input: Partial<Omit<SimUser, "id">> & { username: string }): SimUser {
    const user: SimUser = {
      id: this.nextId(),
      displayName: input.username,
      email: `${input.username}@example.com`,
      emailVerified: true,
      isBot: false,
      isSeeded: false,
      dmsClosed: false,
      atServerLimit: false,
      ...input,
    };
    this.users.set(user.id, user);
    return user;
  }

  createGuild(input: { name: string; ownerId: string; members?: number }): SimGuild {
    const owner = this.user(input.ownerId);
    const id = this.nextId();
    const everyone = { id, name: "@everyone", position: 0, permissions: 0n, managed: false };
    const guild: SimGuild = {
      id,
      name: input.name,
      ownerId: owner.id,
      roles: new Map([[id, everyone]]),
      members: new Map(),
      bans: new Set(),
      invites: new Map(),
      invitesPaused: false,
    };
    this.guilds.set(id, guild);
    this.addMember(guild, owner);
    for (let i = 1; i <= (input.members ?? 0); i++) {
      const username = `member${String(i).padStart(4, "0")}`;
      this.addMember(guild, this.createUser({ username, isSeeded: true }));
    }
    return guild;
  }

  user(id: string): SimUser {
    const user = this.users.get(id);
    if (!user) throw new SimulatorError(`There is no user ${id}`);
    return user;
  }

  guild(id: string): SimGuild {
    const guild = this.guilds.get(id);
    if (!guild) throw new SimulatorError(`There is no server ${id}`);
    return guild;
  }

  findUserByName(username: string): SimUser | undefined {
    return [...this.users.values()].find((u) => u.username === username);
  }

  /** New roles start at the bottom, just above "everyone". */
  createRole(guild: SimGuild, input: { name: string; permissions?: bigint; managed?: boolean }): SimRole {
    for (const role of guild.roles.values()) if (role.position > 0) role.position += 1;
    const role: SimRole = {
      id: this.nextId(),
      name: input.name,
      position: 1,
      permissions: input.permissions ?? 0n,
      managed: input.managed ?? false,
    };
    guild.roles.set(role.id, role);
    return role;
  }

  deleteRole(guild: SimGuild, roleId: string): void {
    guild.roles.delete(roleId);
    for (const member of guild.members.values()) member.roles.delete(roleId);
  }

  addMember(guild: SimGuild, user: SimUser, roleIds: readonly string[] = []): SimMember {
    const existing = guild.members.get(user.id);
    if (existing) return existing;
    const member: SimMember = { user, nick: null, roles: new Set(roleIds), joinedAt: this.#now() };
    guild.members.set(user.id, member);
    this.#emit("member_added", guild, member);
    return member;
  }

  removeMember(guild: SimGuild, userId: string): boolean {
    const member = guild.members.get(userId);
    if (!member) return false;
    guild.members.delete(userId);
    this.#emit("member_removed", guild, member);
    return true;
  }

  setMemberRole(guild: SimGuild, member: SimMember, roleId: string, has: boolean): void {
    if (member.roles.has(roleId) === has) return;
    if (has) member.roles.add(roleId);
    else member.roles.delete(roleId);
    this.#emit("member_updated", guild, member);
  }

  /** Adds the bot with a role of its own, as Discord does. Installing again updates that role. */
  installBot(guild: SimGuild, permissions: bigint = DEFAULT_BOT_PERMISSIONS): SimRole {
    const current = guild.members.get(this.bot.id);
    const own = [...(current?.roles ?? [])].map((id) => guild.roles.get(id)).find((role) => role?.managed);
    if (own) {
      own.permissions = permissions;
      return own;
    }
    const role = this.createRole(guild, { name: this.bot.username, permissions, managed: true });
    this.addMember(guild, this.bot, [role.id]);
    return role;
  }

  /* ------------------------------------------------------------------ rules */

  permissionsOf(guild: SimGuild, userId: string): bigint {
    const member = guild.members.get(userId);
    if (!member) return 0n;
    if (guild.ownerId === userId) return ~0n;
    let bits = guild.roles.get(guild.id)?.permissions ?? 0n;
    for (const id of member.roles) bits |= guild.roles.get(id)?.permissions ?? 0n;
    return bits & PERMISSIONS.administrator ? ~0n : bits;
  }

  topPosition(guild: SimGuild, userId: string): number {
    const roles = [...(guild.members.get(userId)?.roles ?? [])];
    return Math.max(0, ...roles.map((id) => guild.roles.get(id)?.position ?? 0));
  }

  guildsOf(userId: string): SimGuild[] {
    return [...this.guilds.values()].filter((guild) => guild.members.has(userId));
  }

  isAtServerLimit(user: SimUser): boolean {
    return user.atServerLimit || this.guildsOf(user.id).length >= MAX_SERVERS_PER_USER;
  }

  /* --------------------------------------------------------------- messages */

  openDm(userId: string): string {
    for (const [channelId, owner] of this.dmChannels) if (owner === userId) return channelId;
    const channelId = this.nextId();
    this.dmChannels.set(channelId, userId);
    return channelId;
  }

  /** Returns the message id. A repeated nonce gives back the first message without a new one. */
  deliver(message: Omit<SimMessage, "sentAt">, nonce: string | null): string {
    const at = this.#now();
    const key = `${message.userId}:${nonce}`;
    const earlier = nonce === null ? undefined : this.#nonces.get(key);
    if (earlier && at.getTime() - earlier.at < NONCE_MEMORY_MS) return earlier.id;
    const id = this.nextId();
    if (nonce !== null) this.#nonces.set(key, { id, at: at.getTime() });
    this.messages.push({ ...message, sentAt: at });
    return id;
  }

  /* ---------------------------------------------------------------- sign-in */

  createCode(input: Omit<PendingCode, "expiresAt">): string {
    const code = randomBytes(15).toString("hex");
    this.#codes.set(code, { ...input, expiresAt: this.#now().getTime() + CODE_LIFETIME_MS });
    return code;
  }

  /** Null when the code is unknown, used, too old, or meant for another address. */
  redeemCode(code: string, redirectUri: string): Grant | null {
    const pending = this.#codes.get(code);
    this.#codes.delete(code);
    if (!pending || pending.redirectUri !== redirectUri) return null;
    if (pending.expiresAt <= this.#now().getTime()) return null;
    return this.issueGrant(pending);
  }

  issueGrant(input: { userId: string; scopes: string[]; guildId?: string }): Grant {
    const grant: Grant = {
      userId: input.userId,
      scopes: input.scopes,
      guildId: input.guildId,
      accessToken: "",
      refreshToken: "",
      expiresAt: 0,
    };
    this.#renew(grant);
    this.#grants.add(grant);
    return grant;
  }

  refreshGrant(refreshToken: string): Grant | null {
    const grant = [...this.#grants].find((g) => g.refreshToken === refreshToken);
    if (!grant) return null;
    this.#renew(grant);
    return grant;
  }

  #renew(grant: Grant): void {
    grant.accessToken = randomBytes(15).toString("hex");
    grant.refreshToken = randomBytes(15).toString("hex");
    grant.expiresAt = this.#now().getTime() + TOKEN_LIFETIME_SECONDS * 1_000;
  }

  revokeToken(token: string): void {
    for (const grant of this.#grants) {
      if (grant.accessToken === token || grant.refreshToken === token) this.#grants.delete(grant);
    }
  }

  /** The person opens Discord's settings and withdraws the app's access. */
  revokeUser(userId: string): void {
    for (const grant of this.#grants) if (grant.userId === userId) this.#grants.delete(grant);
  }

  grantFor(accessToken: string): Grant | null {
    const grant = [...this.#grants].find((g) => g.accessToken === accessToken);
    return grant && grant.expiresAt > this.#now().getTime() ? grant : null;
  }

  tokenLifetimeSeconds(): number {
    return TOKEN_LIFETIME_SECONDS;
  }

  /* ----------------------------------------------------------------- events */

  onEvent(listener: (event: DiscordSimEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #emit(type: DiscordSimEvent["type"], guild: SimGuild, member: SimMember): void {
    const event: DiscordSimEvent = {
      seq: this.events.length + 1,
      type,
      guildId: guild.id,
      userId: member.user.id,
      username: member.user.username,
      isBot: member.user.isBot,
      roles: [...member.roles],
    };
    this.events.push(event);
    for (const listener of this.#listeners) listener(event);
  }
}
