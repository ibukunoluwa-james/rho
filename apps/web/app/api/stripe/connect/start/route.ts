import { startStripeSetup } from "@rho/engine";
import { redirectOr } from "@/lib/redirect-to.ts";
import { getCtx } from "@/lib/runtime.ts";
import { requireCreator } from "@/lib/session.ts";
import { stripeOrigin } from "@/lib/stripe-back.ts";

/**
 * Stripe's setup links work once and only for minutes. When one has run out, Stripe sends the
 * creator here for a fresh one. This never makes a new account, so opening it by accident is harmless.
 */
export async function GET(request: Request): Promise<Response> {
  const { communityId, page } = stripeOrigin(request);
  const creator = await requireCreator(page);
  return redirectOr(`${page}?stripe=failed`, "stripe-resume", async () =>
    startStripeSetup(await getCtx(), creator.id, { communityId }),
  );
}
