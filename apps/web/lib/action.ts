import "server-only";
import { PermanentError, TemporaryError } from "@rho/core";
import { errorText, UserError } from "@rho/engine";
import { unstable_rethrow } from "next/navigation";
import { z } from "zod";
import type { ActionResult } from "@/lib/action-result.ts";
import { getCtx } from "@/lib/runtime.ts";

export const ok = (message?: string): ActionResult => ({ ok: true, message });
export const fail = (message: string, field?: string): ActionResult => ({ ok: false, message, field });

const GENERIC = "Something went wrong on our side. Nothing was changed. Please try again in a minute.";

/** What a person may see of an error. Everything unexpected is logged and hidden. */
export async function explain(name: string, err: unknown): Promise<string> {
  if (err instanceof PermanentError) return err.userMessage;
  if (err instanceof z.ZodError) return err.issues[0]?.message ?? "Please check what you entered.";
  const { log } = await getCtx();
  log.error({ action: name, err: errorText(err) }, "A web action failed");
  return err instanceof TemporaryError
    ? "The other service is not answering right now. Please try again in a minute."
    : GENERIC;
}

function fieldOf(err: unknown): string | undefined {
  if (err instanceof UserError) return err.field;
  const [name] = err instanceof z.ZodError ? (err.issues[0]?.path ?? []) : [];
  return typeof name === "string" ? name : undefined;
}

/** Wraps a server action, so every failure turns into a message. */
export async function act(
  name: string,
  work: () => Promise<ActionResult | undefined>,
): Promise<ActionResult> {
  try {
    return (await work()) ?? ok();
  } catch (err) {
    // Redirects travel as errors inside Next.
    unstable_rethrow(err);
    return fail(await explain(name, err), fieldOf(err));
  }
}
