/** What the Telegram simulator keeps in memory. Field names follow the Bot API where they are sent out. */

export interface SimUser {
  id: number;
  firstName: string;
  lastName?: string;
  username?: string;
  /** Bots this person has opened, so the bot may write to them. */
  started: Set<number>;
  blocked: Set<number>;
  /** True: the next renewals of this person fail, as if they had no Stars left. */
  failRenewals: boolean;
}

export interface SimBot {
  id: number;
  token: string;
  name: string;
  username: string;
  canManageBots: boolean;
  /** Set for bots made through another bot. */
  managerBotId?: number;
  ownerId?: number;
  webhook: SimWebhook | null;
  allowedUpdates: string[] | null;
  /** Waiting to be delivered, oldest first. */
  queue: SimUpdate[];
  nextUpdateId: number;
  commands: { command: string; description: string }[];
  starBalance: number;
  transactions: SimTransaction[];
}

export interface SimWebhook {
  url: string;
  secret: string | null;
  lastError?: { date: number; message: string };
}

export type SimUpdate = { update_id: number } & Record<string, unknown>;

export interface SimTransaction {
  id: string;
  amount: number;
  date: number;
  source?: Record<string, unknown>;
  receiver?: Record<string, unknown>;
}

export type MemberStatus = "creator" | "administrator" | "member" | "restricted" | "left" | "kicked";

export interface SimMember {
  status: MemberStatus;
  canInviteUsers?: boolean;
  canRestrictMembers?: boolean;
  /** For `restricted`: still inside, but limited. */
  isMember?: boolean;
}

export interface SimInvite {
  link: string;
  name?: string;
  botId: number;
  createsJoinRequest: boolean;
  revoked: boolean;
}

export type ChatType = "group" | "supergroup" | "channel";

export interface SimChat {
  id: number;
  type: ChatType;
  title: string;
  username?: string;
  members: Map<number, SimMember>;
  invites: SimInvite[];
  /** People waiting to be let in, with the link they used. */
  pending: Map<number, SimInvite>;
  messages: SimMessage[];
}

export interface SimButton {
  text: string;
  url?: string;
  callback_data?: string;
  request_managed_bot?: { request_id: number; suggested_name?: string; suggested_username?: string };
}

export interface SimMessage {
  id: number;
  /** `service` is a line such as "Ada joined the group". */
  from: "user" | "bot" | "service";
  senderName: string;
  html: string;
  date: number;
  inline?: SimButton[][];
}

/** One person's private chat with one bot. */
export interface SimDialog {
  userId: number;
  botId: number;
  messages: SimMessage[];
  /** The big buttons under the text field. */
  keyboard: SimButton[][];
}

export interface SimInvoice {
  link: string;
  botId: number;
  title: string;
  description: string;
  payload: string;
  amount: number;
  subscriptionPeriod?: number;
}

export interface SimSubscription {
  /** Charge id of the first payment. */
  id: string;
  botId: number;
  userId: number;
  payload: string;
  title: string;
  amount: number;
  /** Seconds. */
  period: number;
  expiresAt: number;
  canceled: boolean;
  /** Cancelled by the bot. The person cannot turn it back on until the bot allows it. */
  botCanceled: boolean;
  /** The last renewal failed. It is tried again whenever time moves on. */
  failed: boolean;
  ended: boolean;
}

/** An error answer exactly as the Bot API words it. */
export class BotApiFailure extends Error {
  readonly status: number;
  readonly parameters?: Record<string, unknown>;
  constructor(status: number, description: string, parameters?: Record<string, unknown>) {
    super(description);
    this.status = status;
    this.parameters = parameters;
  }
}

export function badRequest(description: string): BotApiFailure {
  return new BotApiFailure(400, `Bad Request: ${description}`);
}
