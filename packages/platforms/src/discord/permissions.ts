import { type APIGuild, type APIGuildMember, type APIRole, PermissionFlagsBits } from "discord-api-types/v10";

/**
 * All the bot asks for. View Channel is left out on purpose: every call the bot makes is about the
 * server, its roles or a direct message, and none of those need to see a channel.
 */
export const DISCORD_BOT_PERMISSIONS =
  PermissionFlagsBits.CreateInstantInvite | PermissionFlagsBits.ManageRoles | PermissionFlagsBits.KickMembers;

type GuildRoles = { id: string; roles: readonly APIRole[] };

/** Server-wide permissions. The "everyone" role has the same id as the server. */
export function permissionsOf(guild: GuildRoles, roleIds: readonly string[]): bigint {
  let bits = 0n;
  for (const role of guild.roles) {
    if (role.id === guild.id || roleIds.includes(role.id)) bits |= BigInt(role.permissions);
  }
  return bits;
}

export function can(permissions: bigint, wanted: bigint): boolean {
  if (permissions & PermissionFlagsBits.Administrator) return true;
  return (permissions & wanted) === wanted;
}

/** Above zero when `a` outranks `b`. On equal positions the older role, with the lower id, is higher. */
export function compareRoles(a: APIRole, b: APIRole): number {
  if (a.position !== b.position) return a.position - b.position;
  if (a.id === b.id) return 0;
  return BigInt(a.id) < BigInt(b.id) ? 1 : -1;
}

export function topRole(guild: GuildRoles, roleIds: readonly string[]): APIRole | null {
  let top: APIRole | null = null;
  for (const role of guild.roles) {
    if (role.id !== guild.id && !roleIds.includes(role.id)) continue;
    if (!top || compareRoles(role, top) > 0) top = role;
  }
  return top;
}

/** What is needed to judge whether the bot may touch somebody. */
export interface Server {
  guild: APIGuild;
  bot: APIGuildMember;
  botTop: APIRole | null;
}

/** Owners, admins, and anyone whose highest role is not below the bot's. */
export function isProtected({ guild, botTop }: Server, member: APIGuildMember): boolean {
  if (member.user.id === guild.owner_id) return true;
  if (can(permissionsOf(guild, member.roles), PermissionFlagsBits.Administrator)) return true;
  const top = topRole(guild, member.roles);
  return !!top && !!botTop && compareRoles(top, botTop) >= 0;
}
