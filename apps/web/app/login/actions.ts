"use server";
import { requestCreatorLogin } from "@rho/engine";
import { redirect } from "next/navigation";
import { act, fail, ok } from "@/lib/action.ts";
import type { ActionResult } from "@/lib/action-result.ts";
import { text } from "@/lib/input.ts";
import { allowed, TOO_MANY } from "@/lib/limits.ts";
import { getCtx } from "@/lib/runtime.ts";
import { safePath } from "@/lib/safe-path.ts";
import { signOut } from "@/lib/session.ts";

export async function sendLoginLink(_previous: ActionResult | null, form: FormData): Promise<ActionResult> {
  return act("login", async () => {
    if (!(await allowed("login"))) return fail(TOO_MANY);
    const sent = await requestCreatorLogin(
      await getCtx(),
      text(form, "email").slice(0, 300),
      safePath(text(form, "next"), "/dashboard"),
    );
    return sent.ok
      ? ok("Check your email. We sent you a link that signs you in. It works once, for 20 minutes.")
      : fail(sent.message ?? "Please check your email address.");
  });
}

export async function signOutCreator(): Promise<void> {
  await signOut("creator");
  redirect("/login?problem=signed_out");
}

export async function signOutMember(form: FormData): Promise<void> {
  await signOut("member");
  redirect(safePath(text(form, "next"), "/me"));
}
