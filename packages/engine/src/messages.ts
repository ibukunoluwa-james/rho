import type { OutgoingMessage } from "@rho/core";
import { formatMoney } from "@rho/core";

/** Every message a member or creator can receive. One place, so the wording stays consistent. */

export type MemberMessageKind =
  | "join_ready"
  | "joined"
  | "paid_again"
  | "join_problem"
  | "renewal_failed"
  | "renewal_off"
  | "removed"
  | "left_early"
  | "ending_7d"
  | "ending_3d"
  | "ending_1d"
  | "join_10m"
  | "join_24h"
  | "join_72h"
  | "transferred";

export type CreatorMessageKind =
  | "payment_not_matched"
  | "paid_twice"
  | "paid_while_blocked"
  | "dispute_opened"
  | "access_failed"
  | "needs_decision"
  | "health_problem"
  | "safety_stop"
  | "first_report"
  | "unknown_members"
  | "manual_tasks"
  | "daily_summary"
  | "billing_past_due"
  | "trial_ending"
  | "joining_closed"
  | "plan_refused"
  | "claim_finished";

export interface MemberFacts {
  community: string;
  name: string | null;
  platform: "discord" | "telegram" | "whatsapp";
  paidThrough: Date | null;
  renews: boolean;
  removeAt: Date | null;
  /** They have a renewing plan and only turned renewal off, so one tap keeps them in. */
  canResume?: boolean;
  /** "17 hours" or "3 days" until then. Not everybody knows what UTC is on their own clock. */
  left?: string | null;
  desiredReason: string;
  joinUrl: string | null;
  statusUrl: string;
  rejoinUrl: string;
  updateUrl: string | null;
  support: string | null;
  accessError: string | null;
}

export interface Rendered extends OutgoingMessage {
  subject: string;
}

export function formatDate(d: Date | null): string {
  if (!d) return "the end of your paid time";
  return `${new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "UTC" }).format(d)} UTC`;
}

export function timeLeft(until: Date | null, now: Date): string | null {
  const hours = until ? Math.floor((until.getTime() - now.getTime()) / 3_600_000) : 0;
  if (hours < 1) return null;
  const [n, unit] = hours < 48 ? [hours, "hour"] : [Math.floor(hours / 24), "day"];
  return `${n} more ${unit}${n === 1 ? "" : "s"}`;
}

const PLACE = { discord: "server", telegram: "group", whatsapp: "group" } as const;

export function memberMessage(kind: MemberMessageKind, f: MemberFacts): Rendered {
  const place = PLACE[f.platform];
  const hello = f.name ? `Hi ${f.name}, ` : "Hi, ";
  const help = f.support ? `\n\nNeed help? Contact ${f.support}.` : "";
  const rejoin = [{ label: "Rejoin", url: f.rejoinUrl }];
  const join = [{ label: `Join the ${place}`, url: f.joinUrl ?? f.statusUrl }];
  switch (kind) {
    case "join_ready":
      return {
        subject: `Your place in ${f.community} is ready`,
        text: `${hello}your payment for ${f.community} went through. ${
          f.platform === "whatsapp"
            ? "The organiser will let you in soon."
            : `Tap the button to join the ${place}.`
        }${help}`,
        buttons: f.platform === "whatsapp" ? [{ label: "See your membership", url: f.statusUrl }] : join,
      };
    case "joined":
      return {
        subject: `Welcome to ${f.community}`,
        text: `${hello}you're in. Welcome to ${f.community}!`,
        buttons: [{ label: "See your membership", url: f.statusUrl }],
      };
    case "paid_again":
      return {
        subject: `Payment received for ${f.community}`,
        text: `${hello}we received your payment for ${f.community}. ${
          f.renews ? "Your membership renews on" : "You have access until"
        } ${formatDate(f.paidThrough)}. You do not have to do anything.${help}`,
        buttons: [{ label: "See your membership", url: f.statusUrl }],
      };
    case "join_problem":
      return {
        subject: `We could not add you to ${f.community}`,
        text: `${hello}your payment went through, but we could not add you to ${f.community}. ${f.accessError ?? ""}${help}`,
        buttons: [{ label: "Fix this", url: f.statusUrl }],
      };
    case "renewal_failed":
      return {
        subject: `Your ${f.community} renewal did not go through`,
        text: `${hello}we could not renew your membership of ${f.community}. You keep your access ${f.left ? `for ${f.left}, ` : ""}until ${formatDate(f.removeAt)}. Please update your payment before then.${help}`,
        buttons: [{ label: "Fix payment", url: f.updateUrl ?? f.statusUrl }],
      };
    case "renewal_off":
      if (f.desiredReason === "exempt")
        return {
          subject: `You have a free place in ${f.community}`,
          text: `${hello}the organiser gave you a free place in ${f.community}${f.removeAt ? ` until ${formatDate(f.removeAt)}` : ""}. Your plan does not renew any more, so you are not charged again.`,
          buttons: [{ label: "See your membership", url: f.statusUrl }],
        };
      return {
        subject: `Your ${f.community} membership will not renew`,
        text: `${hello}your membership of ${f.community} will not renew. You keep your access until ${formatDate(f.paidThrough)}.`,
        buttons: [{ label: "See your membership", url: f.statusUrl }],
      };
    case "ending_7d":
    case "ending_3d":
    case "ending_1d":
      return {
        subject: `Your ${f.community} membership ends soon`,
        text: `${hello}your membership of ${f.community} ends on ${formatDate(f.removeAt)}. Want to stay? ${
          f.canResume
            ? "Turn renewal on again. You pay nothing before that date."
            : kind === "ending_1d"
              ? "You can choose a plan now, and no time is lost."
              : "A one-time pass can be added now, and starts when this time ends. A plan that renews can be started on the last day."
        }${help}`,
        buttons: [
          f.canResume
            ? { label: "Turn renewal on again", url: f.statusUrl }
            : { label: "Stay a member", url: f.rejoinUrl },
        ],
      };
    case "join_10m":
    case "join_24h":
    case "join_72h":
      return {
        subject: `You have not joined ${f.community} yet`,
        text: `${hello}you paid for ${f.community} but you have not joined yet. ${f.accessError ?? ""}${help}`.replace(
          / +(\n|$)/g,
          "$1",
        ),
        buttons: f.accessError ? [{ label: "Fix this", url: f.statusUrl }] : join,
      };
    case "removed":
      return {
        subject: `Your ${f.community} membership has ended`,
        text: `${hello}${removedBecause(f)} You can come back any time. Your details are saved.${help}`,
        buttons: rejoin,
      };
    case "left_early":
      return {
        subject: `You left ${f.community}, but you still have paid time`,
        text: `${hello}you are no longer in ${f.community}, but you have paid until ${formatDate(f.paidThrough)}. You can come back with the button below.${f.renews ? " If you left on purpose, turn off renewal there, or you will be charged again." : ""}${help}`,
        buttons: [{ label: "See your membership", url: f.statusUrl }],
      };
    case "transferred":
      return {
        subject: `Your ${f.community} membership was moved`,
        text: `${hello}your membership of ${f.community} now belongs to this account.`,
        buttons: [{ label: "See your membership", url: f.statusUrl }],
      };
  }
}

function removedBecause(f: MemberFacts): string {
  switch (f.desiredReason) {
    case "renewal_failed":
      return `we could not renew your membership of ${f.community}, so it has ended. You will not be charged again.`;
    case "refunded":
      return `your payment for ${f.community} was refunded, so your membership has ended.`;
    case "disputed":
      return `your payment for ${f.community} is being disputed, so your access is paused.`;
    case "revoked":
    case "banned":
      return `the organiser ended your membership of ${f.community}.`;
    default:
      return `your membership of ${f.community} has ended.`;
  }
}

export interface CreatorFacts {
  community: string;
  dashboardUrl: string;
  data: Record<string, unknown>;
  memberName?: string | null;
}

export function creatorMessage(kind: CreatorMessageKind, f: CreatorFacts): Rendered {
  const d = f.data;
  const n = (key: string) => Number(d[key] ?? 0);
  const money = () => formatMoney(n("amount"), String(d.currency ?? "USD"));
  const who = f.memberName ?? "A member";
  const open = (path: string, label = "Open dashboard") => [{ label, url: `${f.dashboardUrl}${path}` }];
  switch (kind) {
    case "payment_not_matched":
      return {
        subject: `${f.community}: a payment needs a look`,
        text: `We received ${money()} for ${f.community}, but it does not match any plan that was offered. Nobody was let in. Check payment ${String(d.payment)} in your payment account and refund it if needed.`,
        buttons: open("/members"),
      };
    case "paid_twice":
      return {
        subject: `${f.community}: ${who} paid twice`,
        text: `${who} paid for two plans close together. We stopped the older subscription, so they are not charged for both again. You may want to refund the payment of ${money()}.`,
        buttons: open("/members"),
      };
    case "paid_while_blocked":
      return {
        subject: `${f.community}: ${who} paid, but is blocked`,
        text: `${who} paid ${money()}, but you blocked them or their last payment is disputed. We did not let them in and stopped any renewal. Please refund this payment, or unblock them.`,
        buttons: open("/members"),
      };
    case "dispute_opened":
      return {
        subject: `${f.community}: a payment was disputed`,
        text: `${who} disputed a payment of ${money()}. Their access is paused. Answer the dispute in your payment account. If you win, they are let back in.`,
        buttons: open("/members"),
      };
    case "access_failed":
      return {
        subject: `${f.community}: ${who} needs your help`,
        text: `We could not ${d.direction === "in" ? "add" : "remove"} ${who}. ${String(d.error ?? "")}`,
        buttons: open("/attention", "See what to do"),
      };
    case "needs_decision":
      return {
        subject: `${f.community}: decide about ${who}`,
        text: `The paid time of ${who} is over, but your payment provider has not answered us for 6 hours. We have not removed them, in case they did pay. Please choose what to do.`,
        buttons: open("/attention", "Decide"),
      };
    case "health_problem":
      return {
        subject: `${f.community}: the bot needs attention`,
        text: `${String(d.message ?? "")} ${String(d.fix ?? "")}`.trim(),
        buttons: open("/setup", "Fix it"),
      };
    case "safety_stop":
      return {
        subject: `${f.community}: please check a list before we remove ${n("count")} people`,
        text: `The regular check found ${n("count")} people in ${f.community} without paid time. That is more than usual, so we stopped and removed nobody. Please look at the list and approve it.`,
        buttons: open("/checks", "Look at the list"),
      };
    case "first_report":
      return {
        subject: `${f.community}: your first member check is ready`,
        text: `We compared the community with the paid list. ${n("count")} people inside have no paid time. Nobody was removed.${n("waiting") > 0 ? " Some of them may be people from your own list, who did not claim their place yet." : ""} Look at the list, then turn on automatic removal.`,
        buttons: open("/checks", "Look at the list"),
      };
    case "unknown_members":
      return {
        subject: `${f.community}: ${n("count")} people we do not know`,
        text: `${n("count")} people are in the group whom the bot has never seen. Telegram does not let bots list members, so please check the group's member list yourself.`,
        buttons: open("/checks"),
      };
    case "manual_tasks":
      return {
        subject: `${f.community}: today's list`,
        text: `${n("approve")} to let in and ${n("remove")} to remove${n("overdue") > 0 ? `, ${n("overdue")} overdue` : ""}.`,
        buttons: open("/tasks", "Open today's list"),
      };
    case "daily_summary":
      return {
        subject: `${f.community}: ${n("joined")} joined, ${n("removed")} left`,
        text: `Yesterday in ${f.community}\n\nJoined: ${n("joined")}\nRenewed: ${n("renewed")}\nRemoved: ${n("removed")}\nNeeds attention: ${n("attention")}\n\nActive members: ${n("active")}`,
        buttons: open(""),
      };
    case "billing_past_due":
      return {
        subject: "Your subscription payment did not go through",
        text: "Please update your card. Your members keep their access and removals keep running. New people cannot join after 7 days.",
        buttons: [{ label: "Update card", url: String(d.url ?? f.dashboardUrl) }],
      };
    case "trial_ending":
      return {
        subject: `Your free trial ends on ${String(d.date)}`,
        text: "Start your subscription before then, so new people can keep joining. If you do not, your members keep their access and removals keep running, but nobody new can join.",
        buttons: [{ label: "Start your subscription", url: String(d.url ?? f.dashboardUrl) }],
      };
    case "joining_closed":
      return {
        subject: "New people cannot join your communities now",
        text: `${d.why === "trial" ? "Your free trial is over." : "Your subscription has ended."} Your members keep their access and removals keep running. Start your subscription and people can join again straight away.`,
        buttons: [{ label: "Start your subscription", url: String(d.url ?? f.dashboardUrl) }],
      };
    case "plan_refused":
      return {
        subject: `${f.community}: nobody can buy ${String(d.plan)}`,
        text: `Somebody tried to buy ${String(d.plan)}, but the payment page did not open. ${String(d.reason)}`,
        buttons: open("/plans", "Look at your plans"),
      };
    case "claim_finished":
      return {
        subject: `${f.community}: the claim period is over`,
        text: `${n("claimed")} of ${n("total")} members claimed their place. Look at who is left before anybody is removed.`,
        buttons: open("/checks", "Look at the list"),
      };
  }
}

/** The same message as an email. */
export function toEmail(message: Rendered, appName: string): { subject: string; text: string; html: string } {
  const esc = (t: string) =>
    t.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
  const buttons = message.buttons ?? [];
  return {
    subject: message.subject.replace(/[\r\n]+/g, " "),
    text: `${message.text}\n${buttons.map((b) => `\n${b.label}: ${b.url}`).join("")}\n\n${appName}`,
    html: `<div style="font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:0 auto;padding:24px;color:#1b1b18">${message.text
      .split("\n\n")
      .map((p) => `<p>${esc(p).replaceAll("\n", "<br>")}</p>`)
      .join("")}${buttons
      .map(
        (b) =>
          `<p><a href="${esc(b.url)}" style="display:inline-block;padding:10px 18px;background:#1b1b18;color:#fff;text-decoration:none;border-radius:6px">${esc(b.label)}</a></p>`,
      )
      .join("")}<p style="color:#6b6b63;font-size:13px">${esc(appName)}</p></div>`,
  };
}
