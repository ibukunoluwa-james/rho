import { completeCreatorLogin } from "@rho/engine";
import { redirectTo } from "@/lib/redirect-to.ts";
import { getCtx } from "@/lib/runtime.ts";
import { safePath } from "@/lib/safe-path.ts";
import { isSameSitePost } from "@/lib/same-site.ts";
import { writeCookie } from "@/lib/session.ts";

/** The "Sign in" button on /login/verify. A plain form, so it works before any script has loaded. */
export async function POST(request: Request): Promise<Response> {
  const ctx = await getCtx();
  if (!isSameSitePost(request.headers, ctx.config.APP_URL)) return redirectTo("/login?problem=expired");
  const token = (await request.formData()).get("token");
  const done =
    typeof token === "string" && token.length <= 200 ? await completeCreatorLogin(ctx, token) : null;
  if (!done) return redirectTo("/login?problem=expired");
  await writeCookie("creator", done.session);
  return redirectTo(safePath(done.next, "/dashboard"));
}
