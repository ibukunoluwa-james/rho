import { type CommunityRef, type HealthReport, PermanentError } from "@rho/core";
import { PermissionFlagsBits } from "discord-api-types/v10";
import type { DiscordErrorCode } from "./errors.ts";
import { can, compareRoles, permissionsOf, type Server } from "./permissions.ts";

export type Problem = HealthReport["problems"][number];

/** Health problems worth showing that do not stop members from being added or removed. */
export const DISCORD_WARNING_CODES: ReadonlySet<string> = new Set(["open_invites", "invites_unchecked"]);

const SERVER_PROBLEMS = {
  community_missing: {
    code: "community_missing",
    message: "The bot is not in this Discord server.",
    fix: "Add the bot to the server again from the community's settings.",
  },
  bot_token_invalid: {
    code: "bot_token_invalid",
    message: "Discord does not accept the bot's token, so nobody can be added or removed.",
    fix: "Create a new bot token in the Discord developer portal and save it in the app's settings.",
  },
} satisfies Partial<Record<DiscordErrorCode, Problem>>;

export const INTENT_PROBLEM: Problem = {
  code: "members_intent_missing",
  message: "The bot cannot read the member list, so it cannot find people who should not be inside.",
  fix: "In the Discord developer portal, open the bot's page and turn on Server Members Intent.",
};

export const INVITES_UNCHECKED: Problem = {
  code: "invites_unchecked",
  message: "The bot cannot see this server's invite links. Anyone with an open link can join without paying.",
  fix: "In Discord, open Server Settings > Invites and delete the links there. To have them checked for you, give the bot's role the Manage Server permission.",
};

/** The problem to show when the server cannot be read at all, or null for any other error. */
export function serverProblem(error: unknown): Problem | null {
  if (!(error instanceof PermanentError)) return null;
  if (error.code === "community_missing") return SERVER_PROBLEMS.community_missing;
  if (error.code === "bot_token_invalid") return SERVER_PROBLEMS.bot_token_invalid;
  return null;
}

export function openInvitesProblem(count: number): Problem {
  const links = count === 1 ? "1 open invite link" : `${count} open invite links`;
  return {
    code: "open_invites",
    message: `People can join without paying through ${links}.`,
    fix: "In Discord, open Server Settings > Invites and delete the links, or pause invites.",
  };
}

export function permissionProblems({ guild, bot }: Server, community: CommunityRef): Problem[] {
  const granted = permissionsOf(guild, bot.roles);
  const needed: [string, bigint][] = [
    ["Create Invite", PermissionFlagsBits.CreateInstantInvite],
    ["Manage Roles", PermissionFlagsBits.ManageRoles],
  ];
  if (community.removalStyle === "kick") needed.push(["Kick Members", PermissionFlagsBits.KickMembers]);
  const missing = needed.filter(([, bit]) => !can(granted, bit)).map(([name]) => name);
  if (missing.length === 0) return [];
  const names = missing.join(", ");
  return [
    {
      code: "missing_permission",
      message: `The bot is missing these permissions: ${names}.`,
      fix: `In Discord, open Server Settings > Roles, pick the bot's role and turn on: ${names}.`,
    },
  ];
}

export function roleProblems({ guild, botTop }: Server, community: CommunityRef): Problem[] {
  if (!community.paidRoleId && community.removalStyle === "kick") return [];
  const role = guild.roles.find((r) => r.id === community.paidRoleId);
  if (!role) {
    return [
      {
        code: "role_missing",
        message: "The paid role does not exist in this server.",
        fix: "Create the paid role again from the community's settings.",
      },
    ];
  }
  const problems: Problem[] = [];
  if (!botTop || compareRoles(role, botTop) >= 0) {
    problems.push({
      code: "role_above_bot",
      message: `The bot cannot hand out the "${role.name}" role, because it is not below the bot's own role.`,
      fix: `In Discord, open Server Settings > Roles and drag the bot's role above "${role.name}".`,
    });
  }
  if (can(BigInt(role.permissions), PermissionFlagsBits.Administrator)) {
    problems.push({
      code: "role_is_admin",
      message: `The "${role.name}" role makes every paying member an admin, and admins are never removed.`,
      fix: `In Discord, open Server Settings > Roles > "${role.name}" and turn off Administrator.`,
    });
  }
  return problems;
}
