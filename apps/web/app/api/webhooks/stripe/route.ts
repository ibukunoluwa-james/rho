import { findAccountForMessage } from "@rho/engine";
import { answer, receive, save } from "@/lib/webhooks.ts";

/** Messages about payments on creators' own Stripe accounts. */
export const POST = (request: Request): Promise<Response> =>
  receive("stripe", request, async (ctx, body) => {
    if (!ctx.stripe) return answer(404);
    const message = await ctx.stripe.verifyWebhook(body, request.headers);
    const account = message.accountExternalId
      ? await findAccountForMessage(ctx, { provider: "stripe", externalId: message.accountExternalId })
      : null;
    return account ? save(ctx, "stripe", account.id, message) : answer(404);
  });
