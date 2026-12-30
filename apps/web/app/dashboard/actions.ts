"use server";
import { PLATFORMS, type Platform } from "@rho/core";
import {
  completeTask,
  connectPaystack,
  connectWhatsApp,
  createCommunity,
  decideGapRun,
  deleteOpenInvite,
  dismissGapRun,
  extendMember,
  getMember,
  goLive,
  moveMembership,
  ownCommunity,
  previewImport,
  recheckPaymentAccount,
  refundPayment,
  removeExemption,
  removeMember,
  requestGapCheck,
  requestHealthCheck,
  retryAccess,
  savePlan,
  setDailySummary,
  setExemption,
  setMode,
  setPaused,
  setPlanActive,
  startCreatorBilling,
  startImport,
  startStripeSetup,
  startTelegramLink,
  UserError,
  unblockMember,
  updateCommunity,
  usePaymentAccount,
} from "@rho/engine";
import { normalizePhone } from "@rho/platforms";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { act, fail, ok } from "@/lib/action.ts";
import type { ActionResult } from "@/lib/action-result.ts";
import { checked, id, isId, readCountry, readEndDate, readPlanForm, text, texts } from "@/lib/input.ts";
import { getCtx } from "@/lib/runtime.ts";
import { requireCreator } from "@/lib/session.ts";

/*
 * Every action asks again who is signed in, and passes that creator to the engine. The engine
 * refuses communities, members and payments that belong to somebody else.
 */
type Result = Promise<ActionResult>;
type Before = ActionResult | null;

async function forCommunity(
  name: string,
  form: FormData,
  work: (a: {
    ctx: Awaited<ReturnType<typeof getCtx>>;
    creatorId: string;
    communityId: string;
  }) => Promise<ActionResult | undefined>,
): Result {
  return act(name, async () => {
    const creator = await requireCreator();
    const communityId = id(form, "community");
    const result = await work({ ctx: await getCtx(), creatorId: creator.id, communityId });
    // Counts and badges live in the layout, so the whole community is drawn again.
    revalidatePath(`/dashboard/c/${communityId}`, "layout");
    return result;
  });
}

/* ------------------------------------------------------------- communities */

export async function createCommunityAction(_: Before, form: FormData): Result {
  return act("create-community", async () => {
    const creator = await requireCreator();
    const platform = PLATFORMS.find((p) => p === text(form, "platform"));
    if (!platform) return fail("Please choose where your community is.");
    const c = await createCommunity(await getCtx(), creator.id, {
      name: text(form, "name"),
      platform: platform satisfies Platform,
    });
    redirect(`/dashboard/c/${c.id}/setup`);
  });
}

export async function saveSettingsAction(_: Before, form: FormData): Result {
  return forCommunity("settings", form, async ({ ctx, creatorId, communityId }) => {
    const days = Number(text(form, "windowDays"));
    if (!Number.isInteger(days) || days < 1 || days > 7) return fail("Please choose between 1 and 7 days.");
    const style = text(form, "removalStyle");
    await updateCommunity(ctx, creatorId, communityId, {
      name: text(form, "name"),
      description: text(form, "description"),
      termsText: text(form, "terms"),
      supportContact: text(form, "support"),
      renewalWindowHours: days * 24,
      ...(style === "kick" || style === "role" ? { removalStyle: style } : {}),
    });
    return ok("Settings saved.");
  });
}

export async function saveSupportAction(_: Before, form: FormData): Result {
  return forCommunity("support", form, async ({ ctx, creatorId, communityId }) => {
    const supportContact = text(form, "support").trim();
    if (!supportContact) return fail("Please enter an email address, a username or a link.", "support");
    await updateCommunity(ctx, creatorId, communityId, { supportContact });
    return ok("Contact saved.");
  });
}

export async function addExemptionAction(_: Before, form: FormData): Result {
  return forCommunity("exempt", form, async ({ ctx, creatorId, communityId }) => {
    const kind = (["staff", "guest", "bot", "gift"] as const).find((k) => k === text(form, "kind"));
    if (!kind) return fail("Please choose why this account stays for free.");
    const c = await ownCommunity(ctx, creatorId, communityId);
    const typed = text(form, "account");
    // Members' numbers are saved in one form, so "0044 20…" and "+44 20…" must become the same.
    const account = c.platform === "whatsapp" ? normalizePhone(typed) : typed;
    if (!account)
      return fail("Please enter the phone number with its country code, like +2348012345678.", "account");
    await setExemption(ctx, creatorId, communityId, {
      externalUserId: account,
      kind,
      label: text(form, "label").trim() || null,
      endsAt: readEndDate(text(form, "endsAt"), ctx.now()),
    });
    return ok("Saved. This account can stay without paying.");
  });
}

export async function removeExemptionAction(_: Before, form: FormData): Result {
  return forCommunity("exempt-remove", form, async ({ ctx, creatorId, communityId }) => {
    await removeExemption(ctx, creatorId, communityId, text(form, "account").slice(0, 60));
    return ok("The free place has ended.");
  });
}

/* ------------------------------------------------------------------- setup */

export async function connectWhatsAppAction(_: Before, form: FormData): Result {
  return forCommunity("whatsapp-connect", form, async ({ ctx, creatorId, communityId }) => {
    await connectWhatsApp(
      ctx,
      creatorId,
      communityId,
      text(form, "groupName"),
      text(form, "inviteLink").trim(),
    );
    return ok("Group saved.");
  });
}

export async function telegramLinkAction(_: Before, _form: FormData): Result {
  return act("telegram-link", async () => {
    const creator = await requireCreator();
    const link = await startTelegramLink(await getCtx(), creator.id);
    return {
      ok: true,
      message: "Your link is ready. It works once, for 30 minutes. In Telegram, press Start.",
      link,
    };
  });
}

export async function checkHealthAction(_: Before, form: FormData): Result {
  return forCommunity("health", form, async ({ ctx, creatorId, communityId }) => {
    await requestHealthCheck(ctx, creatorId, communityId);
    return ok("Checked just now.");
  });
}

export async function deleteInviteAction(_: Before, form: FormData): Result {
  return forCommunity("invite-delete", form, async ({ ctx, creatorId, communityId }) => {
    await deleteOpenInvite(ctx, creatorId, communityId, text(form, "code").slice(0, 100));
    return ok("Invite deleted.");
  });
}

export async function goLiveAction(_: Before, form: FormData): Result {
  return forCommunity("go-live", form, async ({ ctx, creatorId, communityId }) => {
    const r = await goLive(ctx, creatorId, communityId);
    return r.ok ? ok("Your community is open. Share the join link.") : fail(r.problems.join(" "));
  });
}

export async function setPausedAction(_: Before, form: FormData): Result {
  return forCommunity("pause", form, async ({ ctx, creatorId, communityId }) => {
    const paused = text(form, "paused") === "true";
    await setPaused(ctx, creatorId, communityId, paused);
    return ok(paused ? "Paused. Nobody is added or removed." : "Open again.");
  });
}

/* ---------------------------------------------------------------- payments */

export async function startStripeAction(_: Before, form: FormData): Result {
  return act("stripe-connect", async () => {
    const creator = await requireCreator();
    const community = text(form, "community");
    const country = text(form, "country") ? readCountry(form) : undefined;
    redirect(
      await startStripeSetup(await getCtx(), creator.id, {
        country,
        communityId: isId(community) ? community : undefined,
      }),
    );
  });
}

export async function connectPaystackAction(_: Before, form: FormData): Result {
  return act("paystack-connect", async () => {
    const creator = await requireCreator();
    const community = text(form, "community");
    const { problems } = await connectPaystack(
      await getCtx(),
      creator.id,
      text(form, "secretKey").slice(0, 200),
      isId(community) ? community : undefined,
    );
    revalidatePath("/dashboard", "layout");
    return ok(["Paystack is connected.", ...problems].join(" "));
  });
}

export async function recheckAccountAction(_: Before, form: FormData): Result {
  return act("account-check", async () => {
    const creator = await requireCreator();
    const r = await recheckPaymentAccount(await getCtx(), creator.id, id(form, "account"));
    revalidatePath("/dashboard", "layout");
    return r.ok
      ? ok("This account can take payments.")
      : fail(r.problems.join(" ") || "This account cannot take payments yet.");
  });
}

export async function chooseAccountAction(_: Before, form: FormData): Result {
  return forCommunity("account-use", form, async ({ ctx, creatorId, communityId }) => {
    await usePaymentAccount(ctx, creatorId, communityId, id(form, "account"));
    return ok("This community now uses that account.");
  });
}

export async function startBillingAction(_: Before, _form: FormData): Result {
  return act("our-fee", async () => {
    const creator = await requireCreator();
    const url = await startCreatorBilling(await getCtx(), creator.id);
    return url ? redirect(url) : fail("There is nothing to pay on this server.");
  });
}

export async function dailySummaryAction(_: Before, form: FormData): Result {
  return act("daily-summary", async () => {
    const creator = await requireCreator();
    const on = checked(form, "on");
    await setDailySummary(await getCtx(), creator.id, on);
    revalidatePath("/dashboard/account");
    return ok(on ? "You will get the daily summary." : "You will not get the daily summary any more.");
  });
}

/* ------------------------------------------------------------------- plans */

export async function savePlanAction(_: Before, form: FormData): Result {
  return forCommunity("plan-save", form, async ({ ctx, creatorId, communityId }) => {
    const c = await ownCommunity(ctx, creatorId, communityId);
    const planId = text(form, "plan");
    await savePlan(ctx, creatorId, communityId, {
      ...(planId ? { id: id(form, "plan") } : {}),
      ...readPlanForm(form, c.platform === "telegram"),
    });
    return ok(planId ? "Plan saved. New members get this version." : "Plan added.");
  });
}

export async function setPlanActiveAction(_: Before, form: FormData): Result {
  return forCommunity("plan-active", form, async ({ ctx, creatorId, communityId }) => {
    const active = text(form, "active") === "true";
    await setPlanActive(ctx, creatorId, communityId, id(form, "plan"), active);
    return ok(active ? "On sale again." : "No longer on sale.");
  });
}

/* ----------------------------------------------------------------- members */

export async function extendMemberAction(_: Before, form: FormData): Result {
  return forCommunity("extend", form, async ({ ctx, creatorId, communityId }) => {
    const days = Number(text(form, "days"));
    await extendMember(
      ctx,
      creatorId,
      communityId,
      id(form, "member"),
      days,
      text(form, "note").trim() || undefined,
    );
    return ok(`Added ${days} ${days === 1 ? "day" : "days"}.`);
  });
}

/** A free place, with or without an end date. */
export async function giftMemberAction(_: Before, form: FormData): Result {
  return forCommunity("gift", form, async ({ ctx, creatorId, communityId }) => {
    const { identity, member } = await getMember(ctx, creatorId, communityId, id(form, "member"));
    if (!identity) return fail("This member does not exist any more.");
    const forEver = text(form, "how") === "always";
    if (!forEver && !text(form, "endsAt")) return fail("Please choose the last day.", "endsAt");
    await setExemption(ctx, creatorId, communityId, {
      externalUserId: identity.externalUserId,
      kind: "gift",
      label: member?.name ?? identity.username,
      endsAt: forEver ? null : readEndDate(text(form, "endsAt"), ctx.now()),
      stopRenewal: checked(form, "stopRenewal"),
    });
    return ok("This member now has a free place.");
  });
}

export async function removeMemberAction(_: Before, form: FormData): Result {
  return forCommunity("remove", form, async ({ ctx, creatorId, communityId }) => {
    const block = checked(form, "block");
    await removeMember(ctx, creatorId, communityId, id(form, "member"), {
      ...(block ? { block } : {}),
      reason: text(form, "note").trim().slice(0, 300) || undefined,
    });
    return ok(
      block ? "Blocked. They are being removed." : "Their membership has ended. They are being removed.",
    );
  });
}

export async function unblockMemberAction(_: Before, form: FormData): Result {
  return forCommunity("unblock", form, async ({ ctx, creatorId, communityId }) => {
    await unblockMember(ctx, creatorId, communityId, id(form, "member"));
    return ok("Unblocked. They can buy a plan again.");
  });
}

export async function refundPaymentAction(_: Before, form: FormData): Result {
  return forCommunity("refund", form, async ({ ctx, creatorId, communityId }) => {
    await refundPayment(ctx, creatorId, communityId, id(form, "member"), id(form, "payment"));
    return ok("Refunded.");
  });
}

export async function retryMemberAction(_: Before, form: FormData): Result {
  return forCommunity("retry", form, async ({ ctx, creatorId, communityId }) => {
    await retryAccess(ctx, creatorId, communityId, id(form, "member"));
    return ok("Trying again now. Reload in a moment to see the result.");
  });
}

export async function moveMemberAction(_: Before, form: FormData): Result {
  return forCommunity("move", form, async ({ ctx, creatorId, communityId }) => {
    await moveMembership(ctx, creatorId, communityId, id(form, "member"), id(form, "to"));
    return ok("Moved. The other account now holds this membership.");
  });
}

export async function completeTaskAction(_: Before, form: FormData): Result {
  return forCommunity("task", form, async ({ ctx, creatorId, communityId }) => {
    await completeTask(ctx, creatorId, communityId, id(form, "task"));
    return ok("Done.");
  });
}

/* ------------------------------------------------------------------ checks */

export async function runCheckAction(_: Before, form: FormData): Result {
  return forCommunity("check-run", form, async ({ ctx, creatorId, communityId }) => {
    await requestGapCheck(ctx, creatorId, communityId);
    return ok("The check is starting. Results appear here when it is done.");
  });
}

export async function approveCheckAction(_: Before, form: FormData): Result {
  return forCommunity("check-approve", form, async ({ ctx, creatorId, communityId }) => {
    // Makes sure the community is theirs. The next step only looks at the community id.
    await ownCommunity(ctx, creatorId, communityId);
    const [remove, keep] = [texts(form, "remove"), texts(form, "keep")].map((l) => l.slice(0, 50_000));
    if (!remove?.length && !keep?.length) return fail("Choose for at least one person.");
    const done = await decideGapRun(ctx, communityId, id(form, "run"), { remove, keep });
    if (!done) return fail("This list is too old to act on, or was already handled. Run a new check.");
    return ok(remove?.length ? "Saved. They are being removed now." : "Saved. They can stay for free.");
  });
}

export async function dismissCheckAction(_: Before, form: FormData): Result {
  return forCommunity("check-dismiss", form, async ({ ctx, creatorId, communityId }) => {
    await ownCommunity(ctx, creatorId, communityId);
    await dismissGapRun(ctx, communityId, id(form, "run"));
    return ok("They stay inside. Nobody was removed.");
  });
}

export async function setModeAction(_: Before, form: FormData): Result {
  return forCommunity("mode", form, async ({ ctx, creatorId, communityId }) => {
    const on = text(form, "on") === "true";
    await setMode(ctx, creatorId, communityId, on ? "enforcing" : "report_only");
    return ok(on ? "Automatic removal is on." : "Automatic removal is off.");
  });
}

/* ------------------------------------------------------------------ import */

export interface ImportState extends ActionResult {
  preview?: {
    ready: number;
    expired: number;
    problems: { line: number; message: string }[];
    problemCount: number;
    sample: { who: string; until: string }[];
  };
}

const MAX_FILE = 6_000_000;

async function readCsv(form: FormData): Promise<string> {
  const file = form.get("file");
  if (!(file instanceof File) || file.size === 0) throw new UserError("Please choose a CSV file.");
  if (file.size > MAX_FILE) throw new UserError("The file is larger than 6 MB. Please split it.");
  return file.text();
}

/** Only reads the file. Nothing is saved yet. */
export async function previewImportAction(_: ImportState | null, form: FormData): Promise<ImportState> {
  let state: ImportState = { ok: false };
  const result = await act("import-preview", async () => {
    const creator = await requireCreator();
    const ctx = await getCtx();
    await ownCommunity(ctx, creator.id, id(form, "community"));
    const now = ctx.now();
    const { rows, expired, problems } = previewImport(await readCsv(form), now);
    const current = rows.filter((r) => r.paidUntil > now);
    const sample = current.slice(0, 5).map((r) => ({
      who: r.name ?? r.email ?? r.externalUserId ?? "",
      until: r.paidUntil.toISOString().slice(0, 10),
    }));
    state = {
      ok: true,
      preview: {
        ready: current.length,
        expired,
        problems: problems.slice(0, 200),
        problemCount: problems.length,
        sample,
      },
    };
    return undefined;
  });
  return result.ok ? state : result;
}

export async function startImportAction(_: Before, form: FormData): Result {
  return forCommunity("import-start", form, async ({ ctx, creatorId, communityId }) => {
    const { added, expired } = await startImport(ctx, creatorId, communityId, await readCsv(form));
    const skipped = expired > 0 ? ` ${expired} with no paid time left were skipped.` : "";
    return ok(
      added > 0
        ? `Added ${added} ${added === 1 ? "member" : "members"}.${skipped}`
        : `Everybody in this file was already added.${skipped}`,
    );
  });
}
