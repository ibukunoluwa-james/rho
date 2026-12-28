import { answer, receive, save } from "@/lib/webhooks.ts";

/** Messages about the monthly fee creators pay us, on our own Stripe account. */
export const POST = (request: Request): Promise<Response> =>
  receive("stripe_platform", request, async (ctx, body) => {
    if (!ctx.platformBilling) return answer(404);
    return save(ctx, "stripe_platform", "platform", ctx.platformBilling.parseWebhook(body, request.headers));
  });
