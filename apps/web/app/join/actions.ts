"use server";
import {
  claimPlace,
  eraseMember,
  findCommunityBySlug,
  findOwnMembership,
  leaveAndErase,
  memberRetryAccess,
  memberSetAutoRenew,
  startCheckout,
  startPhoneCheck,
} from "@rho/engine";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { act, fail, ok } from "@/lib/action.ts";
import type { ActionResult } from "@/lib/action-result.ts";
import { readCheckoutForm, text } from "@/lib/input.ts";
import { allowed, TOO_MANY } from "@/lib/limits.ts";
import { getCtx } from "@/lib/runtime.ts";
import { currentMember, ensureBrowserKey, signOut } from "@/lib/session.ts";

type Result = Promise<ActionResult>;
type Before = ActionResult | null;
const SIGN_IN = "Your sign-in has ended. Reload the page and sign in again.";

/** The community named in the form and the signed-in person, or null when they do not fit together. */
async function visitor(form: FormData) {
  const ctx = await getCtx();
  const me = await currentMember();
  const community = me ? await findCommunityBySlug(ctx, text(form, "slug")) : null;
  return me && community?.platform === me.identity.platform ? { ctx, me, community } : null;
}

export async function checkoutAction(_: Before, form: FormData): Result {
  return act("checkout", async () => {
    if (!(await allowed("checkout"))) return fail(TOO_MANY);
    const v = await visitor(form);
    if (!v) return fail(SIGN_IN);
    // Telegram communities may only be paid inside Telegram.
    if (v.community.platform === "telegram") return fail("Please pay in Telegram.");
    const { planId, name, email, country } = readCheckoutForm(form);
    const page = `${v.ctx.config.APP_URL}/join/${v.community.slug}`;
    const result = await startCheckout(v.ctx, {
      communityId: v.community.id,
      planId,
      identityId: v.me.identity.id,
      details: { name, email, country },
      agreed: true,
      successUrl: `${page}/status?paid=1`,
      cancelUrl: `${page}?payment=canceled&plan=${planId}`,
    });
    return result.ok ? redirect(result.url) : fail(result.message);
  });
}

export interface PhoneState extends ActionResult {
  code?: string;
  waLink?: string;
}
export async function startPhoneAction(_: PhoneState | null, _form: FormData): Promise<PhoneState> {
  let state: PhoneState = { ok: false };
  const result = await act("phone-check", async () => {
    if (!(await allowed("phone"))) return fail(TOO_MANY);
    const started = await startPhoneCheck(await getCtx(), await ensureBrowserKey());
    if (!started) return fail("Checking phone numbers is not set up here. Please contact the organiser.");
    state = { ok: true, code: started.code, waLink: started.link };
    return undefined;
  });
  return result.ok ? state : result;
}

export async function setRenewalAction(_: Before, form: FormData): Result {
  return act("renewal", async () => {
    const v = await visitor(form);
    const own = v ? await findOwnMembership(v.ctx, v.community.id, v.me.identity.id) : null;
    if (!v || !own) return fail(SIGN_IN);
    const on = text(form, "on") === "true";
    const r = await memberSetAutoRenew(v.ctx, own.membership.id, v.me.identity.id, on);
    revalidatePath(`/join/${v.community.slug}/status`);
    if (!r.ok) return fail(r.message ?? "That did not work. Please try again.");
    return ok(on ? "Renewal is on." : "Renewal is off. You will not be charged again.");
  });
}

export async function tryAgainAction(_: Before, form: FormData): Result {
  return act("member-retry", async () => {
    if (!(await allowed("retry"))) return fail(TOO_MANY);
    const v = await visitor(form);
    if (!v) return fail(SIGN_IN);
    const trying = await memberRetryAccess(v.ctx, v.community.id, v.me.identity.id);
    revalidatePath(`/join/${v.community.slug}/status`);
    return trying ? ok("Trying again now.") : ok();
  });
}

export async function claimAction(_: Before, form: FormData): Result {
  return act("claim", async () => {
    if (!(await allowed("signin"))) return fail(TOO_MANY);
    const me = await currentMember();
    if (!me) return fail(SIGN_IN);
    const result = await claimPlace(await getCtx(), text(form, "token").slice(0, 100), me.identity);
    switch (result.status) {
      case "claimed":
        return redirect(`/join/${result.slug}/status`);
      case "used":
        return fail("This place was already claimed by a different account.");
      case "expired":
        return fail("The paid time on this place has ended. You can choose a plan instead.");
      case "not_found":
        return fail("This link does not work for the account you are signed in with.");
    }
  });
}

export async function eraseMeAction(_: Before, form: FormData): Result {
  return act("erase", async () => {
    const me = await currentMember();
    if (!me) return fail(SIGN_IN);
    const ctx = await getCtx();
    let done = true;
    if (text(form, "leave") === "true") done = (await leaveAndErase(ctx, me.member.id)).erased;
    else {
      const r = await eraseMember(ctx, me.member.id);
      if (!r.ok) return fail(r.message ?? "Your data could not be deleted yet.");
    }
    await signOut("member");
    redirect(`/me?deleted=${done ? "1" : "soon"}`);
  });
}
