import {
  type ActualMember,
  type AdmitResult,
  type CommunityPlatform,
  type CommunityRef,
  DAY,
  type HealthReport,
  type IdentityRef,
  type OutgoingMessage,
  PermanentError,
  type Presence,
  type RemoveResult,
} from "@rho/core";
import type { WhatsAppCloud } from "./cloud.ts";

export interface WhatsAppPlatformOptions {
  /** Leave out to run without messages. The creator's daily list still works. */
  cloud?: WhatsAppCloud;
  /** When this phone number last wrote to us, which decides whether free text is allowed. */
  lastInboundAt?: (phone: string) => Promise<Date | null>;
  now?: () => Date;
}

/**
 * WhatsApp gives businesses no way to run a normal group: its Groups API stops at 8 people. So the
 * creator makes the last tap, and this class only says what has to be done.
 */
export class WhatsAppPlatform implements CommunityPlatform {
  readonly id = "whatsapp";
  readonly canListMembers = false;
  readonly #opts: WhatsAppPlatformOptions;

  constructor(opts: WhatsAppPlatformOptions = {}) {
    this.#opts = opts;
  }

  async admit(community: CommunityRef): Promise<AdmitResult> {
    return { status: "action_needed", by: "creator", joinUrl: community.inviteLink ?? undefined };
  }

  async remove(): Promise<RemoveResult> {
    return { status: "action_needed", by: "creator" };
  }

  async getPresence(): Promise<Presence> {
    return "unknown";
  }

  /** Throws rather than returning nobody, which would read as an empty group. */
  listMembers(): AsyncIterable<ActualMember> {
    throw new PermanentError("cannot_list_members", "WhatsApp does not let us read a group's member list.");
  }

  async countMembers(): Promise<null> {
    return null;
  }

  async checkHealth(community: CommunityRef): Promise<HealthReport> {
    const problems: HealthReport["problems"] = [];
    if (!this.#opts.cloud) {
      problems.push({
        code: "messages_off",
        message: "Members of this group do not get reminders on WhatsApp.",
        fix: "Connect a WhatsApp Business account. Until then, reminders go out by email only.",
      });
    } else if (!this.#opts.cloud.hasTemplate) {
      problems.push({
        code: "no_template",
        message: "Reminders only reach members who wrote to us in the last 24 hours.",
        fix: "Create a message template in WhatsApp Manager and add its name to the settings.",
      });
    }
    // Neither stops the creator from adding and removing people.
    return { ok: true, problems, name: community.name };
  }

  async sendMessage(
    _community: CommunityRef,
    identity: IdentityRef,
    message: OutgoingMessage,
  ): Promise<boolean> {
    const { cloud } = this.#opts;
    if (!cloud) return false;
    const windowOpen = await this.#isWindowOpen(identity.externalUserId);
    return (await cloud.send(identity.externalUserId, message, { windowOpen })) !== null;
  }

  async #isWindowOpen(phone: string): Promise<boolean | undefined> {
    if (!this.#opts.lastInboundAt) return undefined;
    const last = await this.#opts.lastInboundAt(phone);
    const now = this.#opts.now?.() ?? new Date();
    return last !== null && now.getTime() - last.getTime() < DAY;
  }
}
