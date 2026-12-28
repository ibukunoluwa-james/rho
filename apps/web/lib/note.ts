import "server-only";
import { issueToken, peekToken } from "@rho/engine";
import { getCtx } from "@/lib/runtime.ts";

/**
 * Carries one message across a redirect. Only a random code goes into the address, so nobody can
 * make our pages show words of their choosing.
 */
export async function leaveNote(message: string): Promise<string> {
  return issueToken(await getCtx(), "oauth_state", "note", { message: message.slice(0, 500) }, 5);
}

export async function readNote(code: string): Promise<string | null> {
  if (!/^[A-Za-z0-9_-]{20,100}$/.test(code)) return null;
  const note = await peekToken(await getCtx(), "oauth_state", code);
  return note?.subject === "note" && typeof note.data.message === "string" ? note.data.message : null;
}
