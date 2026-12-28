import { createSession, finishPhoneCheck } from "@rho/engine";
import { getCtx } from "@/lib/runtime.ts";
import { isSameSitePost } from "@/lib/same-site.ts";
import { readCookie, writeCookie } from "@/lib/session.ts";

/** The join page asks whether the WhatsApp message has arrived. When it has, the visitor is signed in. */
export async function POST(request: Request): Promise<Response> {
  const headers = { "cache-control": "no-store" };
  const ctx = await getCtx();
  if (!isSameSitePost(request.headers, ctx.config.APP_URL))
    return Response.json({ done: false }, { status: 403, headers });
  const browser = await readCookie("browser");
  const body: unknown = await request.json().catch(() => null);
  const code =
    typeof body === "object" && body !== null && "code" in body && typeof body.code === "string"
      ? body.code
      : "";
  const identity = browser && /^[A-Z0-9]{8}$/.test(code) ? await finishPhoneCheck(ctx, browser, code) : null;
  if (!identity) return Response.json({ done: false }, { headers });
  await writeCookie("member", await createSession(ctx, { identityId: identity.id }));
  return Response.json({ done: true }, { headers });
}
