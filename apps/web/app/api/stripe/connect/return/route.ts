import { finishStripeSetup } from "@rho/engine";
import { redirectOr } from "@/lib/redirect-to.ts";
import { getCtx } from "@/lib/runtime.ts";
import { requireCreator } from "@/lib/session.ts";
import { stripeOrigin } from "@/lib/stripe-back.ts";

/** Coming back from Stripe does not mean the setup is finished, so the account is read again. */
export async function GET(request: Request): Promise<Response> {
  const { communityId, page } = stripeOrigin(request);
  const creator = await requireCreator(page);
  return redirectOr(`${page}?stripe=failed`, "stripe-return", async () => {
    await finishStripeSetup(await getCtx(), creator.id, communityId);
    return `${page}?stripe=back`;
  });
}
