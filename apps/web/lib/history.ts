import { formatMoney } from "@rho/core";

/** Turns records of what happened into sentences for creators. */

const ENDED_BECAUSE: Record<string, string> = {
  ended: "the paid time was over",
  renewal_failed: "the renewal was not paid",
  refunded: "the payment was refunded",
  disputed: "the payment is being disputed",
  revoked: "you removed them",
  banned: "you blocked them",
  removed_by_creator: "you marked it as done",
  left: "they left on their own",
};

const FIELD_NAMES: Record<string, string> = {
  name: "name",
  description: "description",
  termsText: "terms",
  termsUpdatedAt: "",
  supportContact: "contact",
  renewalWindowHours: "extra time after a failed payment",
  removalStyle: "what happens when access ends",
};

const because = (reason: string | null): string =>
  reason && ENDED_BECAUSE[reason] ? `, because ${ENDED_BECAUSE[reason]}` : "";
const quote = (note: string | null): string => (note?.trim() ? ` Note: ${note.trim()}` : "");
const number = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
const money = (d: Record<string, unknown>): string =>
  typeof d.amount === "number" && typeof d.currency === "string"
    ? ` (${formatMoney(d.amount, d.currency)})`
    : "";
const people = (n: number): string => (n === 1 ? "1 person" : `${n} people`);

export function describeHistory(e: {
  action: string;
  reason: string | null;
  detail: Record<string, unknown>;
}): string {
  const { action, reason, detail } = e;
  switch (action) {
    case "community_created":
      return "You created the community.";
    case "server_connected":
      return "You connected the Discord server.";
    case "group_connected":
      return "You connected the Telegram group.";
    case "settings_changed": {
      const fields = Array.isArray(detail.fields)
        ? detail.fields.map((f) => FIELD_NAMES[String(f)] ?? "").filter(Boolean)
        : [];
      return fields.length > 0 ? `You changed the ${fields.join(", ")}.` : "You changed the settings.";
    }
    case "went_live":
      return "You opened the community to members.";
    case "paused":
      return "You paused the community.";
    case "resumed":
      return "You opened the community again.";
    case "auto_removal_on":
      return "You turned automatic removal on.";
    case "auto_removal_off":
      return "You turned automatic removal off.";
    case "members_imported":
      return `You added ${people(number(detail.added))} from a file.`;
    case "check_approved":
      return `You approved a member check: ${people(number(detail.remove))} to remove, ${people(number(detail.keep))} kept.`;
    case "exempted":
      return reason === "gift" ? "You gave them a free place." : "You let an account stay without paying.";
    case "exemption_removed":
      return "You ended a free place.";
    case "extended":
      return `You added ${number(detail.days)} ${number(detail.days) === 1 ? "day" : "days"}.${quote(reason)}`;
    case "removed_by_creator":
      return `You ended the membership.${quote(reason)}`;
    case "blocked":
      return `You blocked this account.${quote(reason)}`;
    case "unblocked":
      return "You lifted the block.";
    case "refund_requested":
      return "You refunded a payment.";
    case "moved_to_other_account":
      return "You moved the membership to another account.";
    case "place_claimed":
      return "Claimed their place from your member list.";
    case "access_granted":
      return reason === "exempt" ? "Was given a free place." : "Paid time started.";
    case "access_ended":
      return `Access ended${because(reason)}.`;
    case "member_added":
      return reason === "approved_by_creator" ? "Is in. You let them in." : "Is in.";
    case "member_removed":
      return reason === "left" ? "Left on their own." : `Was removed${because(reason)}.`;
    case "add_failed":
      return `Could not be let in.${typeof detail.message === "string" ? ` ${detail.message}` : ""}`;
    case "remove_failed":
      return `Could not be removed.${typeof detail.message === "string" ? ` ${detail.message}` : ""}`;
    case "removal_waiting":
      return "Removal is waiting, because the payment provider has not confirmed that the time is over.";
    case "left_for_good":
      return "Left, and asked us to delete their data.";
    case "left_by_choice":
      return "Left again after being put back, so we stopped adding them.";
    case "task_opened":
      return reason === "approve"
        ? "Was added to your list of people to let in."
        : "Was added to your list of people to remove.";
    case "renewal_failed":
      return "A renewal payment did not go through.";
    case "renewal_turned_on":
      return "Renewal was turned on.";
    case "renewal_turned_off":
      return "Renewal was turned off.";
    case "billing_stopped":
      return "Future charges were stopped.";
    case "stranger_removed":
      return reason === "joined_without_paying"
        ? "Somebody joined without paying and was removed."
        : "Somebody without paid time was removed.";
    case "personal_data_erased":
      return "Personal details were deleted at the member's request.";
    case "payment_received":
      return `Paid${money(detail)}.`;
    case "renewal_paid":
      return `Renewal paid${money(detail)}.`;
    case "payment_not_matched":
      return `A payment${money(detail)} did not match any plan that was offered, so nobody was let in. Check it in your payment account.`;
    case "payment_refunded":
      return `A payment${money(detail)} was refunded.`;
    case "payment_partly_refunded":
      return `Part of a payment${money(detail)} was refunded. Access stays.`;
    case "dispute_open":
      return "The member disputed a payment with their bank. Access is paused.";
    case "dispute_won":
      return "You won the payment dispute.";
    case "dispute_lost":
      return "The payment dispute was lost.";
    default:
      return `${action.charAt(0).toUpperCase()}${action.slice(1).replaceAll("_", " ")}.`;
  }
}

export const PAYMENT_KIND: Record<string, string> = {
  first: "First payment",
  renewal: "Renewal",
  fixed: "One-time pass",
  grant: "Added by you",
  import: "Paid before the move",
};
export const PAYMENT_STATUS: Record<string, string> = {
  succeeded: "Paid",
  refunded: "Refunded",
  disputed: "Disputed",
  dispute_lost: "Dispute lost",
};
export const PROVIDER_NAME: Record<string, string> = {
  stripe: "Stripe",
  paystack: "Paystack",
  stars: "Telegram Stars",
  manual: "No payment",
};
export const PLATFORM_NAME = { discord: "Discord", telegram: "Telegram", whatsapp: "WhatsApp" } as const;
export const PLACE_NAME = { discord: "server", telegram: "group", whatsapp: "group" } as const;
